import { remoteUrlPathHasUnsafeEncoding } from "../../../../shared/remoteUrlPath.ts";

const retryableRemoteRestMethods = new Set(["GET", "HEAD"]);
const retryableRemoteRestStatuses = new Set([408, 425, 429, 502, 503, 504]);

const remoteRestMaximumAttempts = 3;
const remoteRestInitialBackoffMs = 100;
const remoteRestMaximumBackoffMs = 2_000;

export interface DesktopRemoteRestRetryBarrier {
  beforeRetry(): Promise<void>;
}

interface DesktopRemoteRestFetchDependencies {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
}

export function createDesktopRemoteRestFetch(
  input: DesktopRemoteRestRetryBarrier & { apiBaseUrl: string },
  dependencies: DesktopRemoteRestFetchDependencies = {}
): typeof globalThis.fetch {
  const apiBaseUrl = normalizeRemoteRestApiBaseUrl(input.apiBaseUrl);
  const fetchRequest = dependencies.fetch ?? globalThis.fetch.bind(globalThis);
  const now = dependencies.now ?? Date.now;
  const sleep = dependencies.sleep ?? sleepWithAbort;

  return async (requestInput, requestInit) => {
    const request = new Request(requestInput, {
      ...requestInit,
      cache: "no-store",
      credentials: "include",
      redirect: "error"
    });
    assertRemoteRestRequestUrl(request.url, apiBaseUrl);

    const retryableMethod = retryableRemoteRestMethods.has(
      request.method.toUpperCase()
    );
    if (!retryableMethod) {
      return fetchRequest(request);
    }

    for (let attempt = 1; attempt <= remoteRestMaximumAttempts; attempt += 1) {
      throwIfRequestAborted(request.signal);
      let response: Response;
      try {
        response = await fetchRequest(request.clone());
      } catch (error) {
        if (
          attempt >= remoteRestMaximumAttempts ||
          !isRetryableRemoteRestNetworkError(error, request.signal)
        ) {
          throw error;
        }
        await prepareRemoteRestRetry({
          attempt,
          barrier: input,
          now,
          request,
          sleep
        });
        continue;
      }

      if (
        attempt >= remoteRestMaximumAttempts ||
        !retryableRemoteRestStatuses.has(response.status)
      ) {
        return response;
      }

      const retryAfter = response.headers.get("retry-after");
      await cancelRemoteRestResponseBody(response);
      await prepareRemoteRestRetry({
        attempt,
        barrier: input,
        now,
        request,
        retryAfter,
        sleep
      });
    }

    throw new Error("Remote REST retry state is invalid.");
  };
}

interface PrepareRemoteRestRetryInput {
  attempt: number;
  barrier: DesktopRemoteRestRetryBarrier;
  now: () => number;
  request: Request;
  retryAfter?: string | null;
  sleep: (delayMs: number, signal: AbortSignal) => Promise<void>;
}

async function prepareRemoteRestRetry({
  attempt,
  barrier,
  now,
  request,
  retryAfter,
  sleep
}: PrepareRemoteRestRetryInput): Promise<void> {
  const signal = request.signal;
  const delayMs = resolveRemoteRestRetryDelay(attempt, retryAfter, now());
  await sleep(delayMs, signal);
  throwIfRequestAborted(signal);
  await barrier.beforeRetry();
  throwIfRequestAborted(signal);
}

function resolveRemoteRestRetryDelay(
  attempt: number,
  retryAfter: string | null | undefined,
  nowUnixMs: number
): number {
  const exponent = Math.max(0, attempt - 1);
  const exponentialDelay = Math.min(
    remoteRestInitialBackoffMs * 2 ** exponent,
    remoteRestMaximumBackoffMs
  );
  const requestedDelay = parseRemoteRestRetryAfter(retryAfter, nowUnixMs);
  return Math.min(
    Math.max(exponentialDelay, requestedDelay ?? 0),
    remoteRestMaximumBackoffMs
  );
}

function parseRemoteRestRetryAfter(
  value: string | null | undefined,
  nowUnixMs: number
): number | null {
  const normalized = value?.trim() ?? "";
  if (!normalized || normalized.length > 128) {
    return null;
  }
  if (/^\d+$/u.test(normalized)) {
    const seconds = Number(normalized);
    if (!Number.isFinite(seconds)) {
      return remoteRestMaximumBackoffMs;
    }
    return Math.min(seconds * 1_000, remoteRestMaximumBackoffMs);
  }
  const timestamp = Date.parse(normalized);
  if (!Number.isFinite(timestamp)) {
    return null;
  }
  return Math.min(
    Math.max(0, timestamp - nowUnixMs),
    remoteRestMaximumBackoffMs
  );
}

function normalizeRemoteRestApiBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Remote REST API base URL is invalid.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Remote REST API base URL is invalid.");
  }
  return url;
}

function assertRemoteRestRequestUrl(value: string, apiBaseUrl: URL): void {
  let requestUrl: URL;
  try {
    requestUrl = new URL(value);
  } catch {
    throw new Error("Remote REST request URL is invalid.");
  }
  const basePathPrefix = apiBaseUrl.pathname.endsWith("/")
    ? apiBaseUrl.pathname
    : `${apiBaseUrl.pathname}/`;
  if (
    requestUrl.protocol !== "https:" ||
    requestUrl.username ||
    requestUrl.password ||
    requestUrl.hash ||
    requestUrl.origin !== apiBaseUrl.origin ||
    remoteUrlPathHasUnsafeEncoding(requestUrl.pathname) ||
    (requestUrl.pathname !== apiBaseUrl.pathname &&
      !requestUrl.pathname.startsWith(basePathPrefix))
  ) {
    throw new Error("Remote REST request escaped the assignment API prefix.");
  }
}

function isRetryableRemoteRestNetworkError(
  error: unknown,
  signal: AbortSignal
): boolean {
  return !signal.aborted && error instanceof TypeError;
}

async function cancelRemoteRestResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The response is being discarded. A transport-specific cancellation
    // failure must not expose its body or bypass the bounded retry policy.
  }
}

function sleepWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  throwIfRequestAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      reject(requestAbortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
}

function throwIfRequestAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw requestAbortReason(signal);
  }
}

function requestAbortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ?? new DOMException("The request was aborted.", "AbortError")
  );
}
