export interface EnterpriseRemoteRendererChecksInput {
  assignmentId: string;
  cookieName: string;
  terminalSessionId: string;
  watermarkText: string;
}

export function createEnterpriseRemoteRendererChecksScript(
  input: EnterpriseRemoteRendererChecksInput
): string {
  const assignmentId = JSON.stringify(input.assignmentId);
  const cookieName = JSON.stringify(input.cookieName);
  const terminalSessionId = JSON.stringify(input.terminalSessionId);
  const watermarkText = JSON.stringify(input.watermarkText);

  return `
    (async () => {
      const assignmentId = ${assignmentId};
      const terminalSessionId = ${terminalSessionId};
      const backendConfig = await window.tutti.runtime.getBackendConfig();
      const allowedUrl = new URL(
        "v1/workspaces/" + assignmentId,
        backendConfig.apiBaseUrl
      );
      allowedUrl.searchParams.set("smoke_probe", "set-cookie");
      const cookieSet = await fetch(allowedUrl, {
        credentials: "include",
        method: "GET"
      }).then((response) => response.ok, () => false);
      allowedUrl.searchParams.set("smoke_probe", "allowed");
      const allowed = await fetch(allowedUrl, {
        credentials: "include",
        method: "GET"
      }).then(
        (response) =>
          response.ok &&
          response.headers.get("x-enterprise-smoke-fixture") === "1",
        () => false
      );
      const deniedRouteUrl = new URL("v1/admin", backendConfig.apiBaseUrl);
      deniedRouteUrl.searchParams.set("smoke_probe", "denied-route");
      const deniedRoute = await fetch(deniedRouteUrl, {
        credentials: "include",
        method: "GET"
      }).then(() => false, () => true);
      const deniedMethodUrl = new URL(allowedUrl);
      deniedMethodUrl.searchParams.set("smoke_probe", "denied-method");
      const deniedMethod = await fetch(deniedMethodUrl, {
        credentials: "include",
        method: "POST"
      }).then(() => false, () => true);
      const connectTicketedWebSocket = (ticketUrl) => new Promise((resolve) => {
        const socket = new WebSocket(ticketUrl);
        const timer = setTimeout(() => {
          socket.close();
          resolve(false);
        }, 5000);
        socket.addEventListener("message", (event) => {
          clearTimeout(timer);
          try {
            const frame = JSON.parse(String(event.data));
            resolve(
              frame.kind === "ready" &&
                frame.protocolVersion === 1 &&
                typeof frame.catalogRevision === "string" &&
                frame.catalogRevision.startsWith("sha256:")
            );
          } catch {
            resolve(false);
          } finally {
            socket.close();
          }
        }, { once: true });
        socket.addEventListener("error", () => {
          clearTimeout(timer);
          resolve(false);
        }, { once: true });
      });
      const webSocketReplayDenied = (ticketUrl) => new Promise((resolve) => {
        const socket = new WebSocket(ticketUrl);
        const timer = setTimeout(() => {
          socket.close();
          resolve(false);
        }, 3000);
        socket.addEventListener("open", () => {
          clearTimeout(timer);
          socket.close();
          resolve(false);
        }, { once: true });
        const denied = () => {
          clearTimeout(timer);
          resolve(true);
        };
        socket.addEventListener("error", denied, { once: true });
        socket.addEventListener("close", denied, { once: true });
      });
      const connectTerminalWebSocket = (ticketUrl) =>
        new Promise((resolve) => {
          const socket = new WebSocket(ticketUrl);
          const timer = setTimeout(() => {
            socket.close();
            resolve(false);
          }, 5000);
          socket.addEventListener("open", () => {
            socket.send(JSON.stringify({
              data: "printf terminal-smoke\\n",
              encoding: "utf8",
              type: "input"
            }));
            socket.send(JSON.stringify({
              cols: 100,
              rows: 30,
              type: "resize"
            }));
          }, { once: true });
          socket.addEventListener("message", (event) => {
            clearTimeout(timer);
            try {
              const frame = JSON.parse(String(event.data));
              resolve(
                frame.type === "output" &&
                  frame.sessionId === terminalSessionId &&
                  frame.seq === 7 &&
                  frame.data === "terminal-smoke-ready\\n"
              );
            } catch {
              resolve(false);
            } finally {
              socket.close();
            }
          }, { once: true });
          socket.addEventListener("error", () => {
            clearTimeout(timer);
            resolve(false);
          }, { once: true });
        });

      const webSocketUrl =
        await window.tutti.runtime.getBusinessEventStreamUrl();
      const ticketedWebSocket = await connectTicketedWebSocket(webSocketUrl);
      const replayDenied = await webSocketReplayDenied(webSocketUrl);
      const reconnectWebSocketUrl =
        await window.tutti.runtime.getBusinessEventStreamUrl();
      const freshTicketReconnect =
        reconnectWebSocketUrl !== webSocketUrl &&
        await connectTicketedWebSocket(reconnectWebSocketUrl);
      const terminalWebSocketUrl =
        await window.tutti.runtime.getTerminalStreamUrl({
          afterSeq: 6,
          sessionId: terminalSessionId,
          workspaceId: assignmentId
        });
      const terminalTicketedWebSocket =
        await connectTerminalWebSocket(terminalWebSocketUrl);
      const terminalReplayDenied =
        await webSocketReplayDenied(terminalWebSocketUrl);

      const localFileDenied = await window.tutti.host.files
        .readLocalFileText("/etc/passwd")
        .then(() => false, () => true);
      const mergeRequestExtraFieldDenied = await window.tutti.runtime
        .ensureRemoteMergeRequest({
          assignmentId,
          sourceBranch: "attacker-controlled"
        })
        .then(() => false, () => true);
      const mergeRequest = await window.tutti.runtime.ensureRemoteMergeRequest({
        assignmentId
      });
      const mergeRequestStatus =
        await window.tutti.runtime.getRemoteMergeRequestStatus({
          assignmentId
        });
      const previewOpenResult = await window.tutti.runtime.openRemotePreview({
        assignmentId,
        path: "dashboard/",
        port: 3000
      });
      const serializedConfig = JSON.stringify(backendConfig);
      return {
        allowedGatewayRequest: cookieSet && allowed,
        backendAssignment: backendConfig.assignmentId === assignmentId,
        backendConfigIsCredentialFree:
          !/(accessToken|refreshCredential|daemonEndpoint|physicalRoot|homeDirectory)/u.test(
            serializedConfig
          ),
        browserBridgeAbsent: window.tutti.browser === undefined,
        contextMenuDenied: !document.documentElement.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            button: 2,
            cancelable: true
          })
        ),
        fileInputKeyboardDenied: (() => {
          const fileInput = document.createElement("input");
          fileInput.type = "file";
          document.body.append(fileInput);
          fileInput.focus();
          const denied = !fileInput.dispatchEvent(
            new KeyboardEvent("keydown", {
              bubbles: true,
              cancelable: true,
              key: "Enter"
            })
          );
          fileInput.remove();
          return denied;
        })(),
        gatewayRouteMethodDenial: deniedRoute && deniedMethod,
        localFileDenied,
        localHomeHidden: window.tutti.platform.homeDirectory === "",
        mainWorldNodeHidden:
          typeof globalThis.process === "undefined" &&
          typeof globalThis.require === "undefined",
        mergeRequestExtraFieldDenied,
        mergeRequestMutation:
          mergeRequest.assignmentId === assignmentId &&
          mergeRequest.sourceBranch ===
            "sandbox/enterprise-smoke/assignment-smoke-1" &&
          mergeRequest.targetBranch === "main" &&
          mergeRequest.status === "open" &&
          mergeRequestStatus.status === "open",
        previewTicketUrlMainOnly: previewOpenResult === undefined,
        remoteCapabilities:
          window.tutti.remoteCapabilities.join(",") ===
          "files,merge-request,preview,terminal",
        rendererCookieHidden:
          !document.cookie.includes(${cookieName}),
        runtimeMode: window.tutti.runtimeMode === "remote",
        terminalTicketedWebSocket:
          terminalTicketedWebSocket && terminalReplayDenied,
        ticketedWebSocket:
          ticketedWebSocket && replayDenied && freshTicketReconnect,
        watermark:
          document.getElementById("tutti-remote-watermark")?.textContent ===
          ${watermarkText},
        workspaceAppBridgeAbsent:
          window.tutti.workspaceAppExternal === undefined
      };
    })()
  `;
}
