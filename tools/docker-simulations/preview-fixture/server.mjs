#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? "4173");

const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (request.method === "GET" && url.pathname === "/health") {
    send(response, 200, "application/json", '{"status":"ok"}');
    return;
  }
  if (request.method === "GET" && url.pathname === "/") {
    send(
      response,
      200,
      "text/html; charset=utf-8",
      `<!doctype html><html><head><meta charset="utf-8"><title>Tutti Sandbox Preview</title><script type="module" src="/assets/app.js"></script></head><body><main id="app">Loading preview…</main></body></html>`,
    );
    return;
  }
  if (request.method === "GET" && url.pathname === "/assets/app.js") {
    send(
      response,
      200,
      "text/javascript; charset=utf-8",
      'document.querySelector("#app").textContent = "Remote localhost preview is connected";',
    );
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/state") {
    send(
      response,
      200,
      "application/json",
      '{"assignment":"assignment-local-demo","source":"preview-fixture"}',
    );
    return;
  }
  send(response, 404, "text/plain; charset=utf-8", "not found");
});

server.listen(port, "0.0.0.0", () => {
  console.log(`[sim-preview] listening on ${port}`);
});

server.on("upgrade", (request, socket) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const key = request.headers["sec-websocket-key"];
  if (
    url.pathname !== "/ws" ||
    request.method !== "GET" ||
    request.headers.upgrade?.toLowerCase() !== "websocket" ||
    typeof key !== "string"
  ) {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  socket.write(encodeFrame(JSON.stringify({ source: "preview-fixture", type: "preview.ready" })));
  socket.on("data", (chunk) => {
    if (chunk.length >= 2 && (chunk[0] & 0x0f) === 0x8) socket.end();
  });
  socket.on("error", () => socket.destroy());
});

function send(response, status, contentType, body) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
    "Content-Type": contentType,
  });
  response.end(body);
}

function encodeFrame(value) {
  const payload = Buffer.from(value, "utf8");
  if (payload.length > 125) throw new Error("preview fixture frame too large");
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}
