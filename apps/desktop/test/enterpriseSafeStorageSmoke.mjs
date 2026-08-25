import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, safeStorage } from "electron";

// Do not collide with the generic "Electron Safe Storage" Keychain item used
// by unrelated development apps on the same machine.
app.setName("Tutti Enterprise Safe Storage Smoke");

const timeout = setTimeout(() => {
  process.stderr.write("Enterprise Electron safeStorage smoke timed out.\n");
  app.exit(1);
}, 15_000);

async function runSmoke() {
  let directory;
  try {
    assert.equal(
      safeStorage.isEncryptionAvailable(),
      true,
      "Electron platform credential encryption is unavailable"
    );
    if (typeof safeStorage.getSelectedStorageBackend === "function") {
      assert.notEqual(
        safeStorage.getSelectedStorageBackend(),
        "basic_text",
        "Electron selected the insecure basic_text storage backend"
      );
    }

    const plaintext = `safe-storage-smoke-${randomUUID()}`;
    const encrypted = safeStorage.encryptString(plaintext);
    assert.ok(encrypted.byteLength > 0);
    assert.equal(encrypted.includes(plaintext), false);
    assert.equal(safeStorage.decryptString(encrypted), plaintext);

    directory = await mkdtemp(join(tmpdir(), "tutti-safe-storage-smoke-"));
    await chmod(directory, 0o700);
    const credentialPath = join(directory, "credential");
    await writeFile(credentialPath, encrypted.toString("base64"), {
      mode: 0o600
    });
    await chmod(credentialPath, 0o600);
    const diskBytes = await readFile(credentialPath);
    assert.equal(diskBytes.includes(plaintext), false);
    if (process.platform !== "win32") {
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      assert.equal((await stat(credentialPath)).mode & 0o777, 0o600);
    }

    process.stdout.write("Enterprise Electron safeStorage smoke passed.\n");
  } finally {
    if (directory) {
      await rm(directory, { force: true, recursive: true });
    }
  }
  clearTimeout(timeout);
  setImmediate(() => process.exit(0));
}

function failSmoke(error) {
  clearTimeout(timeout);
  process.stderr.write(
    `Enterprise Electron safeStorage smoke failed: ${
      error instanceof Error ? error.message : String(error)
    }\n`
  );
  app.exit(1);
}

void app.whenReady().then(runSmoke).catch(failSmoke);
