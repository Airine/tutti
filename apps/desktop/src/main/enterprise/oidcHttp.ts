export async function requestEnterpriseOIDCJson(input: {
  body?: string;
  fetch: typeof globalThis.fetch;
  maximumBytes: number;
  method: "GET" | "POST";
  signal?: AbortSignal;
  timeoutMs: number;
  url: string;
}): Promise<unknown> {
  const { release, response } = await request(input);
  try {
    if (
      !response.ok ||
      !isJsonContentType(response.headers.get("content-type"))
    ) {
      await cancelResponseBody(response);
      throw new Error("OIDC endpoint response is invalid");
    }
    const bytes = await readBoundedResponseBody(response, input.maximumBytes);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("OIDC endpoint response encoding is invalid");
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("OIDC endpoint response JSON is invalid");
    }
  } finally {
    release();
  }
}

export async function requestEnterpriseOIDCNoContent(input: {
  body: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
  signal?: AbortSignal;
  timeoutMs: number;
  url: string;
}): Promise<void> {
  const { release, response } = await request({ ...input, method: "POST" });
  try {
    await cancelResponseBody(response);
    if (!response.ok) {
      throw new Error("OIDC endpoint request failed");
    }
  } finally {
    release();
  }
}

async function request(input: {
  body?: string;
  fetch: typeof globalThis.fetch;
  headers?: HeadersInit;
  method: "GET" | "POST";
  signal?: AbortSignal;
  timeoutMs: number;
  url: string;
}): Promise<{ release(): void; response: Response }> {
  const abortController = new AbortController();
  const forwardAbort = (): void => {
    abortController.abort(input.signal?.reason);
  };
  if (input.signal?.aborted) {
    forwardAbort();
  } else {
    input.signal?.addEventListener("abort", forwardAbort, { once: true });
  }
  const timeout = setTimeout(() => abortController.abort(), input.timeoutMs);
  const release = (): void => {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", forwardAbort);
  };
  try {
    const response = await input.fetch(input.url, {
      ...(input.body === undefined ? {} : { body: input.body }),
      cache: "no-store",
      credentials: "omit",
      headers: {
        Accept: "application/json",
        ...input.headers,
        ...(input.body === undefined
          ? {}
          : { "Content-Type": "application/x-www-form-urlencoded" })
      },
      method: input.method,
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: abortController.signal
    });
    if (
      response.redirected ||
      (response.url !== "" && response.url !== input.url)
    ) {
      await cancelResponseBody(response);
      throw new Error("OIDC endpoint redirected");
    }
    return {
      release,
      response
    };
  } catch (error) {
    release();
    throw error;
  }
}

async function readBoundedResponseBody(
  response: Response,
  maximumBytes: number
): Promise<Uint8Array> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const parsed = Number(declaredLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximumBytes) {
      await cancelResponseBody(response);
      throw new Error("OIDC endpoint response is too large");
    }
  }
  if (!response.body) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      total += result.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("OIDC endpoint response is too large");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function isJsonContentType(value: string | null): boolean {
  if (!value) {
    return false;
  }
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}
