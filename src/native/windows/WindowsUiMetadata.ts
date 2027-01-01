import type { CapabilityDescriptor } from "../../ports/AnalysisProvider.js";
import type { TargetApplicability } from "../../domain/targetApplicability.js";

export const WINDOWS_UI = {
  id: "native-windows-ui",
  name: "Windows UI Automation and Win32",
  version: "1",
} as const;
export const WINDOWS_UI_TARGET: TargetApplicability = {
  kinds: ["executable"],
  formats: ["pe"],
  reason: "Open the PE executable of the running Windows application.",
};
export const windowsUiCapabilities = (): readonly CapabilityDescriptor[] => [
  {
    provider: WINDOWS_UI,
    operation: "observe_native_ui",
    available: true,
    reason: null,
    cachePolicy: "live",
    targetApplicability: WINDOWS_UI_TARGET,
    effects: {
      mutatesArtifact: false,
      launchesProcess: true,
      mayShowUi: false,
      mayAccessNetwork: false,
      mayWriteFilesystem: true,
      changesPermissions: false,
      requiresRoot: false,
    },
    limitations: [
      "Requires Windows PowerShell, .NET Framework UI Automation and access to the selected HWND in the interactive desktop.",
    ],
  },
];
