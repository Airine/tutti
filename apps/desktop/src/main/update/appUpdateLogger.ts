import type { DesktopLogger } from "../logging.ts";

interface ElectronUpdaterLogger {
  debug?(message?: unknown, ...optionalParams: unknown[]): void;
  error(message?: unknown, ...optionalParams: unknown[]): void;
  info(message?: unknown, ...optionalParams: unknown[]): void;
  warn(message?: unknown, ...optionalParams: unknown[]): void;
}

export function createElectronUpdaterLogger(options: {
  logger: Pick<DesktopLogger, "debug" | "error" | "info" | "warn">;
  shouldSuppressNoPublishedVersionsError(): boolean;
}): ElectronUpdaterLogger {
  const formatArguments = (
    message?: unknown,
    optionalParams: unknown[] = []
  ): string => [message, ...optionalParams].map(formatLogArgument).join(" ");

  return {
    debug(message, ...optionalParams) {
      options.logger.debug("electron updater debug", {
        detail: formatArguments(message, optionalParams)
      });
    },
    error(message, ...optionalParams) {
      if (
        options.shouldSuppressNoPublishedVersionsError() &&
        isNoPublishedVersionsLogArgument(message)
      ) {
        options.logger.info(
          "electron updater error deferred for prefixed GitHub release fallback",
          {
            detail: formatArguments(message, optionalParams)
          }
        );
        return;
      }

      options.logger.error("electron updater error", {
        detail: formatArguments(message, optionalParams)
      });
    },
    info(message, ...optionalParams) {
      options.logger.info("electron updater info", {
        detail: formatArguments(message, optionalParams)
      });
    },
    warn(message, ...optionalParams) {
      options.logger.warn("electron updater warning", {
        detail: formatArguments(message, optionalParams)
      });
    }
  };
}

function formatLogArgument(value: unknown): string {
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`;
  }

  return typeof value === "string" ? value : String(value);
}

function isNoPublishedVersionsLogArgument(value: unknown): boolean {
  return (
    (value instanceof Error &&
      value.message.includes("No published versions on GitHub")) ||
    formatLogArgument(value).includes("No published versions on GitHub")
  );
}
