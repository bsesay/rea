import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import * as providerProcess from "../../src/process/ProviderProcess.js";
import { pythonCommand } from "./pythonCommand.js";

let cachedPython3Executable: string | undefined;

/** Resolve the host's python3 interpreter once per test worker. */
export const resolvePython3Executable = (): string => {
  cachedPython3Executable ??= execFileSync(
    pythonCommand,
    ["-c", "import sys; print(sys.executable)"],
    { encoding: "utf8" },
  ).trim();
  return cachedPython3Executable;
};

const interpreters = new Set<string>();

/** A simulated agentenv installation whose real Python runs REA's helpers. */
export const writeAgentEnvRunner = async (state: string) => {
  const executable = resolvePython3Executable();
  const runner = join(
    state,
    process.platform === "win32" ? "agent-env.exe" : "agent-env",
  );
  if (process.platform === "win32") {
    // REA looks for python3 beside the runner when it has no POSIX shebang.
    // Bind just that fixture's placeholder to the host interpreter at launch.
    const python = join(state, "python3");
    await writeFile(python, "");
    await writeFile(runner, "");
    if (interpreters.size === 0) {
      const spawnOwned = providerProcess.spawnOwnedProviderProcess;
      const launch = vi
        .spyOn(providerProcess, "spawnOwnedProviderProcess")
        .mockImplementation((options) =>
          spawnOwned(
            interpreters.has(options.command)
              ? { ...options, command: executable }
              : options,
          ),
        );
      onTestFinished(() => {
        launch.mockRestore();
        interpreters.clear();
      });
    }
    interpreters.add(python);
  } else {
    await writeFile(runner, `#!${executable}\n# Stand-in runner.\n`, {
      mode: 0o755,
    });
  }
  return runner;
};
