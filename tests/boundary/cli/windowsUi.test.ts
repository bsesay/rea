import { expect, it } from "vitest";
import { cliTest } from "../../support/cli/cliFixture.js";
import { auxiliaryAnalysisProviderDeclarations } from "../../../src/composition/auxiliaryAnalysisProviders.js";

it.each(["win32", "darwin", "linux"] as const)(
  "routes native window reads and actions exactly once on %s",
  (platform) => {
    const declarations = auxiliaryAnalysisProviderDeclarations({}, platform);
    const capabilities = declarations.flatMap((d) => d.capabilities);
    const observations = capabilities.filter(
      (c) => c.operation === "observe_native_ui",
    );
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      provider: {
        id: platform === "win32" ? "native-windows-ui" : "native-macos",
      },
      available: platform !== "linux",
      targetApplicability: {
        formats: platform === "win32" ? ["pe"] : ["mach-o", "mach-o-universal"],
      },
      effects: { mutatesArtifact: false, changesPermissions: false },
    });
    expect(
      capabilities.filter((c) => c.operation === "capture_native_ui_scenario"),
    ).toMatchObject([
      {
        available: platform !== "linux",
        provider: {
          id: platform === "win32" ? "native-windows-ui" : "native-macos",
        },
        effects: { mayShowUi: true, mayAccessNetwork: true },
      },
    ]);
  },
);

cliTest.skipIf(process.platform !== "win32")(
  "Windows UI rejects a foreign HWND for the running test executable without a desktop fallback",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "observe-native-ui",
        process.execPath,
        "--pid",
        String(process.pid),
        "--window-id",
        "1",
        "--json",
      ],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("HWND"),
    });
  },
);

cliTest.skipIf(process.platform !== "win32")(
  "Windows UI rejects selectors that could wrap to another HWND",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "observe-native-ui",
        process.execPath,
        "--pid",
        String(process.pid),
        "--window-id",
        "4294967297",
        "--json",
      ],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.json).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("32-bit HWND"),
    });
  },
);
cliTest.skipIf(process.platform !== "win32")(
  "Windows scenarios validate accessibility and the owner before acting",
  async ({ cli }) => {
    for (const enabled of [true, false]) {
      const result = await cli.run({
        arguments: [
          "capture-native-ui-scenario",
          process.execPath,
          "--pid",
          String(process.pid),
          "--window-id",
          "1",
          "--steps",
          JSON.stringify([
            { kind: "key-entry", path: [0], text: "sample" },
            { kind: "scroll", path: [1], direction: "increment" },
            { kind: "click", path: [2] },
          ]),
          "--accessibility=" + String(enabled),
          "--json",
        ],
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.json).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(
          enabled ? "HWND" : "Enable accessibility",
        ),
      });
    }
  },
);
