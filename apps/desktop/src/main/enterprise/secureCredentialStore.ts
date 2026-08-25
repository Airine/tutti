import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  type FileHandle
} from "node:fs/promises";
import { basename, join } from "node:path";
import type { SecureDesktopCredentialStore } from "./oidcContracts.ts";
import { maximumStoredRefreshCredentialLength } from "./oidcCredentialBinding.ts";

const maximumEncryptedCredentialBytes = 128 * 1024;
const maximumEncryptedCredentialBase64Bytes =
  4 * Math.ceil(maximumEncryptedCredentialBytes / 3);

export interface DesktopSafeStorage {
  decryptString(encrypted: Buffer): string;
  encryptString(plainText: string): Buffer;
  getSelectedStorageBackend?(): string;
  isEncryptionAvailable(): boolean;
}

export interface EncryptedCredentialPersistence {
  delete(key: string): Promise<void>;
  deleteOther?(keyToRetain: string): Promise<void>;
  read(key: string): Promise<string | null>;
  write(key: string, encryptedBase64: string): Promise<void>;
}

export function createSafeStorageCredentialStore(input: {
  persistence: EncryptedCredentialPersistence;
  safeStorage: DesktopSafeStorage;
}): SecureDesktopCredentialStore {
  const requireEncryption = (): void => {
    if (!input.safeStorage.isEncryptionAvailable()) {
      throw new Error("Platform secure credential storage is unavailable.");
    }
  };
  return {
    async deleteRefreshCredential(key, signal) {
      signal?.throwIfAborted();
      await input.persistence.delete(normalizeCredentialKey(key));
      signal?.throwIfAborted();
    },
    async deleteOtherRefreshCredentials(keyToRetain, signal) {
      signal?.throwIfAborted();
      if (typeof input.persistence.deleteOther !== "function") {
        return;
      }
      await input.persistence.deleteOther(normalizeCredentialKey(keyToRetain));
      signal?.throwIfAborted();
    },
    async loadRefreshCredential(key, signal) {
      signal?.throwIfAborted();
      requireEncryption();
      const encrypted = await input.persistence.read(
        normalizeCredentialKey(key)
      );
      signal?.throwIfAborted();
      if (encrypted === null) {
        return null;
      }
      const buffer = decodeEncryptedCredentialBase64(encrypted);
      const decrypted = input.safeStorage.decryptString(buffer);
      if (decrypted.length > maximumStoredRefreshCredentialLength) {
        throw new Error("Decrypted credential payload is invalid.");
      }
      const value = decrypted.trim();
      if (!value || value !== decrypted) {
        throw new Error("Decrypted refresh credential is empty.");
      }
      return value;
    },
    async saveRefreshCredential(key, refreshCredential, signal) {
      signal?.throwIfAborted();
      requireEncryption();
      if (refreshCredential.length > maximumStoredRefreshCredentialLength) {
        throw new Error("Refresh credential is invalid.");
      }
      const normalized = refreshCredential.trim();
      if (!normalized || normalized !== refreshCredential) {
        throw new Error("Refresh credential is invalid.");
      }
      const encrypted = input.safeStorage.encryptString(normalized);
      if (
        encrypted.byteLength === 0 ||
        encrypted.byteLength > maximumEncryptedCredentialBytes
      ) {
        throw new Error("Platform secure credential encryption failed.");
      }
      await input.persistence.write(
        normalizeCredentialKey(key),
        encrypted.toString("base64")
      );
      signal?.throwIfAborted();
    }
  };
}

export class NodeFileEncryptedCredentialPersistence implements EncryptedCredentialPersistence {
  readonly directory: string;

  constructor(directory: string) {
    const normalized = directory.trim();
    if (!normalized) {
      throw new Error("Encrypted credential directory is required.");
    }
    this.directory = normalized;
  }

  async delete(key: string): Promise<void> {
    if (!(await this.validateDirectory(false))) {
      return;
    }
    await rm(this.pathForKey(key), { force: true });
    await syncDirectory(this.directory);
  }

  async deleteOther(keyToRetain: string): Promise<void> {
    if (!(await this.validateDirectory(false))) {
      return;
    }
    const directoryInfo = await this.requireDirectory();
    const retainedFileName = basename(this.pathForKey(keyToRetain));
    const entries = await readdir(this.directory);
    if (entries.length > 4_096) {
      throw new Error("Encrypted credential directory is invalid.");
    }
    let removed = false;
    for (const entry of entries) {
      if (
        entry === retainedFileName ||
        !/^[a-f0-9]{64}\.credential$/u.test(entry)
      ) {
        continue;
      }
      const currentDirectoryInfo = await this.requireDirectory();
      if (!sameFile(directoryInfo, currentDirectoryInfo)) {
        throw new Error("Encrypted credential directory changed during purge.");
      }
      await rm(join(this.directory, entry), { force: true });
      removed = true;
    }
    const finalDirectoryInfo = await this.requireDirectory();
    if (!sameFile(directoryInfo, finalDirectoryInfo)) {
      throw new Error("Encrypted credential directory changed during purge.");
    }
    if (removed) {
      await syncDirectory(this.directory);
    }
  }

  async read(key: string): Promise<string | null> {
    if (!(await this.validateDirectory(false))) {
      return null;
    }
    const path = this.pathForKey(key);
    let pathInfo: Stats;
    try {
      pathInfo = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
    assertCredentialFile(pathInfo);
    const handle = await open(
      path,
      constants.O_RDONLY |
        (process.platform === "win32" ? 0 : constants.O_NOFOLLOW)
    );
    try {
      const openedInfo = await handle.stat();
      assertCredentialFile(openedInfo);
      if (!sameFile(pathInfo, openedInfo)) {
        throw new Error("Encrypted credential file changed during read.");
      }
      return decodeCredentialFileText(
        await readBoundedFile(handle, maximumEncryptedCredentialBase64Bytes)
      );
    } finally {
      await handle.close();
    }
  }

  async write(key: string, encryptedBase64: string): Promise<void> {
    decodeEncryptedCredentialBase64(encryptedBase64);
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const directoryInfo = await this.requireDirectory();
    const destination = this.pathForKey(key);
    const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
    let handle: FileHandle | null = null;
    let destinationInstalled = false;
    let writeCommitted = false;
    let writeFailed = false;
    let writeFailure: unknown;
    try {
      handle = await open(
        temporary,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600
      );
      await handle.writeFile(encryptedBase64, "utf8");
      if (process.platform !== "win32") {
        await handle.chmod(0o600);
      }
      await handle.sync();
      const temporaryInfo = await handle.stat();
      assertCredentialFile(temporaryInfo);
      if (temporaryInfo.size !== Buffer.byteLength(encryptedBase64, "utf8")) {
        throw new Error("Encrypted credential temporary file is invalid.");
      }
      const currentDirectoryInfo = await this.requireDirectory();
      if (!sameFile(directoryInfo, currentDirectoryInfo)) {
        throw new Error("Encrypted credential directory changed during write.");
      }
      await rename(temporary, destination);
      destinationInstalled = true;
      const destinationInfo = await lstat(destination);
      assertCredentialFile(destinationInfo);
      if (!sameFile(temporaryInfo, destinationInfo)) {
        throw new Error("Encrypted credential file changed during write.");
      }
      await handle.close();
      handle = null;
      await syncDirectory(this.directory);
      writeCommitted = true;
    } catch (error) {
      writeFailed = true;
      writeFailure = error;
    }

    const cleanupFailures: unknown[] = [];
    if (handle) {
      try {
        await handle.close();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (destinationInstalled && !writeCommitted) {
      try {
        await rm(destination, { force: true });
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      await rm(temporary, { force: true });
    } catch (error) {
      cleanupFailures.push(error);
    }

    if (writeFailed) {
      if (cleanupFailures.length > 0) {
        throw new AggregateError(
          [writeFailure, ...cleanupFailures],
          "Encrypted credential write and cleanup failed."
        );
      }
      throw writeFailure;
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        cleanupFailures,
        "Encrypted credential cleanup failed."
      );
    }
  }

  private async requireDirectory(): Promise<Stats> {
    const info = await lstat(this.directory);
    assertCredentialDirectory(info);
    return info;
  }

  private async validateDirectory(required: boolean): Promise<boolean> {
    try {
      await this.requireDirectory();
      return true;
    } catch (error) {
      if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  private pathForKey(key: string): string {
    const digest = createHash("sha256")
      .update(normalizeCredentialKey(key))
      .digest("hex");
    return join(this.directory, `${digest}.credential`);
  }
}

function decodeEncryptedCredentialBase64(value: string): Buffer {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > maximumEncryptedCredentialBase64Bytes
  ) {
    throw new Error("Encrypted credential payload is invalid.");
  }
  const buffer = Buffer.from(value, "base64");
  if (
    buffer.byteLength === 0 ||
    buffer.byteLength > maximumEncryptedCredentialBytes ||
    buffer.toString("base64") !== value
  ) {
    throw new Error("Encrypted credential payload is invalid.");
  }
  return buffer;
}

async function readBoundedFile(
  handle: FileHandle,
  maximumBytes: number
): Promise<Buffer> {
  const buffer = Buffer.alloc(maximumBytes + 1);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.byteLength - offset,
      offset
    );
    offset += bytesRead;
    if (offset > maximumBytes) {
      throw new Error("Encrypted credential file is too large.");
    }
    if (bytesRead === 0) {
      return buffer.subarray(0, offset);
    }
  }
}

function decodeCredentialFileText(value: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw new Error("Encrypted credential file encoding is invalid.");
  }
}

function assertCredentialDirectory(info: Stats): void {
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !hasExpectedOwner(info) ||
    (process.platform !== "win32" && (info.mode & 0o777) !== 0o700)
  ) {
    throw new Error("Encrypted credential directory is insecure.");
  }
}

function assertCredentialFile(info: Stats): void {
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    info.size < 1 ||
    info.size > maximumEncryptedCredentialBase64Bytes ||
    !hasExpectedOwner(info) ||
    (process.platform !== "win32" && (info.mode & 0o777) !== 0o600)
  ) {
    throw new Error("Encrypted credential file is insecure.");
  }
}

function hasExpectedOwner(info: Stats): boolean {
  return (
    process.platform === "win32" ||
    typeof process.getuid !== "function" ||
    info.uid === process.getuid()
  );
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function normalizeCredentialKey(key: string): string {
  if (key.length > 512) {
    throw new Error("Secure credential key is invalid.");
  }
  const normalized = key.trim();
  if (!normalized || containsASCIIControlCharacter(normalized)) {
    throw new Error("Secure credential key is invalid.");
  }
  return normalized;
}

function containsASCIIControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}
