import type { DesktopFileDialogAccess } from "../host/desktopFileDialogAccess.ts";

export function createEnterpriseRemoteFileDialogAccess(): DesktopFileDialogAccess {
  return {
    async selectAppArchive() {
      return null;
    },
    async selectAppArchiveExportPath() {
      return null;
    },
    async selectAppIconImage() {
      return null;
    },
    async selectDirectory() {
      return null;
    },
    async selectUploadFiles() {
      return [];
    }
  };
}
