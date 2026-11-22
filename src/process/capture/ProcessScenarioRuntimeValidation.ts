import { constants as fsConstants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";

import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import {
  posixPathCandidates,
  windowsPathCandidates,
} from "../executableSearch.js";

import type { ProcessScenario } from "../../domain/process/processScenario.js";
import {
  AnalysisAccessDeniedError,
  AnalysisInputError,
} from "../../domain/analysisErrorCore.js";
import { snapshotEnvironment } from "../snapshotEnvironment.js";
import { processCaptureCancelled } from "./ProcessCaptureError.js";

/** Resolve caller-selected executable and observation paths for this execution. */
export const resolveProcessScenarioRuntimePaths = async (
  scenario: ProcessScenario,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform,
): Promise<ProcessScenario> => {
  const selectedWorkingDirectory = absoluteCallerPath(
    scenario.working_directory,
  );
  let workingDirectory: string;
  try {
    workingDirectory = await realpath(selectedWorkingDirectory);
  } catch (cause: unknown) {
    throw (
      hostAccessDenial(selectedWorkingDirectory, cause) ??
      invalidScenarioPath(
        "working_directory",
        `working directory could not be resolved: ${selectedWorkingDirectory}${osFailure(cause)}`,
        cause,
      )
    );
  }
  let workingDirectoryStat;
  try {
    workingDirectoryStat = await stat(workingDirectory);
  } catch (cause: unknown) {
    throw (
      hostAccessDenial(selectedWorkingDirectory, cause) ??
      invalidScenarioPath(
        "working_directory",
        `working directory could not be inspected: ${selectedWorkingDirectory}${osFailure(cause)}`,
        cause,
      )
    );
  }
  if (!workingDirectoryStat.isDirectory())
    throw invalidScenarioPath(
      "working_directory",
      `working directory is not a directory: ${selectedWorkingDirectory}`,
    );
  const executable = await resolveExecutable(
    scenario.executable,
    workingDirectory,
    {
      ...snapshotEnvironment(environment, platform),
      ...snapshotEnvironment(scenario.environment, platform),
    },
  );
  const observationPaths = scenario.filesystem_observation_paths.map((path) =>
    absoluteCallerPath(path, { cwd: workingDirectory }),
  );
  return {
    ...scenario,
    executable,
    working_directory: workingDirectory,
    filesystem_observation_paths: observationPaths,
  };
};

/**
 * Resolve a selected executable through the caller's effective PATH. A denied
 * lookup of an explicitly selected path is a host access failure; PATH search
 * continues past denied directories, and an existing file without execute
 * permission remains an invalid selection.
 */
const resolveExecutable = async (
  command: string,
  workingDirectory: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): Promise<string> => {
  // Match Node's Unix default search path when PATH is absent. An empty
  // PATH is different: its empty component selects the working directory.
  const explicit =
    isAbsolute(command) ||
    command.includes("/") ||
    (sep === "\\" && command.includes("\\"));
  let candidates: Iterable<{ readonly path: string }>;
  if (explicit) {
    candidates = [
      { path: absoluteCallerPath(command, { cwd: workingDirectory }) },
    ];
  } else if (HOST_PLATFORM.platform === "win32") {
    const found = windowsPathCandidates(command, environment, {
      cwd: workingDirectory,
    });
    if (!found.ok)
      throw invalidScenarioPath(
        "executable",
        `Invalid PATHEXT entry: ${found.error.extension}`,
      );
    candidates = found.value;
  } else {
    candidates = posixPathCandidates(
      command,
      environment.PATH ?? "/usr/bin:/bin",
      {
        relativeEntries: "resolve",
        workingDirectory,
      },
    );
  }
  const failures: string[] = [];
  for (const { path: candidate } of candidates) {
    let metadata;
    try {
      metadata = await stat(candidate);
    } catch (cause: unknown) {
      const denial = explicit ? hostAccessDenial(candidate, cause) : undefined;
      if (denial !== undefined) throw denial;
      failures.push(`${candidate}${osFailure(cause)}`);
      continue;
    }
    if (!metadata.isFile()) {
      failures.push(`${candidate} (not a regular file)`);
      continue;
    }
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch (cause: unknown) {
      failures.push(`${candidate}${osFailure(cause)}`);
    }
  }
  throw invalidScenarioPath(
    "executable",
    `executable could not be resolved: ${command}; checked ${failures.join("; ")}`,
  );
};

const invalidScenarioPath = (
  field: "executable" | "working_directory",
  message: string,
  cause?: unknown,
): AnalysisInputError =>
  new AnalysisInputError(
    "capture_process_scenario",
    cause === undefined ? undefined : { cause },
    [{ path: [field], reason: "invalid_value", message }],
  );

/** Host permissions denied resolving a selected path; not malformed input. */
const hostAccessDenial = (
  selected: string,
  cause: unknown,
): AnalysisAccessDeniedError | undefined => {
  const code = osErrorCode(cause);
  return code === "EACCES" || code === "EPERM"
    ? new AnalysisAccessDeniedError(
        "capture_process_scenario",
        selected,
        code,
        {
          cause,
        },
      )
    : undefined;
};

const osErrorCode = (cause: unknown): string | undefined =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  typeof cause.code === "string"
    ? cause.code
    : undefined;

const osFailure = (cause: unknown): string => {
  const code = osErrorCode(cause);
  return code === undefined ? "" : ` (${code})`;
};

/** Reject cancellation before a process capture operation begins. */
export const assertNotCancelled = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted === true) throw processCaptureCancelled(signal.reason);
};
