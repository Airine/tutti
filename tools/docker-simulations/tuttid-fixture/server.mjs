#!/usr/bin/env node
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { TextDecoder } from "node:util";
import { URL } from "node:url";

const port = readPort(process.env.PORT ?? "8086");
const assignmentId = readIdentifier(
  process.env.ASSIGNMENT_ID ?? "assignment-local-demo",
  "assignment",
);
const fixtureBearerToken = readToken(
  process.env.FIXTURE_BEARER_TOKEN ?? "fixture-tuttid-token",
);
const websocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const maximumBufferedFrameBytes = 2_048;
const decoder = new TextDecoder("utf-8", { fatal: true });

const server = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    sendJson(response, 200, {
      scope: "tutti-sim-tuttid-fixture",
      status: "ok",
    });
    return;
  }
  sendJson(response, 404, { error: "not_found" });
});

server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url, "http://127.0.0.1");
  const match =
    /^\/internal\/v1\/assignments\/([^/]+)\/(events|terminal)$/u.exec(
      url.pathname,
    );
  if (
    !match ||
    url.search !== "" ||
    match[1] !== assignmentId ||
    !isAuthorized(request.headers.authorization) ||
    !isValidWebSocketHandshake(request)
  ) {
    rejectUpgrade(socket);
    return;
  }

  const route = match[2];
  const key = request.headers["sec-websocket-key"];
  const accept = createHash("sha1")
    .update(`${key}${websocketGuid}`)
    .digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"),
    "ascii",
  );
  socket.write(
    encodeWebSocketFrame(
      0x1,
      JSON.stringify({
        assignmentId,
        route,
        sequence: 1,
        type: "fixture.ready",
        upstream: "tuttid",
      }),
    ),
  );
  installFixtureProtocol(socket, head, { assignmentId, route });
});

server.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`[sim-tuttid-fixture] listening on ${port}`);
});

function installFixtureProtocol(socket, initialData, scope) {
  let buffered = Buffer.alloc(0);
  let settled = false;
  const timeout = setTimeout(() => closeWithCode(1008), 5_000);
  timeout.unref();

  const closeWithCode = (code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    if (!socket.destroyed) {
      socket.end(
        encodeWebSocketFrame(
          0x8,
          Buffer.from([(code >> 8) & 0xff, code & 0xff]),
        ),
      );
    }
  };
  const consume = (chunk) => {
    if (settled || !Buffer.isBuffer(chunk)) return;
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length > maximumBufferedFrameBytes) {
      closeWithCode(1009);
      return;
    }
    while (!settled) {
      let frame;
      try {
        frame = decodeClientWebSocketFrame(buffered);
      } catch {
        closeWithCode(1002);
        return;
      }
      if (!frame) return;
      buffered = buffered.subarray(frame.byteLength);
      if (frame.opcode === 0x8) {
        closeWithCode(1000);
        return;
      }
      if (frame.opcode === 0x9) {
        socket.write(encodeWebSocketFrame(0xa, frame.payload));
        continue;
      }
      if (frame.opcode !== 0x1 || !isFixtureProbe(frame.payload)) {
        closeWithCode(1002);
        return;
      }
      socket.end(
        Buffer.concat([
          encodeWebSocketFrame(
            0x1,
            JSON.stringify({
              assignmentId: scope.assignmentId,
              route: scope.route,
              sequence: 2,
              type: "fixture.echo",
              upstream: "tuttid",
            }),
          ),
          encodeWebSocketFrame(0x8, Buffer.from([0x03, 0xe8])),
        ]),
      );
      settled = true;
      clearTimeout(timeout);
    }
  };

  socket.on("data", consume);
  socket.once("close", () => {
    settled = true;
    clearTimeout(timeout);
  });
  socket.once("error", () => {
    settled = true;
    clearTimeout(timeout);
  });
  if (initialData.length > 0) consume(initialData);
}

function decodeClientWebSocketFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  const final = (first & 0x80) !== 0;
  const reserved = first & 0x70;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let payloadLength = second & 0x7f;
  let offset = 2;
  if (payloadLength === 126) {
    if (buffer.length < 4) return null;
    payloadLength = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLength === 127) {
    throw new Error("fixture WebSocket frame is too large");
  }
  if (
    !final ||
    reserved !== 0 ||
    !masked ||
    payloadLength > maximumBufferedFrameBytes - 8
  ) {
    throw new Error("fixture WebSocket frame is invalid");
  }
  const byteLength = offset + 4 + payloadLength;
  if (buffer.length < byteLength) return null;
  const mask = buffer.subarray(offset, offset + 4);
  const payload = Buffer.from(buffer.subarray(offset + 4, byteLength));
  for (let index = 0; index < payload.length; index += 1) {
    payload[index] ^= mask[index % 4];
  }
  return { byteLength, opcode, payload };
}

function isFixtureProbe(payload) {
  let value;
  try {
    value = JSON.parse(decoder.decode(payload));
  } catch {
    return false;
  }
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).sort().join(",") === "sequence,type" &&
    value.sequence === 1 &&
    value.type === "fixture.probe"
  );
}

function encodeWebSocketFrame(opcode, value) {
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
  if (payload.length > 65_535) {
    throw new Error("fixture WebSocket response is too large");
  }
  const header =
    payload.length <= 125
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([
          0x80 | opcode,
          126,
          (payload.length >> 8) & 0xff,
          payload.length & 0xff,
        ]);
  return Buffer.concat([header, payload]);
}

function isAuthorized(value) {
  const match = /^Bearer ([A-Za-z0-9._~-]{1,256})$/u.exec(value ?? "");
  if (!match) return false;
  return timingSafeEqual(
    createHash("sha256").update(match[1]).digest(),
    createHash("sha256").update(fixtureBearerToken).digest(),
  );
}

function isValidWebSocketHandshake(request) {
  const connectionTokens = String(request.headers.connection ?? "")
    .toLowerCase()
    .split(",")
    .map((value) => value.trim());
  const key = request.headers["sec-websocket-key"];
  return (
    request.method === "GET" &&
    request.headers.upgrade?.toLowerCase() === "websocket" &&
    connectionTokens.includes("upgrade") &&
    request.headers["sec-websocket-version"] === "13" &&
    typeof key === "string" &&
    /^[A-Za-z0-9+/]{22}==$/u.test(key) &&
    Buffer.from(key, "base64").length === 16
  );
}

function rejectUpgrade(socket) {
  const body = JSON.stringify({ error: "denied" });
  socket.end(
    [
      "HTTP/1.1 403 Rejected",
      "Connection: close",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(body)}`,
      "",
      body,
    ].join("\r\n"),
  );
}

function sendJson(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
    "Content-Type": "application/json",
  });
  response.end(data);
}

function readIdentifier(value, label) {
  if (!/^[A-Za-z0-9._-]{1,128}$/u.test(value)) {
    throw new Error(`invalid tuttid fixture ${label}`);
  }
  return value;
}

function readToken(value) {
  if (!/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid tuttid fixture token");
  }
  return value;
}

function readPort(value) {
  if (!/^\d{1,5}$/u.test(value)) throw new Error("invalid tuttid fixture port");
  const parsed = Number(value);
  if (parsed < 1 || parsed > 65_535) {
    throw new Error("invalid tuttid fixture port");
  }
  return parsed;
}
