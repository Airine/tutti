import { createHash, randomBytes } from "node:crypto";
import { connect as connectTls } from "node:tls";

const webSocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const defaultMaximumFrameBytes = 256 * 1024;
const defaultMaximumQueuedMessages = 64;

export function connectBoundedWssJsonClient(value, options = {}) {
  const url = normalizeWssUrl(value);
  const maximumFrameBytes = readPositiveInteger(
    options.maximumFrameBytes,
    defaultMaximumFrameBytes,
    "maximum frame bytes"
  );
  const maximumQueuedMessages = readPositiveInteger(
    options.maximumQueuedMessages,
    defaultMaximumQueuedMessages,
    "maximum queued messages"
  );
  const timeoutMs = readPositiveInteger(
    options.timeoutMs,
    15_000,
    "connection timeout"
  );
  const key = randomBytes(16).toString("base64");

  return new Promise((resolveClient, rejectClient) => {
    let handshake = Buffer.alloc(0);
    let settled = false;
    const socket = connectTls({
      ALPNProtocols: ["http/1.1"],
      host: url.hostname,
      port: Number(url.port || 443),
      rejectUnauthorized: true,
      servername: url.hostname
    });
    const timeout = setTimeout(() => {
      fail(new Error("WSS connection timed out."));
    }, timeoutMs);

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      rejectClient(error);
    };

    socket.setNoDelay(true);
    socket.once("secureConnect", () => {
      socket.write(createUpgradeRequest(url, key), "ascii");
    });
    socket.on("data", (chunk) => {
      if (settled) return;
      handshake = Buffer.concat([handshake, chunk]);
      if (handshake.length > 32 * 1024) {
        fail(new Error("WSS upgrade response exceeded its bound."));
        return;
      }
      const boundary = handshake.indexOf("\r\n\r\n");
      if (boundary === -1) return;
      try {
        validateUpgradeResponse(handshake.subarray(0, boundary + 4), key);
      } catch (error) {
        fail(error);
        return;
      }
      const remaining = handshake.subarray(boundary + 4);
      settled = true;
      clearTimeout(timeout);
      socket.removeAllListeners("data");
      const client = createConnectedClient({
        maximumFrameBytes,
        maximumQueuedMessages,
        socket
      });
      if (remaining.length > 0) client.acceptBytes(remaining);
      resolveClient(client.publicClient);
    });
    socket.once("error", fail);
    socket.once("close", () => {
      if (!settled) fail(new Error("WSS closed during its upgrade."));
    });
  });
}

function createConnectedClient({
  maximumFrameBytes,
  maximumQueuedMessages,
  socket
}) {
  let failed = null;
  let fragments = [];
  let fragmentBytes = 0;
  let fragmentOpcode = null;
  let input = Buffer.alloc(0);
  const messages = [];
  const waiters = [];

  const fail = (error) => {
    if (failed) return;
    failed = error instanceof Error ? error : new Error(String(error));
    socket.destroy();
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      clearTimeout(waiter.timeout);
      waiter.reject(failed);
    }
  };

  const enqueueMessage = (message) => {
    const waiter = waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timeout);
      waiter.resolve(message);
      return;
    }
    if (messages.length >= maximumQueuedMessages) {
      fail(new Error("WSS message queue exceeded its bound."));
      return;
    }
    messages.push(message);
  };

  const finishMessage = (opcode, chunks, byteLength) => {
    if (opcode !== 0x1) {
      fail(new Error("WSS returned an unsupported binary message."));
      return;
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks, byteLength)
      );
    } catch {
      fail(new Error("WSS returned invalid UTF-8."));
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      fail(new Error("WSS returned invalid JSON."));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail(new Error("WSS returned a non-object JSON message."));
      return;
    }
    enqueueMessage(parsed);
  };

  const acceptFrame = ({ fin, opcode, payload }) => {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) {
        fail(new Error("WSS returned an invalid control frame."));
        return;
      }
      if (opcode === 0x8) {
        fail(new Error("WSS peer closed the connection."));
      } else if (opcode === 0x9) {
        writeMaskedFrame(socket, 0x0a, payload);
      } else if (opcode !== 0x0a) {
        fail(new Error("WSS returned an unknown control frame."));
      }
      return;
    }

    if (opcode === 0x0) {
      if (fragmentOpcode === null) {
        fail(new Error("WSS returned an unexpected continuation frame."));
        return;
      }
      fragments.push(payload);
      fragmentBytes += payload.length;
      if (fragmentBytes > maximumFrameBytes) {
        fail(new Error("WSS fragmented message exceeded its bound."));
        return;
      }
      if (fin) {
        finishMessage(fragmentOpcode, fragments, fragmentBytes);
        fragments = [];
        fragmentBytes = 0;
        fragmentOpcode = null;
      }
      return;
    }

    if (![0x1, 0x2].includes(opcode) || fragmentOpcode !== null) {
      fail(new Error("WSS returned an invalid data frame sequence."));
      return;
    }
    if (fin) {
      finishMessage(opcode, [payload], payload.length);
      return;
    }
    fragmentOpcode = opcode;
    fragments = [payload];
    fragmentBytes = payload.length;
  };

  const acceptBytes = (chunk) => {
    if (failed) return;
    try {
      input = Buffer.concat([input, chunk]);
      if (input.length > maximumFrameBytes + 32 * 1024) {
        fail(new Error("WSS receive buffer exceeded its bound."));
        return;
      }
      while (!failed) {
        const frame = readServerFrame(input, maximumFrameBytes);
        if (!frame) return;
        input = input.subarray(frame.byteLength);
        acceptFrame(frame);
      }
    } catch (error) {
      fail(error);
    }
  };

  socket.on("data", acceptBytes);
  socket.on("error", (error) => fail(error));
  socket.on("close", () => {
    if (!failed) fail(new Error("WSS transport closed."));
  });

  return {
    acceptBytes,
    publicClient: Object.freeze({
      dispose() {
        if (!failed) failed = new Error("WSS client disposed.");
        socket.destroy();
        while (waiters.length > 0) {
          const waiter = waiters.shift();
          clearTimeout(waiter.timeout);
          waiter.reject(failed);
        }
      },
      nextJson(timeoutMs = 15_000) {
        if (messages.length > 0) return Promise.resolve(messages.shift());
        if (failed) return Promise.reject(failed);
        const boundedTimeoutMs = readPositiveInteger(
          timeoutMs,
          15_000,
          "message timeout"
        );
        return new Promise((resolveMessage, rejectMessage) => {
          const waiter = {
            reject: rejectMessage,
            resolve: resolveMessage,
            timeout: null
          };
          waiter.timeout = setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index !== -1) waiters.splice(index, 1);
            rejectMessage(new Error("WSS message timed out."));
          }, boundedTimeoutMs);
          waiters.push(waiter);
        });
      },
      sendJson(value) {
        if (failed) throw failed;
        const payload = Buffer.from(JSON.stringify(value), "utf8");
        if (payload.length > maximumFrameBytes) {
          throw new Error("WSS outbound JSON exceeded its bound.");
        }
        writeMaskedFrame(socket, 0x1, payload);
      }
    })
  };
}

function readServerFrame(buffer, maximumFrameBytes) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  if ((first & 0x70) !== 0 || (second & 0x80) !== 0) {
    throw new Error("WSS server returned reserved or masked frame bits.");
  }
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  let headerBytes = 2;
  let payloadBytes = second & 0x7f;
  if (payloadBytes === 126) {
    if (buffer.length < 4) return null;
    headerBytes = 4;
    payloadBytes = buffer.readUInt16BE(2);
  } else if (payloadBytes === 127) {
    if (buffer.length < 10) return null;
    headerBytes = 10;
    const length = buffer.readBigUInt64BE(2);
    if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("WSS frame length is unsafe.");
    }
    payloadBytes = Number(length);
  }
  if (payloadBytes > maximumFrameBytes) {
    throw new Error("WSS frame exceeded its bound.");
  }
  if (buffer.length < headerBytes + payloadBytes) return null;
  return {
    byteLength: headerBytes + payloadBytes,
    fin,
    opcode,
    payload: buffer.subarray(headerBytes, headerBytes + payloadBytes)
  };
}

function writeMaskedFrame(socket, opcode, payload) {
  const mask = randomBytes(4);
  const extendedBytes =
    payload.length < 126 ? 0 : payload.length <= 65_535 ? 2 : 8;
  const header = Buffer.alloc(2 + extendedBytes + mask.length);
  header[0] = 0x80 | opcode;
  if (extendedBytes === 0) {
    header[1] = 0x80 | payload.length;
  } else if (extendedBytes === 2) {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  mask.copy(header, 2 + extendedBytes);
  const masked = Buffer.allocUnsafe(payload.length);
  for (let index = 0; index < payload.length; index += 1) {
    masked[index] = payload[index] ^ mask[index % 4];
  }
  socket.write(Buffer.concat([header, masked]));
}

function createUpgradeRequest(url, key) {
  const host =
    url.port && url.port !== "443"
      ? `${url.hostname}:${url.port}`
      : url.hostname;
  return [
    `GET ${url.pathname}${url.search} HTTP/1.1`,
    `Host: ${host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    "",
    ""
  ].join("\r\n");
}

function validateUpgradeResponse(buffer, key) {
  const lines = buffer.toString("latin1").split("\r\n");
  if (!/^HTTP\/1\.[01] 101(?: |$)/u.test(lines.shift() ?? "")) {
    throw new Error("WSS upgrade was rejected.");
  }
  const headers = new Map();
  for (const line of lines) {
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator <= 0)
      throw new Error("WSS upgrade returned invalid headers.");
    const name = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    headers.set(
      name,
      headers.has(name) ? `${headers.get(name)},${value}` : value
    );
  }
  const connection = (headers.get("connection") ?? "")
    .toLowerCase()
    .split(",")
    .map((value) => value.trim());
  const expectedAccept = createHash("sha1")
    .update(`${key}${webSocketGuid}`, "ascii")
    .digest("base64");
  if (
    headers.get("upgrade")?.toLowerCase() !== "websocket" ||
    !connection.includes("upgrade") ||
    headers.get("sec-websocket-accept") !== expectedAccept
  ) {
    throw new Error("WSS upgrade response is not authentic.");
  }
}

function normalizeWssUrl(value) {
  const url = new URL(value);
  if (
    url.protocol !== "wss:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    !url.hostname
  ) {
    throw new Error("WSS URL is invalid.");
  }
  return url;
}

function readPositiveInteger(value, fallback, label) {
  const candidate = value ?? fallback;
  if (!Number.isSafeInteger(candidate) || candidate < 1) {
    throw new Error(`WSS ${label} is invalid.`);
  }
  return candidate;
}
