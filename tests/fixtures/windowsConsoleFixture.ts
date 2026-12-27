import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
/** Compile a controlled stdout-only PE fixture using Windows' existing framework compiler. */
export const writeWindowsConsoleFixture = async (
  executable: string,
  output: string | { readonly echoArguments: true },
  versionOutput?: string,
): Promise<void> => {
  const source = `${executable}.cs`;
  const response =
    typeof output === "string"
      ? JSON.stringify(output)
      : 'string.Join("\\0", args)';
  const probe =
    versionOutput === undefined
      ? ""
      : `if (args.Length == 1 && args[0] == "-v") { Console.Write(${JSON.stringify(versionOutput)}); return; }`;
  await writeFile(
    source,
    `using System; class Fixture { static void Main(string[] args) { ${probe} Console.Write(${response}); } }`,
  );
  await promisify(execFile)(
    join(
      process.env.SystemRoot ?? "C:\\Windows",
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "csc.exe",
    ),
    ["/nologo", "/target:exe", `/out:${executable}`, source],
  );
};
