import { spawnSync } from "node:child_process";

const python = process.platform === "win32" ? "python" : "python3";
const result = spawnSync(python, ["scripts/run-python-tests.py"], {
  stdio: "inherit",
});
if (result.error !== undefined) console.error(result.error.message);
process.exitCode = result.status ?? 1;
