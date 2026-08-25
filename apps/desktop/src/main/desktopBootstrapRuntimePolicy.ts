import type { DesktopRuntimeMode } from "../shared/contracts/runtime.ts";

export interface DesktopBootstrapRuntimePolicyInput {
  declaredRuntimeMode?: DesktopRuntimeMode;
  hasCreateBackendRuntime: boolean;
  hasEnterpriseAuthentication: boolean;
}

export function resolveDesktopBootstrapRuntimeMode(
  input: DesktopBootstrapRuntimePolicyInput
): DesktopRuntimeMode {
  if (input.hasCreateBackendRuntime && !input.declaredRuntimeMode) {
    throw new Error(
      "An injected desktop backend runtime requires an explicit runtime mode."
    );
  }

  const runtimeMode = input.declaredRuntimeMode ?? "local";
  if (runtimeMode === "remote") {
    if (!input.hasCreateBackendRuntime) {
      throw new Error(
        "Remote desktop bootstrap requires an injected backend runtime."
      );
    }
    if (!input.hasEnterpriseAuthentication) {
      throw new Error(
        "Remote desktop bootstrap requires enterprise authentication."
      );
    }
  } else if (input.hasEnterpriseAuthentication) {
    throw new Error(
      "Enterprise authentication is only valid for Remote desktop bootstrap."
    );
  }

  return runtimeMode;
}
