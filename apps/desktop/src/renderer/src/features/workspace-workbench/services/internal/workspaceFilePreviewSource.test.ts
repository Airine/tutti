import assert from "node:assert/strict";
import test from "node:test";
import { shouldReadWorkspacePreviewFromHost } from "./workspaceFilePreviewSource.ts";

test("workspace preview treats absolute paths as host paths only in local mode", () => {
  for (const path of ["/workspace/report.md", "C:\\workspace\\report.md"]) {
    assert.equal(shouldReadWorkspacePreviewFromHost(path, "local"), true);
    assert.equal(shouldReadWorkspacePreviewFromHost(path, "remote"), false);
  }
  assert.equal(
    shouldReadWorkspacePreviewFromHost("workspace/report.md", "local"),
    false
  );
});
