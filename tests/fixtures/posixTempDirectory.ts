import { parse, resolve } from "node:path";
import { createWorkingDriveTempDirectory } from "./temporaryDirectory.js";

/** Preserve a real absolute fixture path under slash-rooted POSIX spelling. */
export const posixFixturePath = (root: string): string => {
  if (process.platform !== "win32") return root;
  const path = "/" + root.slice(parse(root).root.length).replaceAll("\\", "/");
  if (resolve(path) !== root)
    throw new Error("POSIX fixtures require a path on the working drive");
  return path;
};

export const createPosixTempDirectory = async (
  prefix: string,
): Promise<string> =>
  posixFixturePath(await createWorkingDriveTempDirectory(prefix));
