#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseAllDocuments } from "yaml";

const directory = dirname(fileURLToPath(import.meta.url));
const manifestPath = resolve(directory, "assignment-development-smoke.yaml");
const versionsPath = resolve(directory, "versions.env");

export async function verifyKubeVirtDevelopmentManifest(options = {}) {
  const manifestText =
    options.manifestText ?? (await readFile(manifestPath, "utf8"));
  const versionsText =
    options.versionsText ?? (await readFile(versionsPath, "utf8"));
  const documents = parseAllDocuments(manifestText).map((document) => {
    if (document.errors.length > 0) {
      throw new Error("KubeVirt assignment manifest is invalid YAML.");
    }
    return document.toJSON();
  });
  const expectedImage = /^KUBEVIRT_CONTAINER_DISK=(\S+)$/mu.exec(
    versionsText
  )?.[1];
  requireCondition(
    /^quay\.io\/kubevirt\/[A-Za-z0-9._/-]+@sha256:[a-f0-9]{64}$/u.test(
      expectedImage ?? ""
    ),
    "The KubeVirt container disk pin is invalid."
  );
  requireCondition(documents.length === 7, "Unexpected manifest document set.");

  const namespace = requireResource(documents, "Namespace", undefined);
  requireCondition(
    namespace.metadata?.annotations?.["tutti.singularity-x.ai/profile"] ===
      "development-emulation",
    "The namespace must identify its development emulation profile."
  );
  requireCondition(
    namespace.metadata?.annotations?.[
      "tutti.singularity-x.ai/isolation-evidence"
    ] === "development-emulation-only",
    "The namespace must not claim production isolation evidence."
  );

  const serviceAccount = requireResource(
    documents,
    "ServiceAccount",
    "default"
  );
  requireCondition(
    serviceAccount.automountServiceAccountToken === false,
    "The assignment namespace must disable service-account token mounts."
  );

  const networkPolicy = requireResource(
    documents,
    "NetworkPolicy",
    "default-deny"
  );
  requireCondition(
    networkPolicy.spec?.podSelector &&
      Object.keys(networkPolicy.spec.podSelector).length === 0 &&
      sameStrings(networkPolicy.spec.policyTypes, ["Egress", "Ingress"]) &&
      networkPolicy.spec.ingress === undefined &&
      networkPolicy.spec.egress === undefined,
    "The assignment namespace must default-deny ingress and egress."
  );

  const cpuHook = requireResource(
    documents,
    "ConfigMap",
    "arm64-emulation-cpu-hook"
  );
  const cpuHookScript = cpuHook.data?.["onDefineDomain.py"];
  requireCondition(
    cpuHook.metadata?.annotations?.["tutti.singularity-x.ai/profile"] ===
      "development-emulation" &&
      typeof cpuHookScript === "string" &&
      cpuHookScript.includes("xml.etree.ElementTree") &&
      cpuHookScript.includes('cpu.set("mode", "custom")') &&
      cpuHookScript.includes('model.text = "max"') &&
      !/subprocess|os\.system|\beval\(|\bexec\(/u.test(cpuHookScript),
    "The Arm64 emulation CPU hook must use a bounded structured XML transform."
  );

  const claims = documents.filter(
    (document) => document.kind === "PersistentVolumeClaim"
  );
  requireCondition(
    claims.length === 2,
    "Exactly two assignment RWO claims are required."
  );
  requireCondition(
    claims.every((claim) =>
      sameStrings(claim.spec?.accessModes, ["ReadWriteOnce"])
    ),
    "Assignment state and workspace claims must be ReadWriteOnce."
  );
  requireCondition(
    sameStrings(
      claims.map(
        (claim) =>
          claim.metadata?.labels?.["tutti.singularity-x.ai/storage-role"]
      ),
      ["state", "workspace"]
    ),
    "Assignment claims must have distinct state and workspace roles."
  );

  const virtualMachine = requireResource(
    documents,
    "VirtualMachine",
    "assignment-local-demo"
  );
  const specification = virtualMachine.spec?.template?.spec;
  const devices = specification?.domain?.devices;
  const hookAnnotation =
    virtualMachine.spec?.template?.metadata?.annotations?.[
      "hooks.kubevirt.io/hookSidecars"
    ];
  requireCondition(
    virtualMachine.spec?.runStrategy === "Halted",
    "The checked-in assignment VM must start halted."
  );
  requireCondition(
    specification?.architecture === "arm64" &&
      specification?.domain?.machine?.type === "virt" &&
      specification?.domain?.firmware?.bootloader?.efi?.secureBoot === false,
    "The development VM must use the supported Arm64 machine and firmware shape."
  );
  let hookConfiguration;
  try {
    hookConfiguration = JSON.parse(hookAnnotation);
  } catch {
    hookConfiguration = undefined;
  }
  requireCondition(
    Array.isArray(hookConfiguration) &&
      hookConfiguration.length === 1 &&
      sameStrings(hookConfiguration[0]?.args, ["--version", "v1alpha2"]) &&
      hookConfiguration[0]?.configMap?.name === "arm64-emulation-cpu-hook" &&
      hookConfiguration[0]?.configMap?.key === "onDefineDomain.py" &&
      hookConfiguration[0]?.configMap?.hookPath === "/usr/bin/onDefineDomain" &&
      hookConfiguration[0]?.image === undefined,
    "The development VM must use only the release-coupled CPU hook sidecar."
  );
  requireCondition(
    devices?.autoattachPodInterface === false &&
      devices?.autoattachGraphicsDevice === false &&
      devices?.autoattachSerialConsole === true,
    "The development VM must have no pod network or graphics surface."
  );
  requireCondition(
    specification?.domain?.resources?.requests?.cpu === "1" &&
      specification?.domain?.resources?.limits?.cpu === "2" &&
      specification?.domain?.resources?.requests?.memory === "512Mi" &&
      specification?.domain?.resources?.limits?.memory === "1Gi",
    "The development VM must have bounded CPU and memory."
  );
  const volumes = specification?.volumes;
  requireCondition(
    Array.isArray(volumes),
    "Assignment VM volumes are missing."
  );
  const root = volumes.find((volume) => volume.name === "root");
  requireCondition(
    root?.containerDisk?.image === expectedImage,
    "The assignment VM container disk must match the digest pin."
  );
  requireCondition(
    volumes.some(
      (volume) =>
        volume.name === "state" &&
        volume.persistentVolumeClaim?.claimName === "assignment-state"
    ) &&
      volumes.some(
        (volume) =>
          volume.name === "workspace" &&
          volume.persistentVolumeClaim?.claimName === "assignment-workspace"
      ),
    "The assignment VM must attach both RWO claims."
  );
  const cloudInit = volumes.find((volume) => volume.name === "cloud-init")
    ?.cloudInitNoCloud?.userData;
  requireCondition(
    typeof cloudInit === "string" &&
      cloudInit.includes("TUTTI_KUBEVIRT_GUEST_READY") &&
      !/password|authorized_keys|token|secret/iu.test(cloudInit),
    "Cloud-init must contain only non-secret smoke evidence."
  );
  requireCondition(
    !manifestText.includes("hostPath:") &&
      !manifestText.includes("serviceAccount:") &&
      !manifestText.includes("latest"),
    "The assignment VM manifest contains a forbidden host or mutable-image seam."
  );

  return Object.freeze({
    assignmentId: "assignment-local-demo",
    claims: 2,
    containerDisk: expectedImage,
    cpuCompatibilityHook: true,
    emulation: true,
    status: "ok"
  });
}

function requireResource(documents, kind, name) {
  const matches = documents.filter(
    (document) =>
      document?.kind === kind &&
      (name === undefined || document.metadata?.name === name)
  );
  requireCondition(
    matches.length === 1,
    `Expected exactly one ${kind} resource.`
  );
  return matches[0];
}

function sameStrings(actual, expected) {
  return (
    Array.isArray(actual) &&
    [...actual].sort().join("\0") === [...expected].sort().join("\0")
  );
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await verifyKubeVirtDevelopmentManifest();
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(
      `KubeVirt development manifest verification failed: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}
