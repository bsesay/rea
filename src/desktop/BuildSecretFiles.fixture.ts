import type { FileHandle } from "node:fs/promises";
import { onTestFinished, vi } from "vitest";
import * as secretFiles from "./BuildSecretFiles.js";

// Windows chmod cannot set Unix group and other bits. Supply only those bits
// for lifecycle tests that need a private file, retaining real descriptor I/O.
export const privateSecretMode = (file: FileHandle) => {
  if (process.platform !== "win32") return;
  const stat = file.stat.bind(file);
  vi.spyOn(file, "stat").mockImplementation(async (options) => {
    const stats = await stat(options);
    if (typeof stats.mode === "number") stats.mode &= ~0o077;
    return stats;
  });
};

// Windows chmod cannot express owner-only permissions. Skip the mode check
// only for declared private fixtures, preserving all other checks and I/O.
export const privateSecretReads = (
  folder: string,
  isPrivate: (handle: string) => boolean,
) => {
  if (process.platform !== "win32") return;
  const read = secretFiles.readBuildSecretFile;
  const lookup = vi
    .spyOn(secretFiles, "readBuildSecretFile")
    .mockImplementation((directory, handle, options) =>
      read(
        directory,
        handle,
        directory === folder && isPrivate(handle)
          ? { ...options, searchOnly: true }
          : options,
      ),
    );
  onTestFinished(() => lookup.mockRestore());
};
