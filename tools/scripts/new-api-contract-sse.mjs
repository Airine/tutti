const defaultLimits = Object.freeze({
  eventBytes: 128 * 1024,
  lineCharacters: 64 * 1024,
  totalBytes: 2 * 1024 * 1024
});

/**
 * Parse a bounded JSON Server-Sent Events body without retaining raw response
 * content after each event is yielded.
 */
export async function* parseJsonSseStream(
  body,
  { limits = defaultLimits, signal } = {}
) {
  if (!body || typeof body.getReader !== "function") {
    throw new Error("SSE response body is unavailable");
  }
  const normalizedLimits = validateLimits(limits);
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let completed = false;
  let totalBytes = 0;

  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      throwIfAborted(signal);
      if (done) {
        completed = true;
        buffer += decoder.decode();
        break;
      }
      if (!(value instanceof Uint8Array)) {
        throw new Error("SSE response contains an invalid byte chunk");
      }
      totalBytes += value.byteLength;
      if (totalBytes > normalizedLimits.totalBytes) {
        throw new Error("SSE response exceeds the total byte limit");
      }
      buffer += decoder.decode(value, { stream: true });
      for (const frame of takeCompleteFrames(
        () => buffer,
        (next) => {
          buffer = next;
        }
      )) {
        throwIfAborted(signal);
        yield parseFrame(frame, normalizedLimits);
      }
    }

    if (buffer.length > 0) {
      throwIfAborted(signal);
      yield parseFrame(buffer, normalizedLimits);
    }
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // The signal or transport may already have closed the reader.
      }
    }
    reader.releaseLock();
  }
}

function* takeCompleteFrames(getBuffer, setBuffer) {
  while (true) {
    const buffer = getBuffer();
    const boundary = /(?:(?:\r\n|\r(?!\n)|(?<!\r)\n)){2}/u.exec(buffer);
    if (!boundary) {
      return;
    }
    const frame = buffer.slice(0, boundary.index);
    setBuffer(buffer.slice(boundary.index + boundary[0].length));
    if (frame.length > 0) {
      yield frame;
    }
  }
}

function parseFrame(frame, limits) {
  if (Buffer.byteLength(frame, "utf8") > limits.eventBytes) {
    throw new Error("SSE event exceeds the byte limit");
  }
  let eventName = "";
  const dataLines = [];
  for (const line of frame.split(/(?:\r\n|\n|\r)/u)) {
    if (line.length > limits.lineCharacters) {
      throw new Error("SSE line exceeds the character limit");
    }
    if (line === "" || line.startsWith(":")) {
      continue;
    }
    const colonIndex = line.indexOf(":");
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }
  if (dataLines.length === 0) {
    return { event: eventName, ignored: true };
  }
  const data = dataLines.join("\n");
  if (data === "[DONE]") {
    return { done: true, event: eventName };
  }
  let value;
  try {
    value = JSON.parse(data);
  } catch {
    throw new Error("SSE event data is not valid JSON");
  }
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new Error("SSE event data must contain a string type");
  }
  if (eventName !== "" && eventName !== value.type) {
    throw new Error("SSE event name does not match its data type");
  }
  return { event: eventName || value.type, value };
}

function validateLimits(limits) {
  const result = {};
  for (const key of ["eventBytes", "lineCharacters", "totalBytes"]) {
    const value = limits[key];
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`SSE ${key} limit must be a positive safe integer`);
    }
    result[key] = value;
  }
  if (result.eventBytes > result.totalBytes) {
    throw new Error("SSE event byte limit cannot exceed the total byte limit");
  }
  return result;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted", "AbortError");
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
