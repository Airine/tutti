import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = join(scriptsDirectory, "..", "..");

test("root TypeScript CI runs public event and assignment contract tests", async () => {
  const [rootManifest, prChecks] = await Promise.all([
    readFile(join(workspaceRoot, "package.json"), "utf8").then(JSON.parse),
    readFile(
      join(workspaceRoot, ".github", "workflows", "pr-checks.yml"),
      "utf8"
    )
  ]);
  const testScript = rootManifest.scripts?.["test:ts"];

  assert.equal(typeof testScript, "string");
  assert.match(testScript, /pnpm --filter @tutti-os\/event-stream-core test/u);
  assert.match(
    testScript,
    /pnpm --filter @tutti-os\/sandbox-assignment-contracts test/u
  );
  assert.match(prChecks, /^\s*run: pnpm test:ts\s*$/mu);
});
