import assert from "node:assert/strict";
import test from "node:test";
import { shouldAllowActiveWorkspaceHtmlPreview } from "./workspaceFilePreviewPolicy.ts";

test("active HTML preview is Local-only", () => {
  assert.equal(shouldAllowActiveWorkspaceHtmlPreview("local"), true);
  assert.equal(shouldAllowActiveWorkspaceHtmlPreview("remote"), false);
});
