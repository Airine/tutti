import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type { DesktopHostFilesApi, DesktopRuntimeApi } from "@preload/types";

export async function readDesktopWorkspacePreview(input: {
  hostFilesApi: Pick<DesktopHostFilesApi, "readPreviewFile">;
  path: string;
  runtimeApi: Pick<DesktopRuntimeApi, "getBackendConfig">;
  tuttidClient: Pick<TuttidClient, "readWorkspaceFilePreview">;
  workspaceId: string;
}): Promise<Uint8Array> {
  const config = await input.runtimeApi.getBackendConfig();
  if (config.mode === "local") {
    return input.hostFilesApi.readPreviewFile(input.workspaceId, input.path);
  }
  if (
    !config.capabilities.includes("files") ||
    input.workspaceId.trim() !== config.assignmentId
  ) {
    throw new DOMException(
      "Remote workspace file preview is not authorized.",
      "NotAllowedError"
    );
  }
  const response = await input.tuttidClient.readWorkspaceFilePreview(
    input.workspaceId,
    input.path
  );
  return decodeDesktopWorkspacePreviewBase64(response.bytesBase64);
}

export function decodeDesktopWorkspacePreviewBase64(value: string): Uint8Array {
  const binary = globalThis.atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
