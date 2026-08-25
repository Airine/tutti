import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { publishArchiveAtomically } from "./package-builtin.mjs";

test("archive staging stays invisible to an embedded-directory consumer", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "tutti-builtin-publish-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  const embeddedRoot = path.join(root, "builtin-apps", "generated");
  const generatedDir = path.join(embeddedRoot, "tutti-onboarding");
  const stagingDir = path.join(root, ".tmp", "builtin-apps", "staging");
  const destinationPath = path.join(generatedDir, "tutti-onboarding.zip");
  const placeholderPath = path.join(generatedDir, "placeholder.txt");
  await mkdir(generatedDir, { recursive: true });
  await writeFile(destinationPath, "previous archive");
  await writeFile(placeholderPath, "placeholder");

  const archiveStaged = createDeferred();
  const releaseArchive = createDeferred();
  const publish = publishArchiveAtomically({
    destinationPath,
    embeddedRoot,
    stagingDir,
    async writeArchive(tempArchivePath) {
      await writeFile(tempArchivePath, "next archive");
      archiveStaged.resolve(tempArchivePath);
      await releaseArchive.promise;
    }
  });

  const tempArchivePath = await archiveStaged.promise;
  assert.equal(pathIsWithin(embeddedRoot, tempArchivePath), false);
  assert.equal(pathIsWithin(stagingDir, tempArchivePath), true);

  const discoveredPaths = (await readdir(generatedDir)).map((name) =>
    path.join(generatedDir, name)
  );
  assert.deepEqual(
    discoveredPaths.map((entry) => path.basename(entry)).sort(),
    ["placeholder.txt", "tutti-onboarding.zip"]
  );

  releaseArchive.resolve();
  await publish;

  await assert.doesNotReject(() =>
    Promise.all(discoveredPaths.map((entry) => readFile(entry)))
  );
  assert.equal(await readFile(destinationPath, "utf8"), "next archive");
  assert.deepEqual(await readdir(stagingDir), []);
});

test("archive publication preserves the previous artifact when staging fails", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "tutti-builtin-failure-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  const embeddedRoot = path.join(root, "builtin-apps", "generated");
  const generatedDir = path.join(embeddedRoot, "tutti-onboarding");
  const stagingDir = path.join(root, ".tmp", "builtin-apps", "staging");
  const destinationPath = path.join(generatedDir, "tutti-onboarding.zip");
  await mkdir(generatedDir, { recursive: true });
  await writeFile(destinationPath, "previous archive");

  await assert.rejects(
    publishArchiveAtomically({
      destinationPath,
      embeddedRoot,
      stagingDir,
      async writeArchive(tempArchivePath) {
        await writeFile(tempArchivePath, "incomplete archive");
        throw new Error("archive writer failed");
      }
    }),
    /archive writer failed/u
  );

  assert.equal(await readFile(destinationPath, "utf8"), "previous archive");
  assert.deepEqual(await readdir(stagingDir), []);
});

test("archive publication rejects staging below the embedded root", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "tutti-builtin-unsafe-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  const embeddedRoot = path.join(root, "generated");
  let writerCalled = false;
  await assert.rejects(
    publishArchiveAtomically({
      destinationPath: path.join(embeddedRoot, "app", "app.zip"),
      embeddedRoot,
      stagingDir: path.join(embeddedRoot, ".staging"),
      async writeArchive() {
        writerCalled = true;
      }
    }),
    /staging must stay outside/u
  );
  assert.equal(writerCalled, false);
});

function createDeferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function pathIsWithin(root, candidate) {
  const relativePath = path.relative(root, candidate);
  return (
    relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath))
  );
}
