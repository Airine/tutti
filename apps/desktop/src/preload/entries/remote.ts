import { contextBridge } from "electron";
import {
  createRemoteDesktopApi,
  installRemoteHostWindowStateEvents
} from "../remoteApi.ts";
import {
  installRemoteMainWorldInteractionPolicy,
  installRemotePreloadInteractionPolicy,
  installRemotePreloadWatermark,
  resolveRemotePreloadCapabilities,
  resolveRemotePreloadWatermark
} from "../remotePolicy.ts";

const remoteCapabilities = resolveRemotePreloadCapabilities();
installRemotePreloadInteractionPolicy();
installRemoteMainWorldInteractionPolicy(contextBridge);
installRemotePreloadWatermark(resolveRemotePreloadWatermark());
installRemoteHostWindowStateEvents();
contextBridge.exposeInMainWorld(
  "tutti",
  createRemoteDesktopApi(remoteCapabilities)
);
