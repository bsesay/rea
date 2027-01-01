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
  AnalysisTimeoutError,
  AnalysisCapabilityUnavailableError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { ok, err } from "../../domain/result.js";
import { targetApplicabilityRefusal } from "../../domain/targetApplicability.js";
import {
  nativeUiObservationInputSchema,
  nativeUiScenarioInputSchema,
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
  [Environment]::SetEnvironmentVariable('REA_UI_REQUEST',$null,'Process')
  $wpf = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'WPF'
  $refs = @('System.Drawing.dll','System.dll')
  foreach ($name in 'UIAutomationClient','UIAutomationTypes','WindowsBase') {
    $dll = Join-Path $wpf ($name + '.dll')
    Add-Type -LiteralPath $dll
    $refs += $dll
  }
  Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:REA_UI_SOURCE)) -ReferencedAssemblies $refs
  $steps = [ReaWindowsUI+Step[]]@($request.steps)
  $budget = @{ remaining = $request.output_bytes }
  $emit = [Action[object]]{
    param($frame)
    $line = ConvertTo-Json -InputObject $frame -Depth 12 -Compress
    $budget.remaining -= [Text.Encoding]::UTF8.GetByteCount($line) + 2
    if ($budget.remaining -lt 0) { throw 'Windows UI scenario output budget exceeded. Reduce max_nodes or disable screenshots.' }
    [Console]::WriteLine($line)
    [Console]::Out.Flush()
  }
  [ReaWindowsUI]::Run($request.pid,$request.window_id,$request.executable,$request.sha256,$request.accessibility,$request.screenshot,$request.max_nodes,$steps,$emit)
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
type Operation = "observe_native_ui" | "capture_native_ui_scenario";
const unavailable = (operation: Operation, message: string) =>
  err(
    new AnalysisCapabilityUnavailableError(WINDOWS_UI.id, operation, message, {
      userMessage: message,
    }),
  );

// UI Automation reports ProcessId as Int32 and NativeWindowHandle as
// the low 32 bits of the user handle. Never narrow an out-of-range input.
const selectors = {
  pid: z.int32().positive(),
  window_id: z.uint32().positive("Choose a positive 32-bit HWND."),
};
const windowsInput = nativeUiObservationInputSchema
  .extend(selectors)
  .transform((input) => ({ ...input, steps: [] }));
const scenarioInput = nativeUiScenarioInputSchema.extend(selectors);
type ObservationInput = z.output<typeof scenarioInput>;
const outputBytes = NATIVE_UI_OUTPUT_BUDGET_BYTES / NATIVE_UI_OUTPUT_WEIGHT;
const maxNodes = (input: ObservationInput) => Math.min(input.max_nodes, 2048);

const capture = async (
  target: BinaryTarget,
  input: ObservationInput,
  environment: Readonly<NodeJS.ProcessEnv>,
  context: {
    operation: Operation;
    signal: AbortSignal | undefined;
    owners: Set<ProviderProcessSupervisor>;
  },
) => {
  const { signal, owners, operation } = context;
  const request = JSON.stringify({
    ...input,
    max_nodes: maxNodes(input),
    executable: target.path,
    sha256: target.sha256,
    output_bytes: outputBytes,
  });
  if (request.length >= 32767)
    return err(
      new AnalysisInputError(operation, {
        userMessage:
          "The encoded Windows UI request exceeds the Windows environment variable limit. Shorten the scenario.",
      }),
    );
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
        REA_UI_REQUEST: request,
      },
    },
    {
      timeoutMs: input.native_ui_deadline_ms ?? DEFAULT_NATIVE_UI_DEADLINE_MS,
      diagnosticBytes: outputBytes,
      acceptNonZeroExit: true,
    },
    {
      signal,
      retainCleanup: (owner) => {
        owners.add(owner);
      },
    },
  );

  if (snapshot.exitCode === 0)
    return projectObservation(target, input, operation, snapshot.stdout.text);

  const message =
    snapshot.stderr.text.slice(0, 1024).trim() || "Windows UI helper failed.";
  if (snapshot.stdout.text.length > 0) {
    const failure = new AnalysisInputError(operation, {
      userMessage: message,
      conformsToInputContract: true,
      remediationAction:
        "Observe the window again before retrying. Earlier actions may have changed the application.",
    });
    return projectObservation(
      target,
      input,
      operation,
      snapshot.stdout.text,
      failure,
    );
  }
  const field =
    snapshot.exitCode === 2
      ? "pid"
      : snapshot.exitCode === 3
        ? "window_id"
        : undefined;
  if (field)
    return err(
      new AnalysisInputError(operation, { userMessage: message }, [
        { path: [field], reason: "invalid_value", message },
      ]),
    );
  return unavailable(operation, message);
};

const projectObservation = (
  target: BinaryTarget,
  input: ObservationInput,
  operation: Operation,
  output: string,
  failure?: AnalysisError,
) => {
  // Only newline-terminated records count. A killed child may leave a partial frame.
  const frames = output.split("\n").slice(0, -1);
  if (
    !frames.length ||
    frames.length > input.steps.length + 1 ||
    (!failure && frames.length !== input.steps.length + 1)
  )
    return failure
      ? err(failure)
      : unavailable(operation, "Incomplete Windows UI response.");
  const snapshots: z.output<typeof nativeUiSnapshotSchema>[] = [];
  for (const line of frames) {
    const json = safeParseJson(line);
    const parsed = json.ok
      ? nativeUiSnapshotSchema.safeParse(json.value)
      : undefined;
    if (!parsed?.success)
      return failure
        ? err(failure)
        : unavailable(operation, "Invalid Windows UI response.");
    snapshots.push(parsed.data);
  }
  const initial = snapshots[0];
  if (
    !initial ||
    snapshots.some(
      (n) =>
        n.window.pid !== input.pid ||
        n.window.window_id !== input.window_id ||
        n.window.executable !== target.path ||
        n.window.launch_time !== initial.window.launch_time ||
        n.nodes.length > maxNodes(input) ||
        (!input.screenshot && n.screenshot !== null) ||
        (!input.accessibility && n.nodes.length > 0),
    )
  )
    return unavailable(
      operation,
      "Windows UI response did not match the selected window or capture scope.",
    );
  const steps: z.output<typeof nativeUiResultSchema>["steps"] = [];
  for (const [index, step] of input.steps.entries()) {
    const before = snapshots[index];
    if (!before) break;
    const after = snapshots[index + 1] ?? null;
    steps.push({
      index,
      kind: step.kind,
      before,
      after,
      outcome: after
        ? "completed"
        : failure?._tag === "AnalysisCancelledError"
          ? "cancelled"
          : "failed",
      reason: after
        ? null
        : (failure?.userMessage ?? failure?.message ?? "Capture incomplete"),
    });
    if (!after) break;
  }
  const report = nativeUiResultSchema.parse({
    target_sha256: target.sha256,
    initial,
    steps,
    restore: "leave-as-is",
    limitations: [
      "UI Automation raw tree for one process. Paths can change. At most 2048 nodes, 64 levels and 512 UTF-16 units per field.",
      "Window-only PrintWindow PNGs are scaled to 2048 pixels per side. Protected or hardware-rendered content may be blank. Screenshots and control values can contain sensitive information.",
      ...(steps.length
        ? [
            "Actions target the preceding capture. Click invokes or toggles, key-entry replaces editable text, and scroll prefers vertical movement. Wait for delayed changes explicitly. Actions may persist even if a later capture fails.",
          ]
        : []),
    ],
  });
  return failure
    ? err(failure.retainPartialObservation(report))
    : ok(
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
          return err(
            new AnalysisCapabilityUnavailableError(
              WINDOWS_UI.id,
              name,
              "Close the previous Windows UI session before another observation.",
            ),
          );
        if (name === "health")
          return ok(createAnalysisExecution(null, WINDOWS_UI));
        if (
          name !== "observe_native_ui" &&
          name !== "capture_native_ui_scenario"
        )
          return err(
            new AnalysisCapabilityUnavailableError(
              WINDOWS_UI.id,
              name,
              "Unsupported Windows UI operation.",
            ),
          );
        const operation = name;
        const refusal = targetApplicabilityRefusal(WINDOWS_UI_TARGET, target);
        if (refusal) return unavailable(operation, refusal.reason);
        const parsed = (
          operation === "observe_native_ui" ? windowsInput : scenarioInput
        ).safeParse(parameters);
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
        if (!input.accessibility && input.steps.some((s) => s.kind !== "wait"))
          return err(
            new AnalysisInputError(operation, {
              userMessage: "Enable accessibility to select Windows controls.",
            }),
          );
        const signal = options?.signal;
        if (signal?.aborted) return err(cancelledBy(name, signal));
        try {
          return await capture(target, input, environment, {
            signal,
            owners,
            operation,
          });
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
          if (
            cause instanceof OwnedCommandFailure &&
            (cause.reason === "timeout" || signal?.aborted)
          ) {
            const failure = signal?.aborted
              ? cancelledBy(name, signal)
              : new AnalysisTimeoutError(
                  name,
                  input.native_ui_deadline_ms ?? DEFAULT_NATIVE_UI_DEADLINE_MS,
                );
            return projectObservation(
              target,
              input,
              operation,
              cause.snapshot?.stdout.text ?? "",
              failure,
            );
          }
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
