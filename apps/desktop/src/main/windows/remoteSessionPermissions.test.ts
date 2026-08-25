import assert from "node:assert/strict";
import test from "node:test";
import {
  installRemoteSessionPermissionDenial,
  type RemoteSessionPermissionSurface
} from "./remoteSessionPermissions.ts";

test("remote session permission policy denies browser, device, and display grants", () => {
  const installed = new Set<string>();

  const remoteSession: RemoteSessionPermissionSurface = {
    setPermissionCheckHandler(handler) {
      assert.ok(handler);
      assert.equal(
        handler(
          null,
          "usb",
          "https://preview.example.test",
          {} as Electron.PermissionCheckHandlerHandlerDetails
        ),
        false
      );
      installed.add("check");
    },
    setPermissionRequestHandler(handler) {
      assert.ok(handler);
      let permissionGranted: boolean | undefined;
      handler(
        {} as Electron.WebContents,
        "display-capture",
        (granted) => {
          permissionGranted = granted;
        },
        {} as Electron.PermissionRequest
      );
      assert.equal(permissionGranted, false);
      installed.add("request");
    },
    setDevicePermissionHandler(handler) {
      assert.ok(handler);
      assert.equal(
        handler({
          device: {
            deviceId: "device-1",
            productName: "fixture"
          },
          deviceType: "usb",
          origin: "https://preview.example.test"
        } as Electron.DevicePermissionHandlerHandlerDetails),
        false
      );
      installed.add("device");
    },
    setDisplayMediaRequestHandler(handler, options) {
      assert.ok(handler);
      let displayStreams: Electron.Streams | undefined;
      handler(
        {} as Electron.DisplayMediaRequestHandlerHandlerRequest,
        (streams) => {
          displayStreams = streams;
        }
      );
      assert.deepEqual(displayStreams, {});
      assert.deepEqual(options, { useSystemPicker: false });
      installed.add("display-media");
    }
  };

  installRemoteSessionPermissionDenial(remoteSession);
  assert.deepEqual([...installed].sort(), [
    "check",
    "device",
    "display-media",
    "request"
  ]);
});
