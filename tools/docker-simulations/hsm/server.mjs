#!/usr/bin/env node
import { createServer } from "node:http";
import { URL } from "node:url";
import { readFile } from "node:fs/promises";

const PORT = Number(process.env.PORT ?? "8084");

function sendText(res, status, text, contentType = "text/plain") {
  res.writeHead(status, { "Content-Type": contentType });
  res.end(text);
}

function sendJson(res, status, body) {
  sendText(res, status, JSON.stringify(body), "application/json");
}

async function readArtifact(name) {
  return readFile(`/app/${name}`, "utf8");
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { status: "ok", scope: "tutti-sim-hsm" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/ca.crt") {
      const data = await readFile("/app/ca.crt");
      sendText(res, 200, data, "application/x-x509-ca-cert");
      return;
    }

    if (req.method === "GET" && url.pathname === "/signing.crt") {
      const data = await readFile("/app/signing.crt");
      sendText(res, 200, data, "application/x-x509-cert");
      return;
    }

    if (req.method === "GET" && url.pathname === "/signing.pfx") {
      const data = await readFile("/app/signing.pfx");
      res.writeHead(200, { "Content-Type": "application/x-pkcs12" });
      res.end(data);
      return;
    }

    if (req.method === "GET" && url.pathname === "/thumbprint") {
      const data = await readArtifact("thumbprint.txt");
      sendText(res, 200, data.trim());
      return;
    }

    if (req.method === "GET" && url.pathname === "/subject") {
      const data = await readArtifact("subject.txt");
      sendText(res, 200, data.trim());
      return;
    }

    if (req.method === "GET" && url.pathname === "/signing-metadata") {
      sendJson(res, 200, {
        certificateDownloadUrl: `http://localhost:${PORT}/signing.pfx`,
        certificatePassword: "sim-password",
        signerSha1: (await readArtifact("thumbprint.txt")).trim(),
        signerSubject: (await readArtifact("subject.txt")).trim()
      });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  } catch {
    sendJson(res, 500, { error: "internal_error" });
  }
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`[sim-hsm] listening on ${PORT}`);
});
