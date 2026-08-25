import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = join(scriptsDirectory, "..", "..");

test("UI boundary scanning excludes every generated desktop package root", async () => {
  const [scanner, convention] = await Promise.all([
    readFile(join(scriptsDirectory, "check-ui-boundaries.mjs"), "utf8"),
    readFile(
      join(workspaceRoot, "docs", "conventions", "static-analysis.md"),
      "utf8"
    )
  ]);
  const generatedRoots = [
    "dist",
    "dist-enterprise",
    "dist-enterprise-signed",
    "out",
    "out-enterprise"
  ];

  for (const root of generatedRoots) {
    assert.match(
      scanner,
      new RegExp(`^[\\t ]*"${root}",?[\\t ]*$`, "mu"),
      `${root} must be excluded from source scanning`
    );
    assert.match(
      convention,
      new RegExp(`\\b${root}\\b`, "u"),
      `${root} must be documented as generated output`
    );
  }
});
