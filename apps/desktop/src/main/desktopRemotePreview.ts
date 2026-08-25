import type { DesktopRemotePreviewUrlRequest } from "../shared/contracts/ipc.ts";

export interface NormalizedDesktopRemotePreviewUrlRequest {
  assignmentId: string;
  path: string;
  port: number;
}

const remotePreviewRequestKeys = new Set(["assignmentId", "path", "port"]);
const remotePreviewPathMaximumLength = 2_048;

export function normalizeDesktopRemotePreviewUrlRequest(
  input: DesktopRemotePreviewUrlRequest,
  expectedAssignmentId: string
): NormalizedDesktopRemotePreviewUrlRequest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Remote preview request must be an object.");
  }
  const record = input as unknown as Record<string, unknown>;
  if (Object.keys(record).some((key) => !remotePreviewRequestKeys.has(key))) {
    throw new Error("Remote preview request contains unsupported fields.");
  }

  const assignmentId =
    typeof record.assignmentId === "string" ? record.assignmentId.trim() : "";
  if (!assignmentId || assignmentId !== expectedAssignmentId) {
    throw new Error(
      "Remote preview assignmentId must match the authenticated assignment."
    );
  }
  if (
    typeof record.port !== "number" ||
    !Number.isSafeInteger(record.port) ||
    record.port < 1 ||
    record.port > 65_535
  ) {
    throw new Error("Remote preview port must be an integer from 1 to 65535.");
  }
  if (record.path !== undefined && typeof record.path !== "string") {
    throw new Error("Remote preview path must be a string.");
  }

  return {
    assignmentId,
    path: normalizeDesktopRemotePreviewPath(record.path ?? ""),
    port: record.port
  };
}

export function normalizeDesktopRemotePreviewPath(value: string): string {
  const trimmedForAbsoluteCheck = value.trim();
  if (
    value.length > remotePreviewPathMaximumLength ||
    trimmedForAbsoluteCheck.startsWith("/") ||
    trimmedForAbsoluteCheck.startsWith("\\") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    /^[A-Za-z][A-Za-z\d+.-]*:/u.test(trimmedForAbsoluteCheck) ||
    containsASCIIControlCharacter(value)
  ) {
    throw new Error("Remote preview path must be a relative URL path.");
  }

  const preserveTrailingSlash = value.endsWith("/");
  const normalizedSegments: string[] = [];
  for (const encodedSegment of value.split("/")) {
    if (!encodedSegment) {
      continue;
    }
    let segment: string;
    try {
      segment = decodeURIComponent(encodedSegment);
    } catch {
      throw new Error("Remote preview path contains invalid URL encoding.");
    }
    if (segment === ".") {
      continue;
    }
    if (
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      /%[0-9A-Fa-f]{2}/u.test(segment) ||
      containsASCIIControlCharacter(segment)
    ) {
      throw new Error("Remote preview path contains an unsafe segment.");
    }
    normalizedSegments.push(encodeURIComponent(segment));
  }

  const normalized = normalizedSegments.join("/");
  return preserveTrailingSlash && normalized ? `${normalized}/` : normalized;
}

export function validateDesktopRemotePreviewUrl(
  value: string,
  previewBaseUrl: string,
  mainOnlyAccessToken: string
): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || normalized !== value || value.length > 8_192) {
    throw new Error(
      "Remote preview resolver must return an absolute HTTPS URL."
    );
  }
  let resolved: URL;
  try {
    resolved = new URL(normalized);
  } catch {
    throw new Error(
      "Remote preview resolver must return an absolute HTTPS URL."
    );
  }
  if (
    resolved.protocol !== "https:" ||
    resolved.username !== "" ||
    resolved.password !== "" ||
    resolved.hash !== ""
  ) {
    throw new Error(
      "Remote preview resolver must return an absolute HTTPS URL."
    );
  }

  const base = new URL(previewBaseUrl);
  assertRemotePreviewResultPathIsSafe(resolved.pathname);
  const basePath = base.pathname.endsWith("/")
    ? base.pathname
    : `${base.pathname}/`;
  if (
    resolved.origin !== base.origin ||
    (resolved.pathname !== base.pathname &&
      !resolved.pathname.startsWith(basePath))
  ) {
    throw new Error(
      "Remote preview resolver URL must stay under the configured preview base."
    );
  }
  assertRemotePreviewResultDoesNotExposeAccessToken(
    resolved,
    mainOnlyAccessToken
  );
  return resolved.toString();
}

function assertRemotePreviewResultPathIsSafe(pathname: string): void {
  for (const encodedSegment of pathname.split("/")) {
    if (!encodedSegment) {
      continue;
    }
    let segment: string;
    try {
      segment = decodeURIComponent(encodedSegment);
    } catch {
      throw new Error("Remote preview resolver URL path is invalid.");
    }
    // A private proxy must not be able to reinterpret a second decoding pass
    // as a dot segment or reserved separator. Reject all nested percent octets
    // rather than guessing how that private implementation decodes routes.
    if (
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      /%[0-9A-Fa-f]{2}/u.test(segment) ||
      containsASCIIControlCharacter(segment)
    ) {
      throw new Error("Remote preview resolver URL path is unsafe.");
    }
  }
}

function assertRemotePreviewResultDoesNotExposeAccessToken(
  url: URL,
  accessToken: string
): void {
  const token = accessToken.trim();
  if (!token) {
    throw new Error("Remote preview resolver access token is unavailable.");
  }
  const route = `${url.pathname}${url.search}`;
  const queryParts = [...url.searchParams.entries()].flat();
  const tokenRepresentations = [token];
  for (let index = 0; index < 4; index += 1) {
    const encoded = encodeURIComponent(tokenRepresentations.at(-1) ?? token);
    if (encoded === tokenRepresentations.at(-1)) {
      break;
    }
    tokenRepresentations.push(encoded);
  }
  if (
    tokenRepresentations.some(
      (candidate) =>
        route.includes(candidate) ||
        queryParts.some((value) => value.includes(candidate))
    )
  ) {
    throw new Error(
      "Remote preview resolver URL must not expose the main access token."
    );
  }
}

function containsASCIIControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}
