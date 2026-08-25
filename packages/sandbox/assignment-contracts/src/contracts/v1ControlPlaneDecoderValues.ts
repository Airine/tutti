import {
  failContract,
  readContractNonNegativeInteger,
  readContractString
} from "./decoder.ts";
import {
  isAssignmentWebSocketChannel,
  type AssignmentWebSocketChannel
} from "./v1ControlPlane.ts";

export const maximumControlPlaneArrayElements = 256;

export function readControlPlaneWebSocketChannel(
  value: unknown,
  path: string
): AssignmentWebSocketChannel {
  if (!isAssignmentWebSocketChannel(value)) {
    failContract(path, "must be a known WebSocket channel");
  }
  return value;
}

export function validateControlPlaneWebSocketChannelSession(
  channel: AssignmentWebSocketChannel,
  sessionId: string | undefined,
  path: string
): void {
  if ((channel === "terminal") !== (sessionId !== undefined)) {
    failContract(
      path,
      channel === "terminal"
        ? "is required for a terminal ticket"
        : "is allowed only for a terminal ticket"
    );
  }
}

export function readOptionalControlPlaneAfterSeq(
  record: Record<string, unknown>,
  path: string
): { afterSeq?: number } {
  return Object.hasOwn(record, "afterSeq")
    ? {
        afterSeq: readContractNonNegativeInteger(
          record.afterSeq,
          `${path}.afterSeq`
        )
      }
    : {};
}

export function readControlPlaneOutputPath(
  value: unknown,
  path: string
): string {
  const result = readContractString(value, path);
  const segments = result.split("/");
  if (
    !result.startsWith("/workspace/outputs/") ||
    result.endsWith("/") ||
    result.includes("\\") ||
    segments
      .slice(1)
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    failContract(path, "must be a canonical /workspace/outputs descendant");
  }
  return result;
}

export function readControlPlaneDecodedArray<T>(
  value: unknown,
  path: string,
  decode: (value: unknown) => T
): T[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maximumControlPlaneArrayElements
  ) {
    failContract(
      path,
      `must be a plain array with at most ${maximumControlPlaneArrayElements} entries`
    );
  }
  const result: T[] = [];
  const expected = new Set(
    Array.from({ length: value.length }, (_, index) => String(index))
  );
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    if (typeof key !== "string" || !expected.delete(key)) {
      failContract(path, "contains unsupported or sparse entries");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      failContract(path, "must contain plain data entries");
    }
    result[Number(key)] = decode(descriptor.value);
  }
  if (expected.size > 0) {
    failContract(path, "must not be sparse");
  }
  return result;
}

export function readOptionalControlPlaneString(
  record: Record<string, unknown>,
  key: string,
  path: string
): string | undefined {
  return Object.hasOwn(record, key)
    ? readContractString(record[key], `${path}.${key}`)
    : undefined;
}

export function readControlPlaneAbsoluteUrl(
  value: unknown,
  path: string,
  protocol: "https:" | "wss:"
): string {
  const raw = readContractString(value, path);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    failContract(path, `must be an absolute ${protocol} URL`);
  }
  if (
    url.protocol !== protocol ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    failContract(path, `must be an absolute ${protocol} URL`);
  }
  return url.toString();
}

export function readPositiveControlPlaneInteger(
  value: unknown,
  path: string
): number {
  const result = readContractNonNegativeInteger(value, path);
  if (result === 0) failContract(path, "must be positive");
  return result;
}
