import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  buildEnterpriseWindowsPowerShellChildEnvironment,
  enterpriseWindowsAuthenticodeEvidenceSchemaVersion,
  enterpriseWindowsAuthenticodeEvidenceScope,
  validateEnterpriseWindowsAuthenticodeEnvironment,
  validateEnterpriseWindowsAuthenticodeEvidence
} from "../../apps/desktop/scripts/verify-enterprise-windows-authenticode.mjs";

const execFileAsync = promisify(execFile);
const signerThumbprint = "A1B2C3D4E5F60718293A4B5C6D7E8F9012345678";
const signerSubject = "CN=Tutti Enterprise Signing Fixture, O=Tutti Test";

test("Enterprise Windows signing environment accepts only canonical native inputs and redacts them", async (t) => {
  const fixture = await createCertificateFixture(t);
  const environment = createSigningEnvironment(fixture.certificatePath);
  const result = await validateEnterpriseWindowsAuthenticodeEnvironment({
    architecture: "x64",
    environment,
    platform: "win32"
  });

  assert.deepEqual(result, {
    architecture: "x64",
    certificateSource: "local-pfx",
    ready: true,
    schemaVersion: enterpriseWindowsAuthenticodeEvidenceSchemaVersion,
    scope: `${enterpriseWindowsAuthenticodeEvidenceScope}-environment`
  });
  const serialized = JSON.stringify(result);
  for (const secret of [
    fixture.certificatePath,
    environment.WIN_CSC_KEY_PASSWORD,
    signerThumbprint,
    signerSubject
  ]) {
    assert.equal(serialized.includes(secret), false);
  }
});

test("Enterprise Windows signing environment is native win32/x64 only", async (t) => {
  const fixture = await createCertificateFixture(t);
  const environment = createSigningEnvironment(fixture.certificatePath);
  for (const runtime of [
    { architecture: "arm64", platform: "win32" },
    { architecture: "x64", platform: "darwin" },
    { architecture: "x64", platform: "linux" }
  ]) {
    await assert.rejects(
      validateEnterpriseWindowsAuthenticodeEnvironment({
        ...runtime,
        environment
      }),
      /requires native win32\/x64/u
    );
  }
});

test("Enterprise Windows signing environment rejects unsafe certificate sources", async (t) => {
  const fixture = await createCertificateFixture(t);
  const linkedCertificate = join(
    dirname(fixture.certificatePath),
    "linked.pfx"
  );
  await symlink(fixture.certificatePath, linkedCertificate, "file");
  const wrongExtension = join(dirname(fixture.certificatePath), "signer.pem");
  await writeFile(wrongExtension, "not-a-certificate");

  for (const certificatePath of [
    "relative.pfx",
    wrongExtension,
    linkedCertificate,
    `file://${fixture.certificatePath}`
  ]) {
    const environment = createSigningEnvironment(certificatePath);
    await assert.rejects(
      validateEnterpriseWindowsAuthenticodeEnvironment({
        architecture: "x64",
        environment,
        platform: "win32"
      }),
      /canonical local file|without links/u
    );
  }
});

test("Enterprise Windows signing environment validates password and fixed signer identity", async (t) => {
  const fixture = await createCertificateFixture(t);
  const base = createSigningEnvironment(fixture.certificatePath);
  const invalidEnvironments = [
    { ...base, WIN_CSC_KEY_PASSWORD: "" },
    { ...base, WIN_CSC_KEY_PASSWORD: " \t " },
    { ...base, WIN_CSC_KEY_PASSWORD: " password-with-padding " },
    { ...base, WIN_CSC_KEY_PASSWORD: `password\0suffix` },
    {
      ...base,
      TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1: signerThumbprint.toLowerCase()
    },
    { ...base, TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1: "A".repeat(39) },
    { ...base, TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT: "" },
    { ...base, TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT: " CN=leading-space" },
    { ...base, TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT: "CN=line\nbreak" },
    { ...base, TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT: "S".repeat(513) }
  ];

  for (const environment of invalidEnvironments) {
    await assert.rejects(
      validateEnterpriseWindowsAuthenticodeEnvironment({
        architecture: "x64",
        environment,
        platform: "win32"
      })
    );
  }
});

test("Enterprise Windows Authenticode evidence validates all three signed artifacts and returns redacted proof", () => {
  const evidence = createValidEvidence();
  const result = validateEnterpriseWindowsAuthenticodeEvidence(evidence, {
    signerSubject,
    signerThumbprint
  });

  assert.deepEqual(result, {
    artifactCount: 3,
    artifacts: ["main", "elevate", "installer"],
    schemaVersion: enterpriseWindowsAuthenticodeEvidenceSchemaVersion,
    scope: enterpriseWindowsAuthenticodeEvidenceScope,
    verified: true
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(signerSubject), false);
  assert.equal(serialized.includes(signerThumbprint), false);
});

test("Enterprise Windows Authenticode evidence rejects malformed and oversized input", () => {
  for (const evidence of [
    "{",
    "x".repeat(64 * 1024 + 1),
    null,
    [],
    { schemaVersion: 1 }
  ]) {
    assert.throws(() =>
      validateEnterpriseWindowsAuthenticodeEvidence(evidence, {
        signerSubject,
        signerThumbprint
      })
    );
  }
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(
    () =>
      validateEnterpriseWindowsAuthenticodeEvidence(cyclic, {
        signerSubject,
        signerThumbprint
      }),
    /malformed/u
  );
  const behaviorBearingEvidence = {
    toJSON: () => createValidEvidence()
  };
  assert.throws(
    () =>
      validateEnterpriseWindowsAuthenticodeEvidence(behaviorBearingEvidence, {
        signerSubject,
        signerThumbprint
      }),
    /malformed/u
  );
});

test("Enterprise Windows Authenticode evidence requires the exact schema and artifact set", () => {
  const variants = [];
  variants.push({ ...createValidEvidence(), schemaVersion: 2 });
  variants.push({ ...createValidEvidence(), scope: "unexpected" });
  variants.push({ ...createValidEvidence(), unexpected: true });
  variants.push({
    ...createValidEvidence(),
    artifacts: createValidEvidence().artifacts.slice(0, 2)
  });
  variants.push({
    ...createValidEvidence(),
    artifacts: [
      createArtifactEvidence("main"),
      createArtifactEvidence("main"),
      createArtifactEvidence("installer")
    ]
  });
  variants.push({
    ...createValidEvidence(),
    artifacts: [
      createArtifactEvidence("main"),
      createArtifactEvidence("elevate"),
      createArtifactEvidence("unexpected")
    ]
  });
  const artifactWithExtraField = createArtifactEvidence("main");
  artifactWithExtraField.path = "C:\\sensitive\\main.exe";
  variants.push({
    ...createValidEvidence(),
    artifacts: [
      artifactWithExtraField,
      createArtifactEvidence("elevate"),
      createArtifactEvidence("installer")
    ]
  });

  for (const evidence of variants) {
    assert.throws(() =>
      validateEnterpriseWindowsAuthenticodeEvidence(evidence, {
        signerSubject,
        signerThumbprint
      })
    );
  }
});

test("Enterprise Windows Authenticode evidence fails closed on every trust predicate", () => {
  const mutations = [
    ["status", "NotSigned"],
    ["signatureType", "Catalog"],
    ["signerThumbprint", "F".repeat(40)],
    ["signerSubject", "CN=Unexpected"],
    ["signerHasCodeSigningEku", false],
    ["signerChainBuilt", false],
    ["signerChainStatusCount", 1],
    ["timestampCertificatePresent", false],
    ["timestampHasTimeStampingEku", false],
    ["timestampChainBuilt", false],
    ["timestampChainStatusCount", 1]
  ];

  for (const [field, value] of mutations) {
    const evidence = createValidEvidence();
    evidence.artifacts[1][field] = value;
    assert.throws(() =>
      validateEnterpriseWindowsAuthenticodeEvidence(evidence, {
        signerSubject,
        signerThumbprint
      })
    );
  }
});

test("Enterprise Windows Authenticode evidence failures never echo certificate identity", () => {
  const evidence = createValidEvidence();
  const certificateCanaries = ["CN=untrusted-subject-canary", "F".repeat(40)];
  evidence.artifacts[0].signerSubject = certificateCanaries[0];
  evidence.artifacts[0].signerThumbprint = certificateCanaries[1];

  assert.throws(
    () =>
      validateEnterpriseWindowsAuthenticodeEvidence(evidence, {
        signerSubject,
        signerThumbprint
      }),
    (error) => {
      for (const canary of certificateCanaries) {
        assert.equal(error.message.includes(canary), false);
      }
      return true;
    }
  );
});

test("Enterprise Windows Authenticode PowerShell reader uses LiteralPath, EKUs, and clean X509 chains", async () => {
  const source = await readFile(
    new URL(
      "../../apps/desktop/scripts/read-enterprise-windows-authenticode.ps1",
      import.meta.url
    ),
    "utf8"
  );
  assert.match(
    source,
    /Microsoft\.PowerShell\.Security\\Get-AuthenticodeSignature -LiteralPath \$artifactPath/u
  );
  assert.match(
    source,
    /Microsoft\.PowerShell\.Management\\Test-Path -LiteralPath \$artifactPath/u
  );
  assert.match(source, /Microsoft\.PowerShell\.Core\\Import-Module/u);
  assert.match(source, /\$PSModuleAutoLoadingPreference = "None"/u);
  assert.match(source, /System32", "WindowsPowerShell", "v1\.0", "Modules"/u);
  assert.match(source, /X509Chain/u);
  assert.match(source, /X509RevocationMode\]::Online/u);
  assert.match(source, /1\.3\.6\.1\.5\.5\.7\.3\.3/u);
  assert.match(source, /1\.3\.6\.1\.5\.5\.7\.3\.8/u);
  assert.match(source, /TimeStamperCertificate/u);
  assert.doesNotMatch(source, /Write\([^\n]*\$artifactPath/u);
});

test("Enterprise Windows Authenticode collector uses a minimal trusted PowerShell environment", async () => {
  const credentialCanaries = Object.fromEntries(
    [
      "DEBUG",
      "NODE_DEBUG",
      "RUST_LOG",
      "PATH",
      "PSModulePath",
      "WIN_CSC_KEY_PASSWORD",
      "WIN_CSC_LINK",
      "CSC_KEY_PASSWORD",
      "CSC_LINK",
      "CSC_NAME",
      "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1",
      "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT"
    ].map((name) => [name, `${name}-canary`])
  );
  const artifacts = {
    elevate: "C:\\artifacts\\elevate.exe",
    installer: "C:\\artifacts\\installer.exe",
    main: "C:\\artifacts\\main.exe"
  };
  const childEnvironment = buildEnterpriseWindowsPowerShellChildEnvironment({
    artifacts,
    environment: {
      ...credentialCanaries,
      TEMP: "C:\\trusted-temp",
      USERPROFILE: "C:\\Users\\builder"
    },
    systemRoot: "C:\\Windows"
  });

  assert.equal(childEnvironment.SystemRoot, "C:\\Windows");
  assert.equal(
    childEnvironment.PATH,
    "C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0"
  );
  assert.equal(
    childEnvironment.PSModulePath,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules"
  );
  assert.equal(childEnvironment.TEMP, "C:\\trusted-temp");
  assert.equal(childEnvironment.USERPROFILE, "C:\\Users\\builder");
  assert.equal(
    childEnvironment.TUTTI_ENTERPRISE_WINDOWS_AUTHENTICODE_MAIN,
    artifacts.main
  );
  for (const name of [
    "DEBUG",
    "NODE_DEBUG",
    "RUST_LOG",
    "WIN_CSC_KEY_PASSWORD",
    "WIN_CSC_LINK",
    "CSC_KEY_PASSWORD",
    "CSC_LINK",
    "CSC_NAME",
    "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1",
    "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT"
  ]) {
    assert.equal(Object.hasOwn(childEnvironment, name), false);
  }
  const source = await readFile(
    new URL(
      "../../apps/desktop/scripts/verify-enterprise-windows-authenticode.mjs",
      import.meta.url
    ),
    "utf8"
  );
  assert.match(source, /resolveTrustedPowerShellRuntime/u);
  assert.match(source, /evidenceCollectionTimeoutMs = 150_000/u);
  assert.doesNotMatch(source, /execFileAsync\(\s*"powershell\.exe"/u);
});

test("Enterprise Windows Authenticode CLI emits only a fixed sanitized failure", async () => {
  const scriptPath = fileURLToPath(
    new URL(
      "../../apps/desktop/scripts/verify-enterprise-windows-authenticode.mjs",
      import.meta.url
    )
  );
  const canaries = [
    "password-canary-cli",
    "C:\\certificate-canary\\signer.pfx",
    "CN=subject-canary-cli",
    "ABCDEF0123456789ABCDEF0123456789ABCDEF01"
  ];
  await assert.rejects(
    execFileAsync(
      process.execPath,
      [scriptPath, "--validate-environment", "--arch", "x64"],
      {
        env: {
          ...process.env,
          TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1: canaries[3],
          TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT: canaries[2],
          WIN_CSC_KEY_PASSWORD: canaries[0],
          WIN_CSC_LINK: canaries[1]
        }
      }
    ),
    (error) => {
      assert.equal(
        error.stderr,
        "[enterprise-windows-authenticode] verification failed.\n"
      );
      for (const canary of canaries) {
        assert.equal(error.stderr.includes(canary), false);
        assert.equal(error.stdout.includes(canary), false);
      }
      return true;
    }
  );
});

async function createCertificateFixture(t) {
  const temporaryRoot = await realpath(
    await mkdtemp(join(tmpdir(), "tutti-enterprise-authenticode-"))
  );
  t.after(() => rm(temporaryRoot, { force: true, recursive: true }));
  const certificatePath = join(temporaryRoot, "signer.pfx");
  await writeFile(certificatePath, "test-certificate-container");
  assert.equal(await realpath(certificatePath), certificatePath);
  return { certificatePath };
}

function createSigningEnvironment(certificatePath) {
  return {
    TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1: signerThumbprint,
    TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT: signerSubject,
    WIN_CSC_KEY_PASSWORD: "password-canary-fixture",
    WIN_CSC_LINK: certificatePath
  };
}

function createValidEvidence() {
  return {
    artifacts: [
      createArtifactEvidence("main"),
      createArtifactEvidence("elevate"),
      createArtifactEvidence("installer")
    ],
    schemaVersion: enterpriseWindowsAuthenticodeEvidenceSchemaVersion,
    scope: enterpriseWindowsAuthenticodeEvidenceScope
  };
}

function createArtifactEvidence(role) {
  return {
    role,
    signatureType: "Authenticode",
    signerChainBuilt: true,
    signerChainStatusCount: 0,
    signerHasCodeSigningEku: true,
    signerSubject,
    signerThumbprint,
    status: "Valid",
    timestampCertificatePresent: true,
    timestampChainBuilt: true,
    timestampChainStatusCount: 0,
    timestampHasTimeStampingEku: true
  };
}
