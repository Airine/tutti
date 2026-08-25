import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { app, BrowserWindow } from "electron";

const preloadPath = resolve("out/preload/remote.cjs");
const previewPreloadPath = resolve("out/preload/remote-preview.cjs");
if (!existsSync(preloadPath) || !existsSync(previewPreloadPath)) {
  throw new Error(
    "Remote preload smoke test requires a completed desktop production build.",
  );
}

const timeoutMs = 15_000;
process.stdout.write(
  `Remote preload smoke test starting (ready=${String(app.isReady())}).\n`,
);
app.once("will-finish-launching", () => {
  process.stdout.write("Electron will finish launching.\n");
});
app.once("ready", () => {
  process.stdout.write("Electron ready.\n");
});
const timeout = setTimeout(() => {
  process.stderr.write("Remote preload smoke test timed out.\n");
  app.exit(1);
}, timeoutMs);

async function runSmokeTest() {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      additionalArguments: [
        "--tutti-runtime-mode=remote",
        "--tutti-remote-capabilities=agent,files,preview,terminal",
        "--tutti-remote-watermark=smoke%20assignment",
      ],
      contextIsolation: true,
      nodeIntegration: false,
      preload: preloadPath,
      sandbox: true,
      webviewTag: false,
    },
  });
  window.webContents.on("preload-error", (_event, path, error) => {
    process.stderr.write(`Preload error (${path}): ${error.stack}\n`);
  });
  await window.loadURL(
    "data:text/html;charset=utf-8," +
      encodeURIComponent(
        "<!doctype html><html><body>remote smoke</body></html>",
      ),
  );
  const result = await window.webContents.executeJavaScript(`
    (async () => {
      const localFileDenied = await window.tutti.host.files
        .readLocalFileText("/etc/passwd")
        .then(() => false, () => true);
      const clipboardDenied = await navigator.clipboard
        .writeText("blocked")
        .then(() => false, (error) => error?.name === "NotAllowedError");
      const pickerDenied = await globalThis
        .showOpenFilePicker()
        .then(() => false, (error) => error?.name === "NotAllowedError");
      const fileInputClickDenied = (() => {
        const input = document.createElement("input");
        input.type = "file";
        try {
          input.click();
          return false;
        } catch (error) {
          return error?.name === "NotAllowedError";
        }
      })();
      const fileInputKeyboardDenied = (() => {
        const input = document.createElement("input");
        input.type = "file";
        document.body.append(input);
        input.focus();
        const denied = !input.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            key: "Enter"
          })
        );
        input.remove();
        return denied;
      })();
      const labelForFileInputClickDenied = (() => {
        const input = document.createElement("input");
        input.id = "remote-smoke-file-input";
        input.type = "file";
        const label = document.createElement("label");
        label.htmlFor = input.id;
        document.body.append(input, label);
        try {
          label.click();
          return false;
        } catch (error) {
          return error?.name === "NotAllowedError";
        } finally {
          label.remove();
          input.remove();
        }
      })();
      const nestedLabelFileInputClickDenied = (() => {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "file";
        label.append(input);
        document.body.append(label);
        try {
          label.click();
          return false;
        } catch (error) {
          return error?.name === "NotAllowedError";
        } finally {
          label.remove();
        }
      })();
      const deniedNetworkConstructor = (name) => {
        try {
          Reflect.construct(globalThis[name], []);
          return false;
        } catch (error) {
          return error?.name === "NotAllowedError";
        }
      };
      const closedShadowDenied = (() => {
        try {
          document.createElement("div").attachShadow({ mode: "closed" });
          return false;
        } catch (error) {
          return error?.name === "NotAllowedError";
        }
      })();
      await window.tutti.dockPreviewCache.write({
        dataUrl: "data:image/png;base64,blocked",
        key: { nodeId: "remote", workspaceId: "assignment" }
      });
      const dockPreview = await window.tutti.dockPreviewCache.read({
        key: { nodeId: "remote", workspaceId: "assignment" }
      });
      const updateConfigurationDenied = await window.tutti.update
        .configure({ channel: "stable", policy: "off" })
        .then(() => false, () => true);
      return {
        browserBridgeAbsent: window.tutti.browser === undefined,
        clipboardDenied,
        closedShadowDenied,
        contextMenuDenied: !document.documentElement.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            button: 2,
            cancelable: true
          })
        ),
        dockPreviewDisabled: dockPreview === null,
        fileInputClickDenied,
        fileInputKeyboardDenied,
        labelForFileInputClickDenied,
        localFileDenied,
        localHomeHidden: window.tutti.platform.homeDirectory === "",
        mainWorldNodeHidden:
          typeof globalThis.process === "undefined" &&
          typeof globalThis.require === "undefined",
        mergeRequestMutationBridgeExposed:
          typeof window.tutti.runtime.ensureRemoteMergeRequest === "function",
        pickerDenied,
        nestedLabelFileInputClickDenied,
        previewLauncherExposed:
          typeof window.tutti.runtime.openRemotePreview === "function",
        remoteCapabilities:
          window.tutti.remoteCapabilities.join(",") ===
          "agent,files,preview,terminal",
        runtimeMode: window.tutti.runtimeMode === "remote",
        rtcPeerConnectionDenied: deniedNetworkConstructor(
          "RTCPeerConnection"
        ),
        updateConfigurationDenied,
        webkitRtcPeerConnectionDenied: deniedNetworkConstructor(
          "webkitRTCPeerConnection"
        ),
        webTransportDenied: deniedNetworkConstructor("WebTransport"),
        watermark:
          document.getElementById("tutti-remote-watermark")?.textContent ===
          "smoke assignment",
        workspaceAppBridgeAbsent:
          window.tutti.workspaceAppExternal === undefined
      };
    })()
  `);

  const previewWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      additionalArguments: ["--tutti-remote-watermark=preview%20assignment"],
      contextIsolation: true,
      nodeIntegration: false,
      preload: previewPreloadPath,
      sandbox: true,
      webviewTag: false,
    },
  });
  await previewWindow.loadURL(
    "data:text/html;charset=utf-8," +
      encodeURIComponent(
        "<!doctype html><html><body>remote preview smoke</body></html>",
      ),
  );
  Object.assign(
    result,
    await previewWindow.webContents.executeJavaScript(`
      (async () => ({
        previewBridgeAbsent: window.tutti === undefined,
        previewClipboardDenied: await navigator.clipboard
          .writeText("blocked")
          .then(() => false, (error) => error?.name === "NotAllowedError"),
        previewContextMenuDenied: !document.documentElement.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            button: 2,
            cancelable: true
          })
        ),
        previewFileInputDenied: (() => {
          const input = document.createElement("input");
          input.type = "file";
          try {
            input.click();
            return false;
          } catch (error) {
            return error?.name === "NotAllowedError";
          }
        })(),
        previewFileInputKeyboardDenied: (() => {
          const input = document.createElement("input");
          input.type = "file";
          document.body.append(input);
          input.focus();
          const denied = !input.dispatchEvent(
            new KeyboardEvent("keydown", {
              bubbles: true,
              cancelable: true,
              key: " "
            })
          );
          input.remove();
          return denied;
        })(),
        previewMainWorldNodeHidden:
          typeof globalThis.process === "undefined" &&
          typeof globalThis.require === "undefined",
        previewPrintDisabled: (() => {
          let printed = false;
          globalThis.addEventListener("beforeprint", () => { printed = true; });
          globalThis.print();
          return printed === false;
        })(),
        previewWatermark:
          document.getElementById("tutti-remote-watermark")?.textContent ===
          "preview assignment"
      }))()
    `),
  );

  const restrictedWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      additionalArguments: [
        "--tutti-runtime-mode=remote",
        "--tutti-remote-capabilities=",
        "--tutti-remote-watermark=restricted%20assignment",
      ],
      contextIsolation: true,
      nodeIntegration: false,
      preload: preloadPath,
      sandbox: true,
      webviewTag: false,
    },
  });
  await restrictedWindow.loadURL(
    "data:text/html;charset=utf-8," +
      encodeURIComponent(
        "<!doctype html><html><body>restricted remote smoke</body></html>",
      ),
  );
  const restrictedResult = await restrictedWindow.webContents
    .executeJavaScript(`
      (async () => ({
        restrictedAgentDenied: await window.tutti.host.window
          .openAgentWindow({ workspaceId: "assignment" })
          .then(() => false, () => true),
        restrictedCapabilities: window.tutti.remoteCapabilities.length === 0,
        restrictedPreviewDenied: await window.tutti.runtime
          .openRemotePreview({
            assignmentId: "assignment",
            path: "",
            port: 3000
          })
          .then(() => false, () => true),
        restrictedMergeRequestDenied: await window.tutti.runtime
          .getRemoteMergeRequestStatus({
            assignmentId: "assignment"
          })
          .then(() => false, () => true),
        restrictedMergeRequestMutationDenied: await window.tutti.runtime
          .ensureRemoteMergeRequest({
            assignmentId: "assignment"
          })
          .then(() => false, () => true),
        restrictedTerminalDenied: await window.tutti.runtime
          .getTerminalStreamUrl({
            sessionId: "terminal-1",
            workspaceId: "assignment"
          })
          .then(() => false, () => true)
      }))()
    `);
  Object.assign(result, restrictedResult);
  result.dynamicChildFrameFailsClosed =
    await verifyDynamicChildFrameFailsClosed();

  const failedChecks = Object.entries(result)
    .filter(([, passed]) => passed !== true)
    .map(([name]) => name);
  if (failedChecks.length > 0) {
    throw new Error(
      `Remote preload smoke checks failed: ${failedChecks.join(", ")}`,
    );
  }
  if (
    window.webContents.getLastWebPreferences().sandbox !== true ||
    previewWindow.webContents.getLastWebPreferences().sandbox !== true ||
    restrictedWindow.webContents.getLastWebPreferences().sandbox !== true
  ) {
    throw new Error("Remote preload smoke window is not sandboxed.");
  }
  process.stdout.write(
    `${JSON.stringify({ ...result, sandbox: true }, null, 2)}\n`,
  );
  clearTimeout(timeout);
  // BrowserWindow.destroy() and app.quit() can both wait on platform lifecycle
  // hooks. This is an isolated smoke subprocess, so exit after stdout gets a
  // chance to flush and let process teardown close both hidden windows.
  setImmediate(() => process.exit(0));
}

async function verifyDynamicChildFrameFailsClosed() {
  const frameWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      additionalArguments: [
        "--tutti-runtime-mode=remote",
        "--tutti-remote-capabilities=",
        "--tutti-remote-watermark=frame%20guard",
      ],
      contextIsolation: true,
      nodeIntegration: false,
      preload: preloadPath,
      sandbox: true,
      webviewTag: false,
    },
  });
  let boundaryViolation = false;
  const destroyForViolation = () => {
    boundaryViolation = true;
    if (!frameWindow.isDestroyed()) {
      frameWindow.destroy();
    }
  };
  frameWindow.webContents.on("frame-created", (_event, details) => {
    if (details.frame === null || details.frame.parent !== null) {
      destroyForViolation();
    }
  });
  frameWindow.webContents.on("will-frame-navigate", (details) => {
    if (!details.isMainFrame) {
      details.preventDefault();
      destroyForViolation();
    }
  });
  await frameWindow.loadURL(
    "data:text/html;charset=utf-8," +
      encodeURIComponent(
        "<!doctype html><html><body>frame guard smoke</body></html>",
      ),
  );
  const closed = new Promise((resolveClosed) => {
    frameWindow.once("closed", () => resolveClosed(true));
  });
  void frameWindow.webContents
    .executeJavaScript(
      `
      const child = document.createElement("iframe");
      child.srcdoc = "<button id=unprotected>child</button>";
      document.body.append(child);
    `,
    )
    .catch(() => undefined);
  const destroyed = await Promise.race([
    closed,
    new Promise((resolveTimeout) =>
      setTimeout(() => resolveTimeout(false), 2_000),
    ),
  ]);
  if (!frameWindow.isDestroyed()) {
    frameWindow.destroy();
  }
  return boundaryViolation && destroyed;
}

function failSmokeTest(error) {
  clearTimeout(timeout);
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  app.exit(1);
}

void app.whenReady().then(runSmokeTest).catch(failSmokeTest);
