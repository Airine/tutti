import type { EnterpriseDesktopComposition } from "./entrypoint.ts";
import {
  bootstrapEnterpriseDesktopApp,
  type EnterpriseDesktopBootstrap
} from "./entrypoint.ts";

export const enterpriseDesktopProductStartupFailureMessage =
  "Enterprise desktop startup failed.";
export const enterpriseDesktopProductProtocolScheme = "tutti-enterprise";
export const enterpriseDesktopProductModuleLoadTimeoutMs = 15_000;

export interface EnterpriseDesktopProductApp {
  exit(code: number): void;
}

export interface StartEnterpriseDesktopProductInput {
  app: EnterpriseDesktopProductApp;
  bootstrap: EnterpriseDesktopBootstrap;
  createComposition(): EnterpriseDesktopComposition;
  reportFailure(message: string): void;
}

export interface EnterpriseDesktopProductModule {
  createEnterpriseDesktopComposition(): EnterpriseDesktopComposition;
}

export interface StartEnterpriseDesktopProductFromModuleInput extends Omit<
  StartEnterpriseDesktopProductInput,
  "createComposition"
> {
  loadProductModule(): Promise<EnterpriseDesktopProductModule>;
  moduleLoadTimeoutMs?: number;
}

export async function startEnterpriseDesktopProductFromModule(
  input: StartEnterpriseDesktopProductFromModuleInput
): Promise<void> {
  let productModule: EnterpriseDesktopProductModule;
  try {
    productModule = await loadEnterpriseDesktopProductModule(
      input.loadProductModule(),
      input.moduleLoadTimeoutMs ?? enterpriseDesktopProductModuleLoadTimeoutMs
    );
    if (
      typeof productModule?.createEnterpriseDesktopComposition !== "function"
    ) {
      throw new Error("Enterprise product composition export is missing.");
    }
  } catch {
    failEnterpriseDesktopProduct(input);
    return;
  }

  await startEnterpriseDesktopProduct({
    ...input,
    createComposition: () => productModule.createEnterpriseDesktopComposition()
  });
}

async function loadEnterpriseDesktopProductModule(
  modulePromise: Promise<EnterpriseDesktopProductModule>,
  timeoutMs: number
): Promise<EnterpriseDesktopProductModule> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Enterprise product module timeout is invalid.");
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      modulePromise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Enterprise product module load timed out.")),
          timeoutMs
        );
      })
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

export function startEnterpriseDesktopProduct(
  input: StartEnterpriseDesktopProductInput
): Promise<void> {
  let composition: EnterpriseDesktopComposition;
  try {
    composition = input.createComposition();
    if (
      composition.authentication?.callbackProtocolScheme !==
      enterpriseDesktopProductProtocolScheme
    ) {
      throw new Error("Enterprise product callback protocol does not match.");
    }
  } catch {
    failEnterpriseDesktopProduct(input);
    return Promise.resolve();
  }

  return bootstrapEnterpriseDesktopApp(composition, input.bootstrap).catch(
    () => {
      failEnterpriseDesktopProduct(input);
    }
  );
}

function failEnterpriseDesktopProduct(
  input: Pick<StartEnterpriseDesktopProductInput, "app" | "reportFailure">
): void {
  input.reportFailure(enterpriseDesktopProductStartupFailureMessage);
  input.app.exit(1);
}
