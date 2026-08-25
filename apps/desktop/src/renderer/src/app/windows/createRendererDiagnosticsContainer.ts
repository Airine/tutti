import type { DesktopRuntimeApi } from "@preload/types";
import { resolveDesktopEnvironment } from "@renderer/platform/desktop/resolveDesktopEnvironment";

export type RendererDiagnosticSink = (
  input: Parameters<DesktopRuntimeApi["logRendererDiagnostic"]>[0]
) => void;

export function createRendererDiagnosticsContainer(): {
  logRendererDiagnostic: RendererDiagnosticSink;
  runtimeMode: "local" | "remote";
} {
  const desktopApi = resolveDesktopEnvironment(window.tutti).desktopApi;
  return {
    logRendererDiagnostic(input) {
      void desktopApi.runtime.logRendererDiagnostic(input);
    },
    runtimeMode: desktopApi.runtimeMode
  };
}
