import assert from "node:assert/strict";
import test from "node:test";
import {
  allowDesktopElectronDiagnosticSwitches,
  resolveDesktopDevelopmentRendererUrl,
  resolveDesktopHostPolicy
} from "./desktopHostPolicy.ts";

test("local desktop host policy preserves current native capabilities", () => {
  assert.deepEqual(resolveDesktopHostPolicy("local"), {
    allowAgent: true,
    allowBrowser: true,
    allowComputerUse: true,
    allowDeveloperLogs: true,
    allowDockPreviewCache: true,
    allowFileWorkspace: true,
    allowGit: true,
    allowLocalFiles: true,
    allowMergeRequest: true,
    allowNotifications: true,
    allowPreview: true,
    allowTerminal: true,
    allowWallpaper: true,
    allowWindowContentCapture: true,
    allowWorkspaceApps: true
  });
});

test("remote desktop host policy fails closed for local and persistent capabilities", () => {
  assert.deepEqual(resolveDesktopHostPolicy("remote"), {
    allowAgent: false,
    allowBrowser: false,
    allowComputerUse: false,
    allowDeveloperLogs: false,
    allowDockPreviewCache: false,
    allowFileWorkspace: false,
    allowGit: false,
    allowLocalFiles: false,
    allowMergeRequest: false,
    allowNotifications: false,
    allowPreview: false,
    allowTerminal: false,
    allowWallpaper: false,
    allowWindowContentCapture: false,
    allowWorkspaceApps: false
  });
});

test("remote desktop host policy projects only typed Gateway capabilities", () => {
  assert.deepEqual(
    resolveDesktopHostPolicy("remote", [
      "agent",
      "files",
      "git",
      "merge-request",
      "preview",
      "terminal"
    ]),
    {
      allowAgent: true,
      allowBrowser: false,
      allowComputerUse: false,
      allowDeveloperLogs: false,
      allowDockPreviewCache: false,
      allowFileWorkspace: true,
      allowGit: true,
      allowLocalFiles: false,
      allowMergeRequest: true,
      allowNotifications: false,
      allowPreview: true,
      allowTerminal: true,
      allowWallpaper: false,
      allowWindowContentCapture: false,
      allowWorkspaceApps: false
    }
  );
});

test("Electron diagnostics are limited to the unpackaged default Local composition", () => {
  assert.equal(
    allowDesktopElectronDiagnosticSwitches({
      hasInjectedBackendRuntime: false,
      isPackaged: false
    }),
    true
  );
  assert.equal(
    allowDesktopElectronDiagnosticSwitches({
      hasInjectedBackendRuntime: false,
      isPackaged: true
    }),
    false
  );
  assert.equal(
    allowDesktopElectronDiagnosticSwitches({
      hasInjectedBackendRuntime: true,
      isPackaged: false
    }),
    false
  );
});

test("packaged desktop builds ignore development renderer environment URLs", () => {
  assert.equal(
    resolveDesktopDevelopmentRendererUrl({
      environmentValue: "https://attacker.example/renderer",
      isPackaged: true,
      runtimeMode: "local"
    }),
    undefined
  );
});

test("unpackaged desktop builds accept only an explicit non-empty development renderer URL", () => {
  assert.equal(
    resolveDesktopDevelopmentRendererUrl({
      environmentValue: " http://127.0.0.1:5173 ",
      isPackaged: false,
      runtimeMode: "local"
    }),
    "http://127.0.0.1:5173"
  );
  assert.equal(
    resolveDesktopDevelopmentRendererUrl({
      environmentValue: "   ",
      isPackaged: false,
      runtimeMode: "local"
    }),
    undefined
  );
  assert.equal(
    resolveDesktopDevelopmentRendererUrl({
      environmentValue: undefined,
      isPackaged: false,
      runtimeMode: "local"
    }),
    undefined
  );
});

test("remote desktop ignores development renderer URLs even when unpackaged", () => {
  assert.equal(
    resolveDesktopDevelopmentRendererUrl({
      environmentValue: "https://attacker.example/renderer",
      isPackaged: false,
      runtimeMode: "remote"
    }),
    undefined
  );
});
