import assert from "node:assert/strict";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createPackage } from "../../apps/desktop/node_modules/@electron/asar/lib/asar.js";
import {
  assertPathChainWithoutSymlinks,
  validateMacEntitlementDetails,
  validateMacExecutableArchitectures,
  validateMacHardenedRuntime,
  validateEnterpriseAsarContents,
  validateEnterpriseDesktopPackageLayout,
  resolveEnterpriseWindowsPackageLayout
} from "../../apps/desktop/scripts/verify-enterprise-package-layout.mjs";
import {
  resolveEnterpriseLinuxPackageLayout,
  validateEnterpriseLinuxPackage
} from "../../apps/desktop/scripts/enterprise-linux-package-layout.mjs";

test("Enterprise ASAR layout accepts only the fixed product output", async (t) => {
  const fixture = await createEnterpriseAsarFixture(t);
  const result = await validateEnterpriseAsarContents({
    asarPath: fixture.asarPath,
    expectedVersion: fixture.version
  });
  assert.equal(result.crashReporterStartDisabled, true);
  assert.equal(result.forbiddenServiceCredentialMarkersAbsent, true);
  assert.equal(result.main, "./out-enterprise/main/index.js");
  assert.equal(result.preload, "/out-enterprise/preload/remote.cjs");
  assert.equal(
    result.previewPreload,
    "/out-enterprise/preload/remote-preview.cjs"
  );
  assert.equal(result.rendererInlineScriptsAbsent, true);
  assert.equal(result.runtimeScriptEntryCount, 3);
});

test("Enterprise ASAR layout rejects service credential markers in runtime scripts", async (t) => {
  for (const [relativePath, content] of [
    [
      "out-enterprise/main/chunks/private-product.js",
      "const OPENAI_API_KEY = process.env.OPENAI_API_KEY;"
    ],
    [
      "out-enterprise/preload/remote.cjs",
      'module.exports = process.env["VAULT_TOKEN"];'
    ],
    [
      "out-enterprise/renderer/assets/index.js",
      "globalThis.tokenName = `GITLAB_PRIVATE_TOKEN`;"
    ],
    [
      "out-enterprise/main/chunks/private-product.js",
      'globalThis.tokenName = " VAULT_TOKEN ";'
    ],
    [
      "out-enterprise/preload/remote.cjs",
      "module.exports = /JUICEFS_ACCESS_KEY/;"
    ],
    [
      "out-enterprise/renderer/assets/index.js",
      "globalThis.tokenName = ` NEW_API_TOKEN `;"
    ],
    [
      "out-enterprise/main/chunks/private-product.js",
      "globalThis.privateKey = `-----BEGIN PRIVATE KEY-----\\nfixture-only`;"
    ]
  ]) {
    const fixture = await createEnterpriseAsarFixture(t, {
      extraFiles: { [relativePath]: content }
    });
    await assert.rejects(
      validateEnterpriseAsarContents({
        asarPath: fixture.asarPath,
        expectedVersion: fixture.version
      }),
      /references forbidden service credential marker/u
    );
  }
});

test("Enterprise ASAR layout rejects inline or malformed renderer scripts", async (t) => {
  for (const rendererHtml of [
    '<!doctype html><script type="module">globalThis.tokenName = "VAULT_TOKEN";</script>',
    '<!doctype html><script type="module">globalThis.tokenName = "VAULT_TOKEN";'
  ]) {
    const fixture = await createEnterpriseAsarFixture(t, { rendererHtml });
    await assert.rejects(
      validateEnterpriseAsarContents({
        asarPath: fixture.asarPath,
        expectedVersion: fixture.version
      }),
      /(?:must not contain inline script content|invalid script element)/u
    );
  }
});

test("Enterprise ASAR credential-marker gate ignores comments and longer identifiers", async (t) => {
  const fixture = await createEnterpriseAsarFixture(t, {
    extraFiles: {
      "out-enterprise/renderer/assets/index.js":
        "// VAULT_TOKEN is forbidden here.\nconst OPENAI_API_KEYS_URL = 'https://example.test/keys';"
    }
  });
  await assert.doesNotReject(
    validateEnterpriseAsarContents({
      asarPath: fixture.asarPath,
      expectedVersion: fixture.version
    })
  );
});

test("Enterprise ASAR layout rejects a Local preload", async (t) => {
  const fixture = await createEnterpriseAsarFixture(t, {
    extraFiles: { "out-enterprise/preload/index.cjs": "local preload" }
  });
  await assert.rejects(
    validateEnterpriseAsarContents({
      asarPath: fixture.asarPath,
      expectedVersion: fixture.version
    }),
    /only the dedicated Remote preloads/u
  );
});

test("Enterprise ASAR layout rejects Local output and sensitive files", async (t) => {
  for (const file of [
    "out/main/index.js",
    "Out/main/index.js",
    "Out-enterprise/preload/index.cjs",
    "private.key"
  ]) {
    const fixture = await createEnterpriseAsarFixture(t, {
      extraFiles: { [file]: "forbidden" }
    });
    await assert.rejects(
      validateEnterpriseAsarContents({
        asarPath: fixture.asarPath,
        expectedVersion: fixture.version
      }),
      /(?:forbidden|non-canonical) (?:output )?entry|only the dedicated Remote preloads/u
    );
  }
});

test("Enterprise ASAR layout rejects a split Remote preload", async (t) => {
  const fixture = await createEnterpriseAsarFixture(t, {
    remotePreload: 'require("./remote-chunk.cjs")'
  });
  await assert.rejects(
    validateEnterpriseAsarContents({
      asarPath: fixture.asarPath,
      expectedVersion: fixture.version
    }),
    /relative chunk/u
  );
});

test("Enterprise ASAR layout rejects a split Remote preview preload", async (t) => {
  const fixture = await createEnterpriseAsarFixture(t, {
    remotePreviewPreload: 'require("./remote-preview-chunk.cjs")'
  });
  await assert.rejects(
    validateEnterpriseAsarContents({
      asarPath: fixture.asarPath,
      expectedVersion: fixture.version
    }),
    /preview preload.*relative chunk/u
  );
});

test("Enterprise ASAR layout requires the fixed crash-data policy", async (t) => {
  const fixture = await createEnterpriseAsarFixture(t, {
    enterpriseMain: "export {};"
  });
  await assert.rejects(
    validateEnterpriseAsarContents({
      asarPath: fixture.asarPath,
      expectedVersion: fixture.version
    }),
    /crash-data retention policy/u
  );
});

test("Enterprise ASAR layout requires crash policy before private product load", async (t) => {
  const fixture = await createEnterpriseAsarFixture(t, {
    enterpriseMain:
      'const markers = ["Enterprise crash reporting is disabled.", "tutti-enterprise-crash-", "crashDumps"]; startEnterpriseDesktopProductFromModule({}); installEnterpriseCrashDataPolicy({});'
  });
  await assert.rejects(
    validateEnterpriseAsarContents({
      asarPath: fixture.asarPath,
      expectedVersion: fixture.version
    }),
    /crash-data retention policy/u
  );
});

test("Enterprise ASAR layout rejects crash-policy names only present in strings", async (t) => {
  const fixture = await createEnterpriseAsarFixture(t, {
    enterpriseMain:
      'const markers = ["Enterprise crash reporting is disabled.", "tutti-enterprise-crash-", "crashDumps", "installEnterpriseCrashDataPolicy({}); startEnterpriseDesktopProductFromModule({});"];'
  });
  await assert.rejects(
    validateEnterpriseAsarContents({
      asarPath: fixture.asarPath,
      expectedVersion: fixture.version
    }),
    /crash-data retention policy/u
  );
});

test("Enterprise critical package paths reject symlink chains", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tutti-enterprise-path-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const realResources = join(root, "real", "resources");
  await mkdir(realResources, { recursive: true });
  await writeFile(join(realResources, "app.asar"), "asar");
  await assert.doesNotReject(
    assertPathChainWithoutSymlinks(root, join(realResources, "app.asar"))
  );

  const linkedPackage = join(root, "linked-package");
  await symlink(
    join(root, "real"),
    linkedPackage,
    process.platform === "win32" ? "junction" : "dir"
  );
  await assert.rejects(
    assertPathChainWithoutSymlinks(
      root,
      join(linkedPackage, "resources", "app.asar")
    ),
    /contains a symlink/u
  );
});

test("Enterprise critical package paths stay below the dist root", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tutti-enterprise-root-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await assert.rejects(
    assertPathChainWithoutSymlinks(root, root),
    /must be a child/u
  );
  await assert.rejects(
    assertPathChainWithoutSymlinks(root, join(root, "..", "outside")),
    /must be a child/u
  );
});

test("Enterprise Linux layout requires exact executable x86-64 artifacts", async (t) => {
  const fixture = await createEnterpriseLinuxLayoutFixture(t);
  const layout = await resolveEnterpriseLinuxPackageLayout({
    distDirectory: fixture.distDirectory,
    expectedVersion: fixture.version
  });
  const platformChecks = await validateEnterpriseLinuxPackage(layout);

  assert.equal(layout.appImagePath, fixture.appImagePath);
  assert.equal(layout.asarPath, fixture.asarPath);
  assert.equal(layout.executablePath, fixture.executablePath);
  assert.equal(Object.isFrozen(layout), true);
  assert.equal(Object.isFrozen(layout.criticalPaths), true);
  assert.deepEqual(platformChecks, {
    appImageElf: {
      architecture: "x86_64",
      class: "ELF64",
      endianness: "little",
      type: "shared-object"
    },
    executableElf: {
      architecture: "x86_64",
      class: "ELF64",
      endianness: "little",
      type: "shared-object"
    }
  });
});

test("Enterprise Linux layout rejects missing, malformed, and non-executable artifacts", async (t) => {
  const missing = await createEnterpriseLinuxLayoutFixture(t, {
    appImage: "missing"
  });
  await assert.rejects(
    resolveEnterpriseLinuxPackageLayout({
      distDirectory: missing.distDirectory,
      expectedVersion: missing.version
    }),
    /Expected one Enterprise Linux AppImage/u
  );

  for (const options of [
    { appImage: "malformed" },
    { executable: "malformed" },
    { appImageExecutable: false },
    { executableExecutable: false }
  ]) {
    const fixture = await createEnterpriseLinuxLayoutFixture(t, options);
    const layout = await resolveEnterpriseLinuxPackageLayout({
      distDirectory: fixture.distDirectory,
      expectedVersion: fixture.version
    });
    await assert.rejects(
      validateEnterpriseLinuxPackage(layout),
      /(?:ELF64 little-endian x86-64 image|must be executable)/u
    );
  }
});

test("Enterprise desktop package verifier routes Linux through ELF checks", async (t) => {
  const fixture = await createEnterpriseLinuxLayoutFixture(t, {
    appImage: "malformed"
  });
  await assert.rejects(
    validateEnterpriseDesktopPackageLayout({
      architecture: "x64",
      distDirectory: fixture.distDirectory,
      expectedVersion: fixture.version,
      platform: "linux"
    }),
    /Enterprise Linux AppImage must be an ELF64 little-endian x86-64 image/u
  );
});

test("Enterprise desktop package verifier accepts the complete Linux layout", async (t) => {
  const fixture = await createEnterpriseLinuxLayoutFixture(t, {
    fuseWire: true
  });
  const asarFixture = await createEnterpriseAsarFixture(t, {
    version: fixture.version
  });
  await copyFile(asarFixture.asarPath, fixture.asarPath);

  const result = await validateEnterpriseDesktopPackageLayout({
    architecture: "x64",
    distDirectory: fixture.distDirectory,
    expectedVersion: fixture.version,
    platform: "linux"
  });

  assert.equal(result.platform, "linux");
  assert.equal(result.architecture, "x64");
  assert.equal(result.asar.forbiddenServiceCredentialMarkersAbsent, true);
  assert.equal(result.asar.rendererInlineScriptsAbsent, true);
  assert.equal(result.fuses.version, "1");
  assert.equal(result.fuses.verified, 6);
  assert.equal(result.platformChecks.appImageElf.architecture, "x86_64");
  assert.equal(result.platformChecks.executableElf.architecture, "x86_64");
});

test("Enterprise macOS executable evidence fails closed", () => {
  assert.deepEqual(
    validateMacExecutableArchitectures("universal", "x86_64 arm64\n"),
    ["arm64", "x86_64"]
  );
  assert.throws(
    () => validateMacExecutableArchitectures("arm64", "x86_64\n"),
    /architectures do not match/u
  );
  assert.equal(
    validateMacHardenedRuntime("flags=0x10002(adhoc,runtime)"),
    true
  );
  assert.throws(
    () => validateMacHardenedRuntime("flags=0x2(adhoc)"),
    /hardened runtime/u
  );

  const runtimeEntitlements = `
[Dict]
  [Key] com.apple.security.cs.allow-jit
  [Value]
    [Bool] true
  [Key] com.apple.security.cs.allow-unsigned-executable-memory
  [Value]
    [Bool] true
`;
  assert.equal(validateMacEntitlementDetails(runtimeEntitlements), true);
  assert.equal(
    validateMacEntitlementDetails("Executable=framework", false),
    true
  );
  assert.throws(
    () => validateMacEntitlementDetails("Executable=helper"),
    /missing required entitlement/u
  );
  assert.throws(
    () =>
      validateMacEntitlementDetails(
        `${runtimeEntitlements}\n[Key] com.apple.security.get-task-allow\n[Value]\n[Bool] true`
      ),
    /forbidden entitlement/u
  );
});

test("Enterprise Windows layout rejects an unsupported installer PE architecture", async (t) => {
  const { distDirectory } = await createEnterpriseWindowsPEBoundaryFixture(t, {
    elevate: createPE("i386", "PE32"),
    installer: createPE("arm64", "PE32+")
  });

  await assert.rejects(
    validateEnterpriseDesktopPackageLayout({
      architecture: "x64",
      distDirectory,
      expectedVersion: "1.2.3",
      platform: "win32"
    }),
    /Enterprise Windows installer is not a supported/u
  );
});

test("Enterprise Windows layout rejects a non-PE elevate helper", async (t) => {
  const { distDirectory } = await createEnterpriseWindowsPEBoundaryFixture(t, {
    elevate: "not-a-pe",
    installer: createPE("i386", "PE32")
  });

  await assert.rejects(
    validateEnterpriseDesktopPackageLayout({
      architecture: "x64",
      distDirectory,
      expectedVersion: "1.2.3",
      platform: "win32"
    }),
    /Enterprise Windows elevate helper/u
  );
});

test("Enterprise Windows layout exports exact Authenticode artifact paths", async (t) => {
  const fixture = await createEnterpriseWindowsLayoutFixture(t);
  const layout = await resolveEnterpriseWindowsPackageLayout({
    distDirectory: fixture.distDirectory,
    expectedVersion: fixture.version
  });

  assert.equal(layout.elevateExecutablePath, fixture.elevateExecutablePath);
  assert.deepEqual(layout.authenticodePaths, {
    elevate: fixture.elevateExecutablePath,
    installer: fixture.installerPath,
    main: fixture.executablePath
  });
  assert.equal(Object.isFrozen(layout), true);
  assert.equal(Object.isFrozen(layout.authenticodePaths), true);
  assert.equal(Object.isFrozen(layout.criticalPaths), true);
  assert.equal(
    layout.criticalPaths.includes(fixture.elevateExecutablePath),
    true
  );
});

test("Enterprise Windows layout requires the elevate helper", async (t) => {
  const fixture = await createEnterpriseWindowsLayoutFixture(t, {
    elevate: "missing"
  });
  await assert.rejects(
    resolveEnterpriseWindowsPackageLayout({
      distDirectory: fixture.distDirectory,
      expectedVersion: fixture.version
    }),
    (error) => error?.code === "ENOENT"
  );
});

test("Enterprise Windows layout rejects an empty elevate helper", async (t) => {
  const fixture = await createEnterpriseWindowsLayoutFixture(t, {
    elevate: "empty"
  });
  await assert.rejects(
    resolveEnterpriseWindowsPackageLayout({
      distDirectory: fixture.distDirectory,
      expectedVersion: fixture.version
    }),
    /elevate helper must be a non-empty regular file/u
  );
});

test("Enterprise Windows layout rejects a symlinked elevate helper", async (t) => {
  const fixture = await createEnterpriseWindowsLayoutFixture(t, {
    elevate: "symlink"
  });
  await assert.rejects(
    resolveEnterpriseWindowsPackageLayout({
      distDirectory: fixture.distDirectory,
      expectedVersion: fixture.version
    }),
    /contains a symlink/u
  );
});

async function createEnterpriseAsarFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "tutti-enterprise-asar-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, "source");
  const asarPath = join(root, "app.asar");
  const version = options.version ?? "1.2.3-test.1";
  const files = {
    "out-enterprise/main/index.js":
      options.enterpriseMain ??
      'const markers = ["Enterprise crash reporting is disabled.", "tutti-enterprise-crash-", "crashDumps"]; installEnterpriseCrashDataPolicy({}); startEnterpriseDesktopProductFromModule({});',
    "out-enterprise/preload/remote.cjs":
      options.remotePreload ?? "module.exports = {};",
    "out-enterprise/preload/remote-preview.cjs":
      options.remotePreviewPreload ?? "module.exports = {};",
    "out-enterprise/renderer/index.html":
      options.rendererHtml ?? "<!doctype html>",
    "package.json": JSON.stringify({
      description: "Tutti Enterprise Remote desktop shell.",
      main: "./out-enterprise/main/index.js",
      name: "tutti-enterprise-desktop",
      private: true,
      productName: "Tutti Enterprise",
      version
    }),
    ...(options.extraFiles ?? {})
  };
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(source, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await createPackage(source, asarPath);
  return { asarPath, version };
}

async function createEnterpriseWindowsLayoutFixture(t, options = {}) {
  const distDirectory = await mkdtemp(
    join(tmpdir(), "tutti-enterprise-windows-layout-")
  );
  t.after(() => rm(distDirectory, { force: true, recursive: true }));
  const version = "1.2.3";
  const packageRoot = join(distDirectory, "win-unpacked");
  const resourcesDirectory = join(packageRoot, "resources");
  const executablePath = join(packageRoot, "TuttiEnterprise.exe");
  const elevateExecutablePath = join(resourcesDirectory, "elevate.exe");
  const installerPath = join(
    distDirectory,
    `Tutti-Enterprise-${version}-win-x64.exe`
  );
  await mkdir(resourcesDirectory, { recursive: true });
  await Promise.all([
    writeFile(executablePath, "main"),
    writeFile(join(resourcesDirectory, "app.asar"), "asar"),
    writeFile(installerPath, "installer"),
    writeFile(`${installerPath}.blockmap`, "blockmap")
  ]);
  if (options.elevate === "symlink") {
    const target = join(distDirectory, "real-elevate");
    if (process.platform === "win32") {
      await mkdir(target);
      await symlink(target, elevateExecutablePath, "junction");
    } else {
      await writeFile(target, "elevate");
      await symlink(target, elevateExecutablePath, "file");
    }
  } else if (options.elevate !== "missing") {
    await writeFile(
      elevateExecutablePath,
      options.elevate === "empty" ? "" : "elevate"
    );
  }
  return {
    distDirectory,
    elevateExecutablePath,
    executablePath,
    installerPath,
    version
  };
}

async function createEnterpriseLinuxLayoutFixture(t, options = {}) {
  const distDirectory = await mkdtemp(
    join(tmpdir(), "tutti-enterprise-linux-layout-")
  );
  t.after(() => rm(distDirectory, { force: true, recursive: true }));
  const version = "1.2.3";
  const packageRoot = join(distDirectory, "linux-unpacked");
  const resourcesDirectory = join(packageRoot, "resources");
  const executablePath = join(packageRoot, "TuttiEnterprise");
  const asarPath = join(resourcesDirectory, "app.asar");
  const appImagePath = join(
    distDirectory,
    `Tutti-Enterprise-${version}-linux-x86_64.AppImage`
  );
  await mkdir(resourcesDirectory, { recursive: true });
  await Promise.all([
    writeFile(
      executablePath,
      options.executable === "malformed"
        ? "not-an-elf"
        : createElf64X86_64Header({ fuseWire: options.fuseWire === true })
    ),
    writeFile(asarPath, "asar")
  ]);
  await chmod(
    executablePath,
    options.executableExecutable === false ? 0o644 : 0o755
  );
  if (options.appImage !== "missing") {
    await writeFile(
      appImagePath,
      options.appImage === "malformed"
        ? "not-an-elf"
        : createElf64X86_64Header()
    );
    await chmod(
      appImagePath,
      options.appImageExecutable === false ? 0o644 : 0o755
    );
  }
  return { appImagePath, asarPath, distDirectory, executablePath, version };
}

async function createEnterpriseWindowsPEBoundaryFixture(t, options) {
  const distDirectory = await mkdtemp(
    join(tmpdir(), "tutti-enterprise-windows-pe-")
  );
  t.after(() => rm(distDirectory, { force: true, recursive: true }));
  const resourcesDirectory = join(distDirectory, "win-unpacked", "resources");
  await mkdir(resourcesDirectory, { recursive: true });
  const installerPath = join(
    distDirectory,
    "Tutti-Enterprise-1.2.3-win-x64.exe"
  );
  await Promise.all([
    writeFile(
      join(distDirectory, "win-unpacked", "TuttiEnterprise.exe"),
      createPE("amd64", "PE32+")
    ),
    writeFile(join(resourcesDirectory, "app.asar"), "asar"),
    writeFile(join(resourcesDirectory, "elevate.exe"), options.elevate),
    writeFile(installerPath, options.installer),
    writeFile(`${installerPath}.blockmap`, "blockmap")
  ]);
  return { distDirectory };
}

function createPE(architecture, format) {
  const buffer = Buffer.alloc(512);
  buffer.write("MZ", 0, "binary");
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write("PE\0\0", 0x80, "binary");
  const machines = { amd64: 0x8664, arm64: 0xaa64, i386: 0x014c };
  buffer.writeUInt16LE(machines[architecture], 0x84);
  buffer.writeUInt16LE(0xf0, 0x94);
  buffer.writeUInt16LE(format === "PE32+" ? 0x20b : 0x10b, 0x98);
  return buffer;
}

function createElf64X86_64Header({ fuseWire = false } = {}) {
  const header = Buffer.alloc(20);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(header);
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(62, 18);
  if (!fuseWire) {
    return header;
  }
  return Buffer.concat([
    header,
    Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii"),
    Buffer.from([1, 8, 48, 49, 48, 48, 49, 49, 48, 48])
  ]);
}
