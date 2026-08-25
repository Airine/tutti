import assert from "node:assert/strict";
import test from "node:test";
import type { MessageBoxOptions } from "electron";
import { createApplicationMenuTemplate } from "./applicationMenu.ts";

test("application menu exposes developer log export from Help", async () => {
  let exported = false;
  const menu = createApplicationMenuTemplate({
    exportDeveloperLogs() {
      exported = true;
    },
    platform: "darwin"
  });

  const helpMenu = menu.find((item) => item.label === "Help");
  assert.ok(helpMenu);
  assert.ok(Array.isArray(helpMenu.submenu));
  const exportItem = helpMenu.submenu.find(
    (item) => item.label === "Export Service Logs..."
  );
  assert.ok(exportItem);

  exportItem.click?.(
    {} as Parameters<NonNullable<typeof exportItem.click>>[0],
    undefined as Parameters<NonNullable<typeof exportItem.click>>[1],
    undefined as unknown as Parameters<NonNullable<typeof exportItem.click>>[2]
  );

  assert.equal(exported, true);
});

test("application menu exposes developer log clearing from Help", async () => {
  let cleared = false;
  const shownDialogs: MessageBoxOptions[] = [];
  const menu = createApplicationMenuTemplate({
    clearDeveloperLogs() {
      cleared = true;
      return {
        clearedFiles: 2,
        clearedPaths: [],
        clearedSizeBytes: 0
      };
    },
    getLocale: () => "zh-CN",
    platform: "darwin",
    showMessageBox(options) {
      shownDialogs.push(options);
      return Promise.resolve({ response: 0 });
    }
  });

  const helpMenu = menu.find((item) => item.label === "帮助");
  assert.ok(helpMenu);
  assert.ok(Array.isArray(helpMenu.submenu));
  const clearItem = helpMenu.submenu.find(
    (item) => item.label === "清除服务日志..."
  );
  assert.ok(clearItem);

  clearItem.click?.(
    {} as Parameters<NonNullable<typeof clearItem.click>>[0],
    undefined as Parameters<NonNullable<typeof clearItem.click>>[1],
    undefined as unknown as Parameters<NonNullable<typeof clearItem.click>>[2]
  );

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(cleared, true);
  assert.deepEqual(shownDialogs, [
    {
      buttons: ["好"],
      detail: "已清除 2 个日志文件。",
      message: "服务日志已清除。",
      title: "清除日志",
      type: "info"
    }
  ]);
});

test("application menu omits developer log actions without host handlers", () => {
  const menu = createApplicationMenuTemplate({ platform: "darwin" });
  const helpMenu = menu.find((item) => item.label === "Help");
  assert.ok(helpMenu);
  assert.ok(Array.isArray(helpMenu.submenu));
  assert.equal(
    helpMenu.submenu.some(
      (item) =>
        item.label === "Export Service Logs..." ||
        item.label === "Clear Service Logs..."
    ),
    false
  );
});

test("application menu can remove native clipboard roles", () => {
  const menu = createApplicationMenuTemplate({
    allowClipboard: false,
    platform: "darwin"
  });
  const editMenu = menu.find((item) => item.label === "Edit");
  assert.ok(editMenu);
  assert.ok(Array.isArray(editMenu.submenu));
  assert.equal(
    editMenu.submenu.some((item) =>
      ["cut", "copy", "paste", "pasteAndMatchStyle"].includes(String(item.role))
    ),
    false
  );
  const appMenu = menu.find((item) => item.label === "Tutti");
  assert.ok(appMenu);
  assert.ok(Array.isArray(appMenu.submenu));
  assert.equal(
    appMenu.submenu.some((item) => item.role === "services"),
    false
  );
});

test("application menu uses the configured enterprise product name", () => {
  const menu = createApplicationMenuTemplate({
    applicationName: "Tutti Enterprise",
    platform: "darwin"
  });
  assert.ok(menu.some((item) => item.label === "Tutti Enterprise"));
  assert.equal(
    menu.some((item) => item.label === "Tutti"),
    false
  );
});

test("application menu exposes check for updates from the app menu", async () => {
  let checked = false;
  const menu = createApplicationMenuTemplate({
    checkForUpdates() {
      checked = true;
    },
    platform: "darwin"
  });

  const appMenu = menu.find((item) => item.label === "Tutti");
  assert.ok(appMenu);
  assert.ok(Array.isArray(appMenu.submenu));
  const checkItem = appMenu.submenu.find(
    (item) => item.label === "Check for Updates..."
  );
  assert.ok(checkItem);

  checkItem.click?.(
    {} as Parameters<NonNullable<typeof checkItem.click>>[0],
    undefined as Parameters<NonNullable<typeof checkItem.click>>[1],
    undefined as unknown as Parameters<NonNullable<typeof checkItem.click>>[2]
  );

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(checked, true);
});

test("application menu shows an up-to-date dialog after a manual update check", async () => {
  const shownDialogs: MessageBoxOptions[] = [];
  const menu = createApplicationMenuTemplate({
    applicationName: "Tutti Enterprise",
    checkForUpdates() {
      return {
        currentVersion: "0.0.1-rc.17",
        status: "up_to_date"
      };
    },
    getLocale: () => "zh-CN",
    platform: "darwin",
    showMessageBox(options) {
      shownDialogs.push(options);
      return Promise.resolve({ response: 0 });
    }
  });

  const appMenu = menu.find((item) => item.label === "Tutti Enterprise");
  assert.ok(appMenu);
  assert.ok(Array.isArray(appMenu.submenu));
  const checkItem = appMenu.submenu.find(
    (item) => item.label === "检查更新..."
  );
  assert.ok(checkItem);

  checkItem.click?.(
    {} as Parameters<NonNullable<typeof checkItem.click>>[0],
    undefined as Parameters<NonNullable<typeof checkItem.click>>[1],
    undefined as unknown as Parameters<NonNullable<typeof checkItem.click>>[2]
  );

  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(shownDialogs, [
    {
      buttons: ["好"],
      detail: "Tutti Enterprise 0.0.1-rc.17 是当前的最新版本。",
      message: "您使用的就是最新版本！",
      title: "Tutti Enterprise",
      type: "info"
    }
  ]);
});

test("application menu localizes check for updates", () => {
  const menu = createApplicationMenuTemplate({
    getLocale: () => "zh-CN",
    platform: "darwin"
  });

  const appMenu = menu.find((item) => item.label === "Tutti");
  assert.ok(appMenu);
  assert.ok(Array.isArray(appMenu.submenu));
  assert.ok(appMenu.submenu.some((item) => item.label === "检查更新..."));
});

test("application menu routes Command-Q through the shortcut quit handler", () => {
  let shortcutQuitRequested = 0;
  const menu = createApplicationMenuTemplate({
    platform: "darwin",
    quitFromCommandShortcut() {
      shortcutQuitRequested += 1;
    }
  });

  const appMenu = menu.find((item) => item.label === "Tutti");
  assert.ok(appMenu);
  assert.ok(Array.isArray(appMenu.submenu));
  const quitItem = appMenu.submenu.find((item) => item.label === "Quit Tutti");
  assert.ok(quitItem);
  assert.equal(quitItem.accelerator, "Command+Q");

  quitItem.click?.(
    {} as Parameters<NonNullable<typeof quitItem.click>>[0],
    undefined as Parameters<NonNullable<typeof quitItem.click>>[1],
    undefined as unknown as Parameters<NonNullable<typeof quitItem.click>>[2]
  );

  assert.equal(shortcutQuitRequested, 1);
});

test("application menu routes Command-W through the shortcut close handler", () => {
  const ownerWindow = {};
  let receivedOwnerWindow: unknown;
  const menu = createApplicationMenuTemplate({
    closeFromCommandShortcut(nextOwnerWindow) {
      receivedOwnerWindow = nextOwnerWindow;
    },
    platform: "darwin"
  });

  const fileMenu = menu.find((item) => item.label === "File");
  assert.ok(fileMenu);
  assert.ok(Array.isArray(fileMenu.submenu));
  const closeItem = fileMenu.submenu.find((item) => item.label === "Close");
  assert.ok(closeItem);
  assert.equal(closeItem.accelerator, "Command+W");

  closeItem.click?.(
    {} as Parameters<NonNullable<typeof closeItem.click>>[0],
    ownerWindow as Parameters<NonNullable<typeof closeItem.click>>[1],
    undefined as unknown as Parameters<NonNullable<typeof closeItem.click>>[2]
  );

  assert.equal(receivedOwnerWindow, ownerWindow);
});

test("application menu exposes enterprise sign out only when configured", async () => {
  let signOuts = 0;
  const menu = createApplicationMenuTemplate({
    getLocale: () => "zh-CN",
    platform: "darwin",
    signOut() {
      signOuts += 1;
    }
  });
  const appMenu = menu.find((item) => item.label === "Tutti");
  assert.ok(appMenu);
  assert.ok(Array.isArray(appMenu.submenu));
  const signOutItem = appMenu.submenu.find(
    (item) => item.label === "退出登录并关闭"
  );
  assert.ok(signOutItem);

  signOutItem.click?.(
    {} as Parameters<NonNullable<typeof signOutItem.click>>[0],
    undefined as Parameters<NonNullable<typeof signOutItem.click>>[1],
    undefined as unknown as Parameters<NonNullable<typeof signOutItem.click>>[2]
  );
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(signOuts, 1);
  const localMenu = createApplicationMenuTemplate({ platform: "darwin" });
  const localAppMenu = localMenu.find((item) => item.label === "Tutti");
  assert.ok(localAppMenu);
  assert.ok(Array.isArray(localAppMenu.submenu));
  assert.equal(
    localAppMenu.submenu.some((item) => item.label === "Sign Out and Quit"),
    false
  );
});

test("application menu exposes enterprise sign out from File off macOS", () => {
  const menu = createApplicationMenuTemplate({
    platform: "win32",
    signOut() {}
  });
  const fileMenu = menu.find((item) => item.label === "File");
  assert.ok(fileMenu);
  assert.ok(Array.isArray(fileMenu.submenu));
  assert.equal(
    fileMenu.submenu.some((item) => item.label === "Sign Out and Quit"),
    true
  );
});

test("application menu exposes Perf Monitor DevTools when configured", () => {
  const ownerWindow = {};
  let receivedOwnerWindow: unknown;
  const menu = createApplicationMenuTemplate({
    allowDeveloperTools: true,
    openPerfMonitorDevTools(browserWindow) {
      receivedOwnerWindow = browserWindow;
    },
    platform: "darwin"
  });

  const viewMenu = menu.find((item) => item.label === "View");
  assert.ok(viewMenu);
  assert.ok(Array.isArray(viewMenu.submenu));
  const perfMonitorItem = viewMenu.submenu.find(
    (item) => item.label === "Open Perf Monitor DevTools"
  );
  assert.ok(perfMonitorItem);

  perfMonitorItem.click?.(
    {} as Parameters<NonNullable<typeof perfMonitorItem.click>>[0],
    ownerWindow as Parameters<NonNullable<typeof perfMonitorItem.click>>[1],
    undefined as unknown as Parameters<
      NonNullable<typeof perfMonitorItem.click>
    >[2]
  );

  assert.equal(receivedOwnerWindow, ownerWindow);
});

test("application menu hides Perf Monitor DevTools without a handler", () => {
  const menu = createApplicationMenuTemplate({
    allowDeveloperTools: true,
    platform: "darwin"
  });

  const viewMenu = menu.find((item) => item.label === "View");
  assert.ok(viewMenu);
  assert.ok(Array.isArray(viewMenu.submenu));
  assert.equal(
    viewMenu.submenu.some(
      (item) => item.label === "Open Perf Monitor DevTools"
    ),
    false
  );
});
