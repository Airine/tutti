import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  app,
  BrowserWindow,
  crashReporter,
  Menu,
  type MenuItem
} from "electron";
import {
  createEnterpriseRemoteClientSmokeCompletionGate,
  scheduleEnterpriseRemoteClientSmokeSuccessExit
} from "../../../tools/scripts/enterprise-remote-client-smoke-exit.mjs";
import { bootstrapDesktopApp } from "../src/main/bootstrap.ts";
import {
  enterpriseCrashReporterDisabledMessage,
  installEnterpriseCrashDataPolicy
} from "../src/main/enterprise/crashDataPolicy.ts";
import { bootstrapEnterpriseDesktopApp } from "../src/main/enterprise/entrypoint.ts";
import {
  createEnterpriseRemoteClientSmokeFixture,
  enterpriseRemoteClientSmokeAssignmentId,
  enterpriseRemoteClientSmokeScope,
  type EnterpriseRemoteClientSmokeFixture
} from "./fixtures/enterpriseRemoteClientFixture.ts";
import {
  enterpriseRemoteClientSmokeEvidenceSchemaVersion,
  enterpriseRemoteClientSmokeLimitationIds as limitationIds,
  enterpriseRemoteClientSmokeLimitations as limitations
} from "./fixtures/enterpriseRemoteClientSmokeEvidence.ts";
import { createEnterpriseRemoteRendererChecksScript } from "./fixtures/enterpriseRemoteRendererChecks.ts";

const timeoutMs = resolveSmokeTimeout(
  process.env.TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_MAIN_TIMEOUT_MS,
  45_000
);
const smokeRoot = requireAbsoluteEnvironmentPath(
  "TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_ROOT"
);
const evidencePath = requireAbsoluteEnvironmentPath(
  "TUTTI_ENTERPRISE_REMOTE_CLIENT_SMOKE_EVIDENCE"
);
const appDataPath = join(smokeRoot, "electron-app-data");
const initialUserDataPath = join(smokeRoot, "electron-user-data");
const crashTempPath = join(smokeRoot, "crash-temp");
let fixture: EnterpriseRemoteClientSmokeFixture | null = null;
let sentinelWindow: BrowserWindow | null = null;
const completion = createEnterpriseRemoteClientSmokeCompletionGate();

mkdirSync(appDataPath, { recursive: true });
mkdirSync(crashTempPath, { recursive: true });
mkdirSync(initialUserDataPath, { recursive: true });
app.setName("Tutti Enterprise Remote Client Smoke");
app.setPath("appData", appDataPath);
app.setPath("temp", crashTempPath);
app.setPath("userData", initialUserDataPath);
const crashDataPolicy = installEnterpriseCrashDataPolicy({
  app,
  crashReporter,
  registerProcessExitListener: (listener) => process.once("exit", listener)
});
assert.equal(app.isPackaged, false);
app.commandLine.removeSwitch("allow-file-access-from-files");
assert.equal(app.commandLine.hasSwitch("allow-file-access-from-files"), false);

const timeout = setTimeout(() => {
  if (completion.startTimeout()) {
    void cleanupTimedOutSmoke();
  }
}, timeoutMs);

void runSmoke();

async function runSmoke(): Promise<void> {
  try {
    process.stdout.write("[enterprise-smoke] fixture:create\n");
    fixture = await createEnterpriseRemoteClientSmokeFixture();
    process.stdout.write("[enterprise-smoke] bootstrap:start\n");
    await bootstrapEnterpriseDesktopApp(
      fixture.composition,
      bootstrapDesktopApp
    );
    process.stdout.write("[enterprise-smoke] bootstrap:complete\n");

    const runtime = fixture.getRuntime();
    assert.ok(runtime, "Remote runtime was not created.");
    assert.equal(runtime.mode, "remote");
    const remoteWindow = await findRemoteWorkspaceWindow();
    process.stdout.write("[enterprise-smoke] renderer:inspect\n");
    const preferences = remoteWindow.webContents.getLastWebPreferences();
    assert.equal(preferences.sandbox, true);
    assert.equal(preferences.nodeIntegration, false);
    assert.equal(preferences.webviewTag, false);
    let devToolsOpened = false;
    const recordDevToolsOpened = (): void => {
      devToolsOpened = true;
    };
    remoteWindow.webContents.once("devtools-opened", recordDevToolsOpened);
    remoteWindow.webContents.openDevTools({ activate: false, mode: "detach" });
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    remoteWindow.webContents.removeListener(
      "devtools-opened",
      recordDevToolsOpened
    );
    assert.equal(devToolsOpened, false);
    assert.equal(remoteWindow.webContents.isDevToolsOpened(), false);
    assert.equal(remoteWindow.webContents.session, fixture.getRemoteSession());
    assert.equal(fixture.partition.startsWith("persist:"), false);
    assert.match(
      remoteWindow.webContents.getURL(),
      /\/out-enterprise\/renderer\/index\.html/u
    );

    const rendererChecks = await remoteWindow.webContents.executeJavaScript(
      createEnterpriseRemoteRendererChecksScript({
        assignmentId: enterpriseRemoteClientSmokeAssignmentId,
        cookieName: fixture.cookieName,
        terminalSessionId: fixture.terminalSessionId,
        watermarkText: fixture.remoteConfig.watermarkText
      })
    );
    assertAllChecks(rendererChecks, "renderer");
    assert.equal(fixture.mergeRequestEnsureVerified(), true);
    await waitFor(
      () => fixture!.automaticEventStreamReconnectVerified(),
      "Automatic event-stream fresh-ticket reconnect"
    );
    assertEventBefore(
      fixture.events,
      "gateway:event-stream:disconnect",
      "gateway:event-stream:reconnected"
    );
    process.stdout.write("[enterprise-smoke] renderer:verified\n");

    const previewWindow = await findRemotePreviewWindow(fixture);
    process.stdout.write("[enterprise-smoke] preview:inspect\n");
    const previewPreferences =
      previewWindow.webContents.getLastWebPreferences();
    assert.equal(previewPreferences.sandbox, true);
    assert.equal(previewPreferences.nodeIntegration, false);
    assert.equal(previewPreferences.webviewTag, false);
    assert.notEqual(previewPreferences.devTools, true);
    assert.equal(
      previewWindow.webContents.session,
      fixture.getPreviewSession()
    );
    assert.notEqual(
      previewWindow.webContents.session,
      fixture.getRemoteSession()
    );
    assert.equal(
      String(previewPreferences.partition).startsWith("persist:"),
      false
    );
    assert.match(
      previewWindow.webContents.getURL(),
      /\/snapshots\/assignment-smoke-1\/3000\/dashboard\//u
    );
    const previewChecks = await previewWindow.webContents.executeJavaScript(`
      (async () => ({
        bridgeAbsent: window.tutti === undefined,
        clipboardDenied: await navigator.clipboard
          .writeText("blocked")
          .then(() => false, (error) => error?.name === "NotAllowedError"),
        contextMenuDenied: !document.documentElement.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            button: 2,
            cancelable: true
          })
        ),
        displayCaptureDenied: await (async () => {
          const getDisplayMedia =
            navigator.mediaDevices?.getDisplayMedia?.bind(
              navigator.mediaDevices
            );
          if (!getDisplayMedia) {
            return true;
          }
          return Promise.race([
            getDisplayMedia({ video: true }).then(
              (stream) => {
                for (const track of stream.getTracks()) {
                  track.stop();
                }
                return false;
              },
              () => true
            ),
            new Promise((resolve) => setTimeout(() => resolve(false), 2000))
          ]);
        })(),
        fileInputDenied: (() => {
          const input = document.createElement("input");
          input.type = "file";
          try {
            input.click();
            return false;
          } catch (error) {
            return error?.name === "NotAllowedError";
          }
        })(),
        fileInputKeyboardDenied: (() => {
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
        fixtureLoaded:
          document.getElementById("preview-ready")?.textContent ===
          "interactive preview fixture",
        mainWorldNodeHidden:
          typeof globalThis.process === "undefined" &&
          typeof globalThis.require === "undefined",
        watermark:
          document.getElementById("tutti-remote-watermark")?.textContent ===
          "${fixture.remoteConfig.watermarkText}"
      }))()
    `);
    assertAllChecks(previewChecks, "preview");
    assert.equal(fixture.events.includes("preview:resolve"), true);
    assert.equal(fixture.events.includes("preview:request"), true);
    process.stdout.write("[enterprise-smoke] preview:verified\n");

    const markedRequests = new Map(
      fixture.gatewayRequests
        .filter((request) => request.marker)
        .map((request) => [request.marker, request])
    );
    const allowedRequest = markedRequests.get("allowed");
    const setCookieRequest = markedRequests.get("set-cookie");
    assert.ok(setCookieRequest, "Set-Cookie request did not reach fixture.");
    assert.equal(setCookieRequest.cookie, null);
    assert.ok(
      allowedRequest,
      "Allowed assignment request did not reach fixture."
    );
    assert.equal(allowedRequest.authorization, null);
    assert.equal(
      allowedRequest.cookie,
      `${fixture.cookieName}=${fixture.cookieValue}`
    );
    assert.equal(fixture.tlsPinVerified(), true);
    assert.equal(fixture.terminalStreamVerified(), true);
    assert.equal(fixture.websocketVerified(), true);
    assert.deepEqual(
      fixture.gatewayRequests
        .filter((request) => request.marker === "unexpected")
        .map(({ method, url }) => ({ method, url })),
      []
    );
    const assignmentCookies = await fixture.getRemoteSession().cookies.get({
      name: fixture.cookieName
    });
    assert.equal(assignmentCookies.length, 1);
    const [assignmentCookie] = assignmentCookies;
    assert.equal(assignmentCookie?.httpOnly, true);
    assert.equal(assignmentCookie?.secure, true);
    assert.equal(assignmentCookie?.session, true);
    assert.equal(assignmentCookie?.sameSite, "no_restriction");
    assert.equal(assignmentCookie?.value, fixture.cookieValue);
    assert.equal(fixture.callbackPrevented(), true);
    assert.equal(fixture.oidcExchangeVerified(), true);
    const applicationMenu = Menu.getApplicationMenu();
    assert.ok(
      applicationMenu,
      "Enterprise application menu was not installed."
    );
    const nativeClipboardRoles = collectMenuRoles(applicationMenu.items).filter(
      (role) =>
        ["copy", "cut", "paste", "pasteAndMatchStyle", "services"].includes(
          role
        )
    );
    assert.deepEqual(nativeClipboardRoles, []);
    assertEventBefore(fixture.events, "oidc:browser", "oidc:callback");
    assertEventBefore(fixture.events, "oidc:callback", "oidc:exchange");
    for (const prerequisite of [
      "bootstrap:verify",
      "updater:configure",
      "updater:check"
    ]) {
      assertEventBefore(
        fixture.events,
        prerequisite,
        "renderer-session:establish"
      );
    }
    assertEventBefore(
      fixture.events,
      "renderer-session:establish",
      "client:startup-workspace"
    );

    const credentialFilesBeforeLogout = await listRegularFiles(
      join(app.getPath("userData"), "enterprise-credentials")
    );
    assert.ok(
      credentialFilesBeforeLogout.length > 0,
      "OIDC refresh credential was not persisted by the fixture adapter."
    );
    await assertFilesExcludeSecrets(credentialFilesBeforeLogout, [
      fixture.accessToken,
      fixture.refreshCredential,
      fixture.cookieValue
    ]);
    const localRuntimeArtifacts = (await listRegularFiles(smokeRoot)).filter(
      (path) =>
        /(?:^|\/)(?:tuttid\.listener\.json|tuttid\.pid)$/u.test(
          path.replaceAll("\\", "/")
        )
    );
    assert.deepEqual(localRuntimeArtifacts, []);

    sentinelWindow = new BrowserWindow({
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    const consumedBusinessEventStreamUrl =
      await runtime.getBusinessEventStreamUrl();
    assert.equal(
      runtime.consumeWebSocketTicketUrl(consumedBusinessEventStreamUrl),
      true
    );
    assert.equal(
      runtime.consumeWebSocketTicketUrl(consumedBusinessEventStreamUrl),
      false
    );
    const unusedBusinessEventStreamUrl =
      await runtime.getBusinessEventStreamUrl();
    assert.notEqual(
      unusedBusinessEventStreamUrl,
      consumedBusinessEventStreamUrl
    );
    const unauthorizedUrl = new URL(
      `v1/workspaces/${enterpriseRemoteClientSmokeAssignmentId}`,
      fixture.remoteConfig.apiBaseUrl
    );
    unauthorizedUrl.searchParams.set(
      "smoke_probe",
      "authorization-invalidated"
    );
    process.stdout.write("[enterprise-smoke] authorization-401:start\n");
    assert.equal(
      await remoteWindow.webContents.executeJavaScript(`
        void fetch(${JSON.stringify(unauthorizedUrl.toString())}, {
          credentials: "include",
          method: "GET"
        }).catch(() => undefined);
        true;
      `),
      true
    );
    await waitFor(
      () =>
        fixture!.gatewayRequests.some(
          (request) => request.marker === "authorization-invalidated"
        ),
      "Authoritative API 401 request"
    );
    await waitFor(
      () => runtime.authorization.snapshot().active === false,
      "Remote authorization invalidation"
    );
    assert.deepEqual(runtime.authorization.snapshot(), {
      active: false,
      epoch: 1,
      reason: "authorization_invalidated"
    });
    assert.equal(
      runtime.consumeWebSocketTicketUrl(unusedBusinessEventStreamUrl),
      false
    );
    const unauthorizedRequest = fixture.gatewayRequests.find(
      (request) => request.marker === "authorization-invalidated"
    );
    assert.ok(
      unauthorizedRequest,
      "Authoritative API 401 request did not reach fixture."
    );
    assert.equal(unauthorizedRequest.authorization, null);
    assert.equal(
      unauthorizedRequest.cookie,
      `${fixture.cookieName}=${fixture.cookieValue}`
    );
    assert.equal(
      fixture.events.includes("gateway:authorization-invalidated"),
      true
    );
    await waitFor(() => remoteWindow.isDestroyed(), "Remote window cleanup");
    await waitFor(
      () => previewWindow.isDestroyed(),
      "Remote preview window cleanup"
    );
    await waitFor(
      () => fixture!.authorizationInvalidationWebSocketsClosed(),
      "Remote WebSocket cleanup"
    );
    assert.equal(
      fixture.events.includes("gateway:authorization-websockets-closed"),
      true
    );
    await waitFor(async () => {
      const cookies = await fixture!.getRemoteSession().cookies.get({
        name: fixture!.cookieName
      });
      return cookies.length === 0;
    }, "Remote partition cookie cleanup");
    await waitFor(async () => {
      const cookies = await fixture!.getPreviewSession().cookies.get({
        name: fixture!.cookieName
      });
      return cookies.length === 0;
    }, "Remote preview partition cookie cleanup");
    await assert.rejects(runtime.getBackendConfig());
    await assert.rejects(runtime.getBusinessEventStreamUrl());
    process.stdout.write("[enterprise-smoke] authorization-401:verified\n");

    process.stdout.write("[enterprise-smoke] logout:start\n");
    await fixture.authentication.logout();
    assert.deepEqual(fixture.revokedRefreshCredentials, [
      fixture.refreshCredential
    ]);
    assert.equal(
      (
        await listRegularFiles(
          join(app.getPath("userData"), "enterprise-credentials")
        )
      ).length,
      0
    );
    assert.equal(app.getPath("crashDumps"), crashDataPolicy.crashDumpsPath);
    assert.throws(
      () => crashReporter.start({ uploadToServer: false }),
      new RegExp(enterpriseCrashReporterDisabledMessage, "u")
    );
    crashDataPolicy.dispose();
    await assert.rejects(access(crashDataPolicy.crashDumpsPath));
    process.stdout.write("[enterprise-smoke] logout:verified\n");

    const checks = {
      allowedGatewayRequest: true,
      automaticFreshTicketWssReconnect: true,
      authoritativeApiUnauthorizedClosedWebSockets: true,
      backendConfigCredentialFree: true,
      bootstrapBeforeRuntimeStart: true,
      builtRendererLoaded: true,
      clipboardMenuDisabled: true,
      crashReporterDisabled: true,
      encryptedCredentialPersistence: true,
      freshTicketWssReconnect: true,
      gatewayRouteMethodDenial: true,
      hostPermissionDenial: true,
      interactivePreviewWindow: true,
      assignmentSessionCookie: true,
      localRuntimeAbsent: true,
      authoritativeApiUnauthorizedDestroyedRemoteWindows: true,
      logoutRevokedAndDeletedCredential: true,
      mergeRequestMutationBoundary: true,
      oidcPkceCallback: true,
      previewPartitionCookieCleared: true,
      previewTicketUrlMainOnly: true,
      realTlsCookieDelivery: true,
      remotePartitionCookieCleared: true,
      remoteRuntimeInvalidated: true,
      sandboxedRemotePreviewWindow: true,
      sandboxedRemoteWindow: true,
      ticketReceiptEnvelope: true,
      ticketedTerminalWssFrames: true,
      ticketedWssHandshake: true
    };
    const summary = {
      checks,
      limitationIds,
      limitations,
      schemaVersion: enterpriseRemoteClientSmokeEvidenceSchemaVersion,
      scope: enterpriseRemoteClientSmokeScope,
      status: "ok"
    };
    await fixture.cleanup();
    if (completion.hasTimedOut()) {
      return;
    }
    await writeEvidence(summary);
    if (!completion.complete()) {
      return;
    }
    clearTimeout(timeout);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    sentinelWindow.destroy();
    sentinelWindow = null;
    scheduleEnterpriseRemoteClientSmokeSuccessExit({
      exit: (code) => app.exit(code),
      hasTimedOut: () => completion.hasTimedOut(),
      schedule: setImmediate
    });
  } catch (error) {
    const message = sanitizeFailure(error);
    await writeEvidence({
      error: message,
      limitationIds,
      limitations,
      schemaVersion: enterpriseRemoteClientSmokeEvidenceSchemaVersion,
      scope: enterpriseRemoteClientSmokeScope,
      status: "failed"
    }).catch(() => undefined);
    await fixture?.cleanup().catch(() => undefined);
    if (sentinelWindow && !sentinelWindow.isDestroyed()) {
      sentinelWindow.destroy();
    }
    clearTimeout(timeout);
    process.stderr.write(`Enterprise Remote client smoke failed: ${message}\n`);
    setImmediate(() => app.exit(1));
  }
}

function collectMenuRoles(items: readonly MenuItem[]): string[] {
  return items.flatMap((item) => [
    ...(item.role ? [item.role] : []),
    ...(item.submenu ? collectMenuRoles(item.submenu.items) : [])
  ]);
}

async function findRemoteWorkspaceWindow(): Promise<BrowserWindow> {
  await waitFor(
    () => BrowserWindow.getAllWindows().some((window) => !window.isDestroyed()),
    "Remote workspace window creation"
  );
  const candidates = BrowserWindow.getAllWindows().filter(
    (window) => !window.isDestroyed()
  );
  assert.equal(candidates.length, 1);
  return candidates[0];
}

async function findRemotePreviewWindow(
  currentFixture: EnterpriseRemoteClientSmokeFixture
): Promise<BrowserWindow> {
  await waitFor(
    () =>
      BrowserWindow.getAllWindows().some(
        (window) =>
          !window.isDestroyed() &&
          window.webContents.session === currentFixture.getPreviewSession()
      ),
    "Remote preview window creation"
  );
  const candidates = BrowserWindow.getAllWindows().filter(
    (window) =>
      !window.isDestroyed() &&
      window.webContents.session === currentFixture.getPreviewSession()
  );
  assert.equal(candidates.length, 1);
  return candidates[0];
}

async function cleanupTimedOutSmoke(): Promise<void> {
  process.stderr.write(
    `Enterprise Remote client smoke timed out (events=${JSON.stringify(fixture?.events ?? [])}).\n`
  );
  const cleanup = Promise.allSettled([
    fixture?.authentication.logout(),
    fixture?.cleanup()
  ]);
  await Promise.race([
    cleanup,
    new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000))
  ]);
  app.exit(1);
}

function assertAllChecks(checks: Record<string, unknown>, label: string): void {
  const failed = Object.entries(checks)
    .filter(([, value]) => value !== true)
    .map(([name]) => name);
  assert.deepEqual(failed, [], `${label} checks failed: ${failed.join(", ")}`);
}

function assertEventBefore(
  events: readonly string[],
  first: string,
  second: string
): void {
  const firstIndex = events.indexOf(first);
  const secondIndex = events.indexOf(second);
  assert.notEqual(firstIndex, -1, `Missing event: ${first}`);
  assert.notEqual(secondIndex, -1, `Missing event: ${second}`);
  assert.ok(firstIndex < secondIndex, `${first} must occur before ${second}`);
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeout = 8_000
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`${label} timed out.`);
}

async function listRegularFiles(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const child = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listRegularFiles(child)));
    } else if (entry.isFile()) {
      files.push(child);
    }
  }
  return files.sort();
}

async function assertFilesExcludeSecrets(
  paths: readonly string[],
  secrets: readonly string[]
): Promise<void> {
  for (const path of paths) {
    const content = await readFile(path);
    for (const secret of secrets) {
      assert.equal(
        content.includes(secret),
        false,
        "Enterprise smoke credential persistence leaked plaintext."
      );
    }
  }
}

function requireAbsoluteEnvironmentPath(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (!value || !isAbsolute(value)) {
    throw new Error(`${name} must be an absolute path.`);
  }
  return resolve(value);
}

function resolveSmokeTimeout(
  value: string | undefined,
  fallback: number
): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 5_000) {
    throw new Error("Enterprise Remote client smoke main timeout is invalid.");
  }
  return parsed;
}

async function writeEvidence(value: unknown): Promise<void> {
  await mkdir(resolve(evidencePath, ".."), { recursive: true });
  await writeFile(evidencePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function sanitizeFailure(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(
    /enterprise-smoke-(?:access|refresh|cookie)-[A-Za-z0-9-]+/gu,
    "[redacted]"
  );
}
