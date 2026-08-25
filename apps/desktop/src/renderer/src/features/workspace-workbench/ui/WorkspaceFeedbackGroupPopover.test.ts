import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const source = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "WorkspaceFeedbackGroupPopover.tsx"
  ),
  "utf8"
);

test("workspace community feedback entry is Local-only", () => {
  assert.match(source, /isWorkspaceWorkbenchLocalFeatureEnabled/);
  assert.match(source, /hostService\.getRuntimeAccess\(\)/);
  assert.match(
    source,
    /!isWorkspaceWorkbenchLocalFeatureEnabled\([\s\S]*return null/
  );
});
