import type { DesktopRuntimeMode } from "../shared/contracts/runtime.ts";

const forbiddenElectronSwitches = new Set([
  "allow-file-access-from-files",
  "allow-insecure-localhost",
  "allow-running-insecure-content",
  "allow-universal-access-from-files",
  "browser-subprocess-path",
  "debug",
  "debug-brk",
  "debug-port",
  "disable-features",
  "disable-gpu-sandbox",
  "disable-sandbox",
  "disable-seccomp-filter-sandbox",
  "disable-setuid-sandbox",
  "disable-site-isolation-trials",
  "disable-web-security",
  "disk-cache-dir",
  "enable-features",
  "enable-logging",
  "gpu-launcher",
  "heap-prof",
  "heap-prof-dir",
  "heap-prof-name",
  "heapsnapshot-near-heap-limit",
  "host-resolver-rules",
  "ignore-certificate-errors",
  "ignore-certificate-errors-spki-list",
  "inspect",
  "inspect-brk",
  "inspect-brk-node",
  "inspect-port",
  "inspect-publish-uid",
  "js-flags",
  "load-extension",
  "log-file",
  "log-net-log",
  "net-log-capture-mode",
  "no-proxy-server",
  "no-sandbox",
  "no-zygote",
  "proxy-pac-url",
  "proxy-bypass-list",
  "proxy-server",
  "remote-allow-origins",
  "remote-debugging-address",
  "remote-debugging-pipe",
  "remote-debugging-port",
  "renderer-cmd-prefix",
  "report-directory",
  "report-filename",
  "report-on-fatalerror",
  "report-uncaught-exception",
  "single-process",
  "ssl-key-log-file",
  "tls-keylog",
  "trace-config-file",
  "trace-event-categories",
  "trace-event-file-pattern",
  "trace-startup",
  "trace-startup-file",
  "tutti-remote-capabilities",
  "tutti-remote-watermark",
  "tutti-runtime-mode",
  "user-data-dir",
  "utility-cmd-prefix",
  "v",
  "vmodule"
]);

const forbiddenElectronEnvironmentVariables = [
  "CHROME_LOG_FILE",
  "ELECTRON_ENABLE_LOGGING",
  "ELECTRON_ENABLE_STACK_DUMPING",
  "ELECTRON_LOG_FILE",
  "ELECTRON_RUN_AS_NODE",
  "NODE_EXTRA_CA_CERTS",
  "NODE_DEBUG",
  "NODE_DEBUG_NATIVE",
  "NODE_OPTIONS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SSLKEYLOGFILE",
  "TUTTI_APP_UPDATE_CURRENT_VERSION",
  "TUTTI_APP_UPDATE_DEV",
  "TUTTI_APP_UPDATE_LATEST_VERSION",
  "TUTTI_APP_UPDATE_MOCK",
  "TUTTI_ELECTRON_JS_FLAGS",
  "TUTTI_ELECTRON_REMOTE_DEBUGGING_PORT"
] as const;

// Electron/Chromium can append feature switches internally. Inspect every
// user-supplied argv switch above, but query app.commandLine only for switches
// that a normal packaged runtime must never synthesize on its own.
const forbiddenActiveElectronSwitches = new Set([
  "allow-file-access-from-files",
  "allow-insecure-localhost",
  "allow-running-insecure-content",
  "allow-universal-access-from-files",
  "disable-gpu-sandbox",
  "disable-sandbox",
  "disable-seccomp-filter-sandbox",
  "disable-setuid-sandbox",
  "disable-site-isolation-trials",
  "disable-web-security",
  "disk-cache-dir",
  "enable-logging",
  "host-resolver-rules",
  "ignore-certificate-errors",
  "ignore-certificate-errors-spki-list",
  "inspect",
  "inspect-brk",
  "inspect-brk-node",
  "inspect-port",
  "inspect-publish-uid",
  "js-flags",
  "load-extension",
  "log-file",
  "log-net-log",
  "net-log-capture-mode",
  "no-proxy-server",
  "no-sandbox",
  "proxy-pac-url",
  "proxy-bypass-list",
  "proxy-server",
  "remote-allow-origins",
  "remote-debugging-address",
  "remote-debugging-pipe",
  "remote-debugging-port",
  "ssl-key-log-file",
  "trace-config-file",
  "trace-startup",
  "trace-startup-file",
  "tutti-remote-capabilities",
  "tutti-remote-watermark",
  "tutti-runtime-mode",
  "user-data-dir",
  "v",
  "vmodule"
]);

export interface DesktopElectronCommandLinePolicyInput {
  argv: readonly string[];
  environment: Readonly<Record<string, string | undefined>>;
  hasCommandLineSwitch?: (name: string) => boolean;
  hasInjectedBackendRuntime: boolean;
  isPackaged: boolean;
  runtimeMode: DesktopRuntimeMode;
}

export type DesktopElectronCommandLineViolation =
  | { kind: "environment"; name: string }
  | { kind: "switch"; name: string };

export function assertDesktopElectronCommandLineIsSafe(
  input: DesktopElectronCommandLinePolicyInput
): void {
  const violation = findDesktopElectronCommandLineViolation(input);
  if (!violation) {
    return;
  }
  throw new Error(
    `Desktop startup rejected unsafe Electron ${violation.kind} ${violation.name}.`
  );
}

export function findDesktopElectronCommandLineViolation(
  input: DesktopElectronCommandLinePolicyInput
): DesktopElectronCommandLineViolation | undefined {
  if (!requiresClosedElectronCommandLine(input)) {
    return undefined;
  }

  for (const argument of input.argv) {
    const switchName = electronSwitchName(argument);
    if (switchName && forbiddenElectronSwitches.has(switchName)) {
      return { kind: "switch", name: switchName };
    }
  }
  for (const switchName of forbiddenActiveElectronSwitches) {
    if (input.hasCommandLineSwitch?.(switchName)) {
      return { kind: "switch", name: switchName };
    }
  }
  for (const name of forbiddenElectronEnvironmentVariables) {
    if (input.environment[name]?.trim()) {
      return { kind: "environment", name };
    }
  }
  const tuttiEnvironment = input.environment.TUTTI_ENV?.trim().toLowerCase();
  if (tuttiEnvironment && tuttiEnvironment !== "production") {
    return { kind: "environment", name: "TUTTI_ENV" };
  }
  return undefined;
}

function requiresClosedElectronCommandLine(
  input: Pick<
    DesktopElectronCommandLinePolicyInput,
    "hasInjectedBackendRuntime" | "isPackaged" | "runtimeMode"
  >
): boolean {
  return (
    input.isPackaged ||
    input.runtimeMode === "remote" ||
    input.hasInjectedBackendRuntime
  );
}

function electronSwitchName(argument: string): string | undefined {
  const match = /^(?:--?|\/)([^=\s]+)(?:=.*)?$/u.exec(argument.trim());
  return match?.[1]?.toLowerCase();
}
