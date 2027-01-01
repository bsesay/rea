import type { CapabilityDescriptor } from "../../ports/AnalysisProvider.js";
import type { TargetApplicability } from "../../domain/targetApplicability.js";

export const WINDOWS_UI = {
  id: "native-windows-ui",
  name: "Windows UI Automation and Win32",
  version: "2",
} as const;
export const WINDOWS_UI_TARGET: TargetApplicability = {
  kinds: ["executable"],
  formats: ["pe"],
  reason: "Open the PE executable of the running Windows application.",
};
export const windowsUiCapabilities = (): readonly CapabilityDescriptor[] =>
  (["observe_native_ui", "capture_native_ui_scenario"] as const).map(
    (operation): CapabilityDescriptor => ({
      provider: WINDOWS_UI,
      operation,
      available: true,
      reason: null,
      cachePolicy: "live",
      targetApplicability: WINDOWS_UI_TARGET,
      effects: {
        mutatesArtifact: false,
        launchesProcess: true,
        mayShowUi: operation === "capture_native_ui_scenario",
        mayAccessNetwork: operation === "capture_native_ui_scenario",
        mayWriteFilesystem: true,
        changesPermissions: false,
        requiresRoot: false,
      },
      limitations: [
        "Requires Windows PowerShell, .NET Framework UI Automation and access to the selected HWND in the interactive desktop.",
      ],
    }),
  );
