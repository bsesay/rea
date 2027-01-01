import type { BinaryTarget } from "../../domain/binaryTargetTypes.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAnalysisExecution,
  type AnalysisClient,
  type AnalysisProvider,
} from "../../ports/AnalysisProvider.js";
import {
  AnalysisInputError,
  AnalysisCapabilityUnavailableError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { ok, err } from "../../domain/result.js";
import { targetApplicabilityRefusal } from "../../domain/targetApplicability.js";
import {
  nativeUiObservationInputSchema,
  nativeUiSnapshotSchema,
  nativeUiResultSchema,
} from "../../domain/native/nativeUiObservation.js";
import { DEFAULT_NATIVE_UI_DEADLINE_MS } from "../../domain/native/nativeDeadlines.js";
import { safeParseJson } from "../../domain/safeJson.js";
import {
  runOwnedCommand,
  OwnedCommandFailure,
} from "../../process/OwnedCommand.js";
import type { ProviderProcessSupervisor } from "../../process/ProviderProcess.js";
import {
  NATIVE_UI_OUTPUT_BUDGET_BYTES,
  NATIVE_UI_OUTPUT_WEIGHT,
} from "../NativeUiOutputBudget.js";
import {
  WINDOWS_UI,
  WINDOWS_UI_TARGET,
  windowsUiCapabilities,
} from "./WindowsUiMetadata.js";

// The command is constant. Target paths and caller input are data, never PowerShell source.
const command = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $request = ConvertFrom-Json -InputObject $env:REA_UI_REQUEST
  $wpf = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'WPF'
  $refs = @('System.Drawing.dll','System.dll')
  foreach ($name in 'UIAutomationClient','UIAutomationTypes','WindowsBase') {
    $dll = Join-Path $wpf ($name + '.dll')
    Add-Type -LiteralPath $dll
    $refs += $dll
  }
  Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:REA_UI_SOURCE)) -ReferencedAssemblies $refs
  $snapshot = [ReaWindowsUI]::Observe($request.pid,$request.window_id,$request.executable,$request.sha256,$request.accessibility,$request.screenshot,$request.max_nodes)
  [Console]::Write((ConvertTo-Json -InputObject $snapshot -Depth 12 -Compress))
} catch {
  $failure = $_.Exception.GetBaseException()
  [Console]::Error.WriteLine($failure.Message)
  if ($failure -is [ArgumentException]) {
    if ($failure.ParamName -eq 'pid') { exit 2 }
    if ($failure.ParamName -eq 'window_id') { exit 3 }
  }
  exit 1
}
`;
const source = fileURLToPath(
  new URL("../../../bridge/native/ReaWindowsUI.cs", import.meta.url),
);
const operation = "observe_native_ui";
const unavailable = (message: string) =>
  err(
    new AnalysisCapabilityUnavailableError(WINDOWS_UI.id, operation, message, {
      userMessage: message,
    }),
  );

// UI Automation reports ProcessId as Int32 and NativeWindowHandle as
// the low 32 bits of the user handle. Never narrow an out-of-range input.
const windowsInput = nativeUiObservationInputSchema.extend({
  pid: z.int32().positive(),
  window_id: z.uint32().positive("Choose a positive 32-bit HWND."),
});
type ObservationInput = z.output<typeof windowsInput>;
const maxNodes = (input: ObservationInput) => Math.min(input.max_nodes, 2048);

const capture = async (
  target: BinaryTarget,
  input: ObservationInput,
  environment: Readonly<NodeJS.ProcessEnv>,
  context: {
    signal: AbortSignal | undefined;
    owners: Set<ProviderProcessSupervisor>;
  },
) => {
  const { signal, owners } = context;
  const root =
    environment.SystemRoot ?? environment.SYSTEMROOT ?? "C:\\Windows";
  const snapshot = await runOwnedCommand(
    {
      command: win32.join(
        root,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      arguments: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-MTA",
        "-Command",
        command,
      ],
      runId: randomUUID(),
      hostEnvironment: environment,
      env: {
        REA_UI_SOURCE: source,
        REA_UI_REQUEST: JSON.stringify({
          ...input,
          max_nodes: maxNodes(input),
          executable: target.path,
          sha256: target.sha256,
        }),
      },
    },
    {
      timeoutMs: input.native_ui_deadline_ms ?? DEFAULT_NATIVE_UI_DEADLINE_MS,
      diagnosticBytes: NATIVE_UI_OUTPUT_BUDGET_BYTES / NATIVE_UI_OUTPUT_WEIGHT,
      acceptNonZeroExit: true,
    },
    {
      signal,
      retainCleanup: (owner) => {
        owners.add(owner);
      },
    },
  );

  if (snapshot.exitCode !== 0) {
    const message =
      snapshot.stderr.text.slice(0, 1024).trim() || "Windows UI helper failed.";
    const field =
      snapshot.exitCode === 2
        ? "pid"
        : snapshot.exitCode === 3
          ? "window_id"
          : undefined;
    if (field !== undefined)
      return err(
        new AnalysisInputError(operation, { userMessage: message }, [
          { path: [field], reason: "invalid_value", message },
        ]),
      );
    return unavailable(message);
  }
  return projectObservation(target, input, snapshot.stdout.text);
};

const projectObservation = (
  target: BinaryTarget,
  input: ObservationInput,
  output: string,
) => {
  const json = safeParseJson(output);
  if (!json.ok) return unavailable("Invalid Windows UI helper response.");
  const initial = nativeUiSnapshotSchema.parse(json.value);
  if (
    initial.window.pid !== input.pid ||
    initial.window.window_id !== input.window_id ||
    initial.window.executable !== target.path ||
    initial.nodes.length > maxNodes(input) ||
    (!input.screenshot && initial.screenshot !== null) ||
    (!input.accessibility && initial.nodes.length > 0)
  )
    return unavailable(
      "Windows UI response did not match the selected window or capture scope.",
    );
  const report = nativeUiResultSchema.parse({
    target_sha256: target.sha256,
    initial,
    steps: [],
    restore: "leave-as-is",
    limitations: [
      "Read-only UI Automation raw tree for one process. Paths can change. At most 2048 nodes, 64 levels and 512 UTF-16 units per field. Actions describe supported patterns only.",
      "Window-only PrintWindow PNGs are scaled to 2048 pixels per side. Protected or hardware-rendered content may be blank. No desktop fallback. Screenshots can contain sensitive information.",
    ],
  });
  return ok(
    createAnalysisExecution(report, WINDOWS_UI, {
      limitations: report.limitations,
    }),
  );
};

export const windowsUiProvider = (
  environment: Readonly<NodeJS.ProcessEnv>,
): AnalysisProvider => ({
  identity: () => WINDOWS_UI,
  capabilities: windowsUiCapabilities,
  createClient(target): AnalysisClient {
    const owners = new Set<ProviderProcessSupervisor>();
    let closed = false;
    return {
      async execute(name, parameters, options) {
        if (closed || owners.size)
          return unavailable(
            "Close the previous Windows UI session before another observation.",
          );
        if (name === "health")
          return ok(createAnalysisExecution(null, WINDOWS_UI));
        if (name !== operation)
          return err(
            new AnalysisCapabilityUnavailableError(
              WINDOWS_UI.id,
              name,
              "Only passive window observation is supported.",
            ),
          );
        const refusal = targetApplicabilityRefusal(WINDOWS_UI_TARGET, target);
        if (refusal) return unavailable(refusal.reason);
        const parsed = windowsInput.safeParse(parameters);
        if (!parsed.success)
          return err(
            new AnalysisInputError(name, {
              cause: parsed.error,
              userMessage:
                "Check the Windows UI parameters. Select a positive process ID and a 32-bit HWND.",
            }),
          );
        const input = parsed.data;
        if (!input.screenshot && !input.accessibility)
          return err(
            new AnalysisInputError(name, {
              userMessage: "Enable screenshot or accessibility.",
            }),
          );
        const signal = options?.signal;
        if (signal?.aborted) return err(cancelledBy(name, signal));
        try {
          return await capture(target, input, environment, { signal, owners });
        } catch (cause: unknown) {
          if (cause instanceof OwnedCommandFailure && cause.cleanupOwner)
            owners.add(cause.cleanupOwner);
          if (owners.size)
            return err(
              new ProviderCleanupError(
                WINDOWS_UI.id,
                ["Windows UI helper"],
                {},
                { operation, cause },
              ),
            );
          if (signal?.aborted) return err(cancelledBy(name, signal));
          return err(
            new ProviderAdapterError(WINDOWS_UI.id, name, {
              cause,
              userMessage:
                cause instanceof OwnedCommandFailure
                  ? cause.message
                  : "Windows UI helper returned an invalid observation.",
            }),
          );
        }
      },
      async close() {
        closed = true;
        for (const owner of owners) {
          const stopped = await owner.stop();
          if (stopped.status === "incomplete")
            return err(
              new ProviderCleanupError(WINDOWS_UI.id, ["Windows UI helper"], {
                reason: stopped.reason,
              }),
            );
          owners.delete(owner);
        }
        return ok(null);
      },
    };
  },
});
