export function normalizeAppUpdateMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return summarizeUpdateErrorMessage(error.message);
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return summarizeUpdateErrorMessage(error);
  }

  return "Unknown update error";
}

export function formatAppUpdateErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }

  return typeof error === "string" ? error : String(error);
}

function summarizeUpdateErrorMessage(message: string): string {
  const normalized = message.replace(/\s+/g, " ").trim();
  if (normalized.includes("Cannot parse releases feed")) {
    return "Unable to read the update feed from GitHub Releases.";
  }
  if (
    normalized.includes("Code signature at URL") &&
    normalized.includes("did not pass validation")
  ) {
    return "macOS rejected the downloaded update because its code signature did not match this build. Download the latest release manually.";
  }
  if (
    normalized.includes("net::ERR_INTERNET_DISCONNECTED") ||
    normalized.includes("net::ERR_NETWORK_CHANGED")
  ) {
    return "Network connection was interrupted while checking for updates.";
  }

  return normalized.length <= 160
    ? normalized
    : `${normalized.slice(0, 157).trimEnd()}...`;
}
