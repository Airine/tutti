import type { Session } from "electron";

export type RemoteSessionPermissionSurface = Pick<
  Session,
  | "setDevicePermissionHandler"
  | "setDisplayMediaRequestHandler"
  | "setPermissionCheckHandler"
  | "setPermissionRequestHandler"
>;

/**
 * Denies every Chromium permission surface for a Remote-only session.
 *
 * Permission check/request handlers cover ordinary web permissions, while
 * device and display-media handlers close Electron's separate HID/USB/serial
 * and desktop-capture grant paths. Keep the native system display picker
 * disabled so it cannot bypass the denial callback on supported macOS hosts.
 */
export function installRemoteSessionPermissionDenial(
  remoteSession: RemoteSessionPermissionSurface
): void {
  remoteSession.setPermissionCheckHandler(() => false);
  remoteSession.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false)
  );
  remoteSession.setDevicePermissionHandler(() => false);
  remoteSession.setDisplayMediaRequestHandler(
    (_request, callback) => callback({}),
    { useSystemPicker: false }
  );
}
