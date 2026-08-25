import { app, crashReporter } from "electron";
import { bootstrapDesktopApp } from "../bootstrap.ts";
import { registerTuttiAssetProtocolScheme } from "../host/tuttiAssetProtocol.ts";
import {
  enterpriseDesktopProductStartupFailureMessage,
  startEnterpriseDesktopProductFromModule
} from "./productEntrypoint.ts";
import {
  installEnterpriseCrashDataPolicy,
  type EnterpriseCrashReporterStartSurface
} from "./crashDataPolicy.ts";

// Privileged schemes must be registered synchronously before Electron ready,
// independently of the bounded private product-module load.
registerTuttiAssetProtocolScheme();

try {
  installEnterpriseCrashDataPolicy({
    app,
    crashReporter,
    processCrashReporter: (
      process as typeof process & {
        crashReporter?: EnterpriseCrashReporterStartSurface;
      }
    ).crashReporter,
    registerProcessExitListener: (listener) => process.once("exit", listener)
  });

  void startEnterpriseDesktopProductFromModule({
    app,
    bootstrap: bootstrapDesktopApp,
    loadProductModule: () => import("@tutti-os/enterprise-desktop-product"),
    reportFailure(message) {
      process.stderr.write(`[enterprise-desktop] ${message}\n`);
    }
  });
} catch {
  process.stderr.write(
    `[enterprise-desktop] ${enterpriseDesktopProductStartupFailureMessage}\n`
  );
  app.exit(1);
}
