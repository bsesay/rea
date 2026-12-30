import { spawnOwnedProviderProcess } from "../../src/process/ProviderProcess.js";

/** Node requires SystemRoot on Windows even for isolated test workers. */
export const spawnNodeWorker: typeof spawnOwnedProviderProcess = (input) =>
  spawnOwnedProviderProcess({
    ...input,
    hostEnvironment: {
      ...(process.platform === "win32"
        ? { SystemRoot: process.env.SystemRoot }
        : {}),
      ...input.hostEnvironment,
    },
  });

/** Launch a controlled JavaScript producer explicitly, without POSIX shebangs. */
export const spawnNodeProviderProcess: typeof spawnOwnedProviderProcess = (
  input,
) =>
  spawnNodeWorker({
    ...input,
    command: process.execPath,
    arguments: [input.command, ...input.arguments],
    expectedCommand: null,
  });
