import assert from "node:assert/strict";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  NodeFileEncryptedCredentialPersistence,
  createSafeStorageCredentialStore
} from "./secureCredentialStore.ts";

test("safe storage credential store persists ciphertext, not refresh plaintext", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tutti-secure-store-"));
  const persistence = new NodeFileEncryptedCredentialPersistence(directory);
  const store = createSafeStorageCredentialStore({
    persistence,
    safeStorage: {
      decryptString(encrypted) {
        return encrypted
          .subarray(4)
          .toString("utf8")
          .split("")
          .reverse()
          .join("");
      },
      encryptString(plainText) {
        return Buffer.from(`enc:${plainText.split("").reverse().join("")}`);
      },
      isEncryptionAvailable() {
        return true;
      }
    }
  });

  await store.saveRefreshCredential("enterprise-user", "refresh-secret-value");
  assert.equal(
    await store.loadRefreshCredential("enterprise-user"),
    "refresh-secret-value"
  );
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  const persisted = await readFile(join(directory, files[0] ?? ""), "utf8");
  assert.equal(persisted.includes("refresh-secret-value"), false);
  assert.equal(files[0]?.includes("enterprise-user"), false);
  if (process.platform !== "win32") {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal(
      (await stat(join(directory, files[0] ?? ""))).mode & 0o777,
      0o600
    );
  }

  await store.saveRefreshCredential(
    "enterprise-user",
    "rotated-refresh-secret"
  );
  assert.equal(
    await store.loadRefreshCredential("enterprise-user"),
    "rotated-refresh-secret"
  );
  assert.equal((await readdir(directory)).length, 1);

  await store.saveRefreshCredential("old-enterprise-context", "old-refresh");
  assert.equal((await readdir(directory)).length, 2);
  await store.deleteOtherRefreshCredentials?.("enterprise-user");
  assert.equal((await readdir(directory)).length, 1);
  assert.equal(
    await store.loadRefreshCredential("enterprise-user"),
    "rotated-refresh-secret"
  );

  await store.deleteRefreshCredential("enterprise-user");
  assert.deepEqual(await readdir(directory), []);
});

test("safe storage credential store fails closed when OS encryption is unavailable", async () => {
  let writes = 0;
  const store = createSafeStorageCredentialStore({
    persistence: {
      async delete() {},
      async read() {
        return null;
      },
      async write() {
        writes += 1;
      }
    },
    safeStorage: {
      decryptString() {
        throw new Error("must not decrypt");
      },
      encryptString() {
        throw new Error("must not encrypt");
      },
      isEncryptionAvailable() {
        return false;
      }
    }
  });
  await assert.rejects(
    store.saveRefreshCredential("enterprise-user", "refresh"),
    /unavailable/u
  );
  assert.equal(writes, 0);
});

test("safe storage credential store bounds persistence and crypto payloads", async () => {
  let decryptCalls = 0;
  let encryptCalls = 0;
  let writes = 0;
  const oversizedBase64 = "A".repeat(1024 * 1024);
  const store = createSafeStorageCredentialStore({
    persistence: {
      async delete() {},
      async read() {
        return oversizedBase64;
      },
      async write() {
        writes += 1;
      }
    },
    safeStorage: {
      decryptString() {
        decryptCalls += 1;
        return "must-not-decrypt";
      },
      encryptString() {
        encryptCalls += 1;
        return Buffer.alloc(256 * 1024, 1);
      },
      isEncryptionAvailable() {
        return true;
      }
    }
  });

  await assert.rejects(store.loadRefreshCredential("enterprise-user"));
  assert.equal(decryptCalls, 0);
  await assert.rejects(
    store.saveRefreshCredential("enterprise-user", "x".repeat(20 * 1024))
  );
  assert.equal(encryptCalls, 0);
  await assert.rejects(
    store.saveRefreshCredential("enterprise-user", "bounded-plaintext")
  );
  assert.equal(encryptCalls, 1);
  assert.equal(writes, 0);

  const oversizedPlaintextStore = createSafeStorageCredentialStore({
    persistence: {
      async delete() {},
      async read() {
        return Buffer.from("ciphertext").toString("base64");
      },
      async write() {}
    },
    safeStorage: {
      decryptString() {
        return "x".repeat(20 * 1024);
      },
      encryptString() {
        throw new Error("not used");
      },
      isEncryptionAvailable() {
        return true;
      }
    }
  });
  await assert.rejects(
    oversizedPlaintextStore.loadRefreshCredential("enterprise-user")
  );
});

test("encrypted credential persistence rejects oversized and linked files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tutti-secure-files-"));
  const persistence = new NodeFileEncryptedCredentialPersistence(directory);
  const encoded = Buffer.from("ciphertext").toString("base64");
  await persistence.write("enterprise-user", encoded);
  const credentialPath = join(directory, (await readdir(directory))[0] ?? "");

  await truncate(credentialPath, 1024 * 1024);
  await assert.rejects(persistence.read("enterprise-user"));

  if (process.platform !== "win32") {
    await chmod(directory, 0o755);
    await assert.rejects(persistence.read("enterprise-user"), /insecure/u);
    await chmod(directory, 0o700);

    await persistence.write("enterprise-user", encoded);
    await chmod(credentialPath, 0o644);
    await assert.rejects(persistence.read("enterprise-user"), /insecure/u);
  }

  await persistence.write("enterprise-user", encoded);
  const hardlinkPath = join(directory, "credential-hardlink");
  await link(credentialPath, hardlinkPath);
  await assert.rejects(persistence.read("enterprise-user"), /insecure/u);
  await rm(hardlinkPath);

  if (process.platform !== "win32") {
    await persistence.delete("enterprise-user");
    const targetPath = join(directory, "symlink-target");
    await writeFile(targetPath, encoded, { mode: 0o600 });
    await symlink(targetPath, credentialPath);
    await assert.rejects(persistence.read("enterprise-user"), /insecure/u);
    await persistence.delete("enterprise-user");
    assert.equal(await readFile(targetPath, "utf8"), encoded);
  }

  await t.test(
    "parent directory symlink",
    { skip: process.platform === "win32" },
    async () => {
      const root = await mkdtemp(join(tmpdir(), "tutti-secure-parent-"));
      const targetDirectory = join(root, "target");
      const linkedDirectory = join(root, "linked");
      await mkdir(targetDirectory, { mode: 0o700 });
      await symlink(targetDirectory, linkedDirectory, "dir");
      await assert.rejects(
        new NodeFileEncryptedCredentialPersistence(linkedDirectory).write(
          "enterprise-user",
          encoded
        )
      );
    }
  );
});

test(
  "encrypted credential persistence rejects temporary path replacement",
  { skip: process.platform === "win32" },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "tutti-secure-swap-"));
    const persistence = new NodeFileEncryptedCredentialPersistence(directory);
    const original = Buffer.from("original").toString("base64");
    await persistence.write("enterprise-user", original);
    const attackerPath = join(directory, "attacker-candidate");
    await writeFile(attackerPath, Buffer.from("injected").toString("base64"), {
      mode: 0o600
    });

    const replacement = (async () => {
      for (let attempt = 0; attempt < 1_000; attempt += 1) {
        const temporary = (await readdir(directory)).find((name) =>
          name.endsWith(".tmp")
        );
        if (temporary) {
          await rename(attackerPath, join(directory, temporary));
          return;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error("temporary credential file was not observed");
    })();
    const writeResult = persistence
      .write("enterprise-user", Buffer.alloc(96 * 1024, 1).toString("base64"))
      .then(
        () => null,
        (error: unknown) => error
      );

    await replacement;
    assert.ok(await writeResult);
    assert.notEqual(
      await persistence.read("enterprise-user"),
      Buffer.from("injected").toString("base64")
    );
  }
);
