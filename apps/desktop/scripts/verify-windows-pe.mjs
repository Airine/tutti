#!/usr/bin/env node
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dosHeaderSize = 64;
const peSignatureSize = 4;
const coffHeaderSize = 20;
const pe32Magic = 0x10b;
const pe32PlusMagic = 0x20b;
const i386Machine = 0x014c;
const amd64Machine = 0x8664;
const arm64Machine = 0xaa64;
const maximumHeaderBytes = 1024 * 1024;

export function inspectWindowsPE(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength < dosHeaderSize) {
    throw new Error("Windows executable has an invalid DOS header.");
  }
  if (buffer[0] !== 0x4d || buffer[1] !== 0x5a) {
    throw new Error("Windows executable is missing the MZ signature.");
  }

  const peOffset = buffer.readUInt32LE(0x3c);
  const optionalHeaderOffset = peOffset + peSignatureSize + coffHeaderSize;
  if (
    peOffset < dosHeaderSize ||
    !Number.isSafeInteger(optionalHeaderOffset) ||
    optionalHeaderOffset + 2 > buffer.byteLength
  ) {
    throw new Error("Windows executable has an invalid PE header offset.");
  }
  if (
    buffer[peOffset] !== 0x50 ||
    buffer[peOffset + 1] !== 0x45 ||
    buffer[peOffset + 2] !== 0 ||
    buffer[peOffset + 3] !== 0
  ) {
    throw new Error("Windows executable is missing the PE signature.");
  }

  const machine = buffer.readUInt16LE(peOffset + peSignatureSize);
  const optionalHeaderSize = buffer.readUInt16LE(peOffset + 20);
  if (
    optionalHeaderSize < 2 ||
    optionalHeaderOffset + optionalHeaderSize > buffer.byteLength
  ) {
    throw new Error("Windows executable has an invalid optional header.");
  }
  const optionalHeaderMagic = buffer.readUInt16LE(optionalHeaderOffset);
  const format =
    optionalHeaderMagic === pe32Magic
      ? "PE32"
      : optionalHeaderMagic === pe32PlusMagic
        ? "PE32+"
        : null;
  if (!format) {
    throw new Error("Windows executable has an unsupported optional header.");
  }

  const architecture =
    machine === i386Machine
      ? "i386"
      : machine === amd64Machine
        ? "amd64"
        : machine === arm64Machine
          ? "arm64"
          : `unknown-0x${machine.toString(16).padStart(4, "0")}`;
  return Object.freeze({ architecture, format });
}

export function inspectWindowsAmd64PE(buffer) {
  const result = inspectWindowsPE(buffer);
  if (result.architecture !== "amd64") {
    throw new Error("Windows executable is not an AMD64 image.");
  }
  if (result.format !== "PE32+") {
    throw new Error("Windows executable is not a PE32+ image.");
  }
  return result;
}

export function verifyWindowsAmd64PEFile(path) {
  return inspectWindowsAmd64PE(readWindowsPEHeader(path));
}

export function inspectWindowsPEFile(path) {
  return inspectWindowsPE(readWindowsPEHeader(path));
}

function readWindowsPEHeader(path) {
  const descriptor = openSync(path, "r");
  try {
    const fileSize = fstatSync(descriptor).size;
    if (fileSize < dosHeaderSize) {
      throw new Error("Windows executable has an invalid DOS header.");
    }
    const dosHeader = Buffer.alloc(dosHeaderSize);
    readExact(descriptor, dosHeader, 0);
    const peOffset = dosHeader.readUInt32LE(0x3c);
    const coffEnd = peOffset + peSignatureSize + coffHeaderSize;
    if (
      peOffset < dosHeaderSize ||
      !Number.isSafeInteger(coffEnd) ||
      coffEnd > fileSize ||
      coffEnd > maximumHeaderBytes
    ) {
      throw new Error("Windows executable has an invalid PE header offset.");
    }
    const initialHeader = Buffer.alloc(coffEnd);
    readExact(descriptor, initialHeader, 0);
    const optionalHeaderSize = initialHeader.readUInt16LE(peOffset + 20);
    const headerSize = coffEnd + optionalHeaderSize;
    if (
      optionalHeaderSize < 2 ||
      headerSize > fileSize ||
      headerSize > maximumHeaderBytes
    ) {
      throw new Error("Windows executable has an invalid optional header.");
    }
    const header = Buffer.alloc(headerSize);
    readExact(descriptor, header, 0);
    return header;
  } finally {
    closeSync(descriptor);
  }
}

function readExact(descriptor, buffer, position) {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const bytesRead = readSync(
      descriptor,
      buffer,
      offset,
      buffer.byteLength - offset,
      position + offset
    );
    if (bytesRead === 0) {
      throw new Error("Windows executable header is truncated.");
    }
    offset += bytesRead;
  }
}

function main(argv) {
  if (argv.length === 0) {
    throw new Error("Usage: verify-windows-pe.mjs <executable> [...]");
  }
  for (const path of argv) {
    const result = verifyWindowsAmd64PEFile(path);
    process.stdout.write(
      `[verify-windows-pe] ${path}: ${result.format} ${result.architecture}\n`
    );
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main(process.argv.slice(2));
}
