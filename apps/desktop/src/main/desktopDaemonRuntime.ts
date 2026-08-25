import { createTuttidClient } from "@tutti-os/client-tuttid-ts";
import { createTuttidManager } from "./daemon/tuttidManager";
import { createDesktopDaemonFetch } from "./transport/fetch";
import {
  resolveDesktopBusinessEventStreamUrl,
  resolveDesktopDaemonBaseUrl,
  resolveDesktopDaemonEndpoint,
  resolveDesktopTerminalStreamUrl
} from "./transport/paths";
import type { DesktopLocalBackendRuntime } from "./desktopBackendRuntime.ts";

export type DesktopDaemonRuntime = DesktopLocalBackendRuntime;

export function createDesktopDaemonRuntime(): DesktopDaemonRuntime {
  const daemonEndpoint = resolveDesktopDaemonEndpoint();
  const tuttidClient = createTuttidClient({
    auth: daemonEndpoint.accessToken,
    fetch: createDesktopDaemonFetch(() => daemonEndpoint)
  });
  const tuttid = createTuttidManager(daemonEndpoint, tuttidClient);

  return {
    mode: "local",
    daemonEndpoint,
    tuttid,
    tuttidClient,
    getBackendConfig() {
      return Promise.resolve({
        accessToken: daemonEndpoint.accessToken,
        baseUrl: resolveDesktopDaemonBaseUrl(daemonEndpoint),
        mode: "local"
      });
    },
    getBusinessEventStreamUrl() {
      return Promise.resolve(
        resolveDesktopBusinessEventStreamUrl(daemonEndpoint)
      );
    },
    getTerminalStreamUrl(input) {
      return Promise.resolve(
        resolveDesktopTerminalStreamUrl(daemonEndpoint, input)
      );
    },
    start() {
      return tuttid.start();
    },
    stop() {
      return tuttid.stop();
    }
  };
}
