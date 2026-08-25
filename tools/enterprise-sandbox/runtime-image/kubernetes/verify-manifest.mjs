#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseAllDocuments, parseDocument } from "yaml";

const directory = dirname(fileURLToPath(import.meta.url));
const runtimePath = resolve(directory, "runtime.yaml");
const kustomizationPath = resolve(directory, "kustomization.yaml");
const bootstrapPath = resolve(directory, "bootstrap.sh");
const expectedBaseDisk =
  "quay.io/containerdisks/ubuntu@sha256:56738e1ed88e62b3c9a5d70fbc2486931587c540fa34cc7427408453ca1e3101";

export async function verifyAssignmentRuntimeManifest(options = {}) {
  const [runtimeText, kustomizationText, bootstrapText] = await Promise.all([
    options.runtimeText ?? readFile(runtimePath, "utf8"),
    options.kustomizationText ?? readFile(kustomizationPath, "utf8"),
    options.bootstrapText ?? readFile(bootstrapPath, "utf8"),
  ]);
  const documents = parseDocuments(runtimeText);
  const kustomization = parseOne(kustomizationText, "Kustomization");
  requireCondition(documents.length === 14, "Unexpected runtime resource set.");

  verifyNamespace(documents);
  verifyServiceAccount(documents);
  verifyNetworkPolicies(documents);
  verifyStorage(documents);
  verifyArtifactServer(documents);
  verifyVirtualMachine(documents);
  verifyBootstrap(kustomization, bootstrapText);
  await verifyUnits(options.unitTexts);

  requireCondition(
    !runtimeText.includes("hostPath:") &&
      !runtimeText.includes("privileged: true") &&
      !runtimeText.includes("serviceAccountToken") &&
      !runtimeText.includes(":latest"),
    "Runtime manifest contains a forbidden host, credential, or mutable-image seam.",
  );

  return Object.freeze({
    assignmentId: "assignment-local-demo",
    namespace: "tutti-assignment-local-demo-runtime",
    networkPolicies: 5,
    profile: "development-emulation",
    rootlessDocker: true,
    runtimeServices: 5,
    status: "ok",
  });
}

function verifyNamespace(documents) {
  const namespace = requireResource(
    documents,
    "Namespace",
    "tutti-assignment-local-demo-runtime",
  );
  requireCondition(
    namespace.metadata?.annotations?.["tutti.singularity-x.ai/profile"] ===
      "development-emulation" &&
      namespace.metadata?.annotations?.[
        "tutti.singularity-x.ai/isolation-evidence"
      ] === "development-emulation-only",
    "Runtime namespace must be explicitly non-production emulation.",
  );
}

function verifyServiceAccount(documents) {
  const account = requireResource(documents, "ServiceAccount", "default");
  requireCondition(
    account.automountServiceAccountToken === false,
    "Runtime service-account token mounts must be disabled.",
  );
}

function verifyNetworkPolicies(documents) {
  const policies = documents.filter(
    (document) => document.kind === "NetworkPolicy",
  );
  requireCondition(
    policies.length === 5,
    "Exactly five network policies are required.",
  );
  const deny = requireResource(policies, "NetworkPolicy", "default-deny");
  requireCondition(
    Object.keys(deny.spec?.podSelector ?? {}).length === 0 &&
      sameStrings(deny.spec?.policyTypes, ["Egress", "Ingress"]) &&
      deny.spec?.ingress === undefined &&
      deny.spec?.egress === undefined,
    "Runtime namespace must default deny ingress and egress.",
  );

  const gateway = requireResource(
    policies,
    "NetworkPolicy",
    "allow-gateway-to-assignment-vm",
  );
  const gatewayRule = gateway.spec?.ingress?.[0];
  requireCondition(
    gatewayRule?.from?.[0]?.namespaceSelector?.matchLabels?.[
      "kubernetes.io/metadata.name"
    ] === "tutti-sandbox-v1" &&
      gatewayRule?.from?.[0]?.podSelector?.matchLabels?.[
        "app.kubernetes.io/name"
      ] === "gateway" &&
      sameNumbers(
        gatewayRule?.ports?.map((port) => port.port),
        [4545, 8082],
      ),
    "Only the reference Gateway may enter the Assignment VM service ports.",
  );

  const egress = requireResource(
    policies,
    "NetworkPolicy",
    "allow-assignment-vm-bootstrap-egress",
  );
  const publicRule = egress.spec?.egress?.find(
    (rule) => rule.to?.[0]?.ipBlock?.cidr === "0.0.0.0/0",
  );
  requireCondition(
    publicRule?.to?.[0]?.ipBlock?.except?.includes("10.0.0.0/8") &&
      publicRule.to[0].ipBlock.except.includes("100.64.0.0/10") &&
      publicRule.to[0].ipBlock.except.includes("169.254.0.0/16") &&
      publicRule.to[0].ipBlock.except.includes("192.168.0.0/16") &&
      sameNumbers(
        publicRule.ports?.map((port) => port.port),
        [80, 443, 9443],
      ),
    "Development bootstrap egress must exclude private, Tailscale, and metadata ranges.",
  );
  requireCondition(
    isAssignmentVMPodSelector(egress.spec?.podSelector?.matchLabels),
    "Assignment egress must select only the stable domain-owned VM labels.",
  );

  const artifactIngress = requireResource(
    policies,
    "NetworkPolicy",
    "allow-artifact-ingress-from-assignment-vm",
  );
  requireCondition(
    isAssignmentVMPodSelector(
      artifactIngress.spec?.ingress?.[0]?.from?.[0]?.podSelector?.matchLabels,
    ),
    "Artifact ingress must select only the stable domain-owned VM labels.",
  );
  requireCondition(
    isAssignmentVMPodSelector(gateway.spec?.podSelector?.matchLabels),
    "Gateway ingress must select only the stable domain-owned VM labels.",
  );

  const selfLlmProxy = requireResource(
    policies,
    "NetworkPolicy",
    "allow-assignment-vm-self-llm-proxy",
  );
  const selfIngress = selfLlmProxy.spec?.ingress?.[0];
  const selfEgress = selfLlmProxy.spec?.egress?.[0];
  requireCondition(
    isAssignmentVMPodSelector(selfLlmProxy.spec?.podSelector?.matchLabels) &&
      sameStrings(selfLlmProxy.spec?.policyTypes, ["Egress", "Ingress"]) &&
      isAssignmentVMPodSelector(
        selfIngress?.from?.[0]?.podSelector?.matchLabels,
      ) &&
      isAssignmentVMPodSelector(
        selfEgress?.to?.[0]?.podSelector?.matchLabels,
      ) &&
      sameNumbers(
        selfIngress?.ports?.map((port) => port.port),
        [8085],
      ) &&
      sameNumbers(
        selfEgress?.ports?.map((port) => port.port),
        [8085],
      ),
    "The LLM proxy Service port must be reachable only by the same Assignment VM Pod.",
  );
}

function verifyStorage(documents) {
  const claims = documents.filter(
    (document) => document.kind === "PersistentVolumeClaim",
  );
  requireCondition(
    claims.length === 2 &&
      claims.every((claim) =>
        sameStrings(claim.spec?.accessModes, ["ReadWriteOnce"]),
      ) &&
      sameStrings(
        claims.map(
          (claim) =>
            claim.metadata?.labels?.["tutti.singularity-x.ai/storage-role"],
        ),
        ["state", "workspace"],
      ),
    "State and workspace must use separate RWO claims.",
  );
}

function verifyArtifactServer(documents) {
  const deployment = requireResource(
    documents,
    "Deployment",
    "assignment-runtime-artifacts",
  );
  const container = deployment.spec?.template?.spec?.containers?.[0];
  requireCondition(
    deployment.spec?.replicas === 1 &&
      deployment.spec?.template?.spec?.automountServiceAccountToken === false &&
      container?.image === "tutti-assignment-runtime-artifacts:arm64-dev-v1" &&
      container?.imagePullPolicy === "Never" &&
      container?.securityContext?.runAsUser === 65534 &&
      container?.securityContext?.readOnlyRootFilesystem === true &&
      container?.securityContext?.allowPrivilegeEscalation === false,
    "Artifact server must be one bounded local-only non-root pod.",
  );
  const runtimeService = requireResource(
    documents,
    "Service",
    "assignment-runtime",
  );
  requireCondition(
    isAssignmentVMPodSelector(runtimeService.spec?.selector) &&
      sameNumbers(
        runtimeService.spec?.ports?.map((port) => port.port),
        [4173, 4545, 8082, 8085],
      ),
    "Runtime Service must select only the fixed Assignment VMI.",
  );
}

function isAssignmentVMPodSelector(labels) {
  return (
    labels?.["app.kubernetes.io/component"] === "assignment-vm" &&
    labels?.["tutti.singularity-x.ai/assignment"] === "assignment-local-demo" &&
    Object.keys(labels).length === 2
  );
}

function verifyVirtualMachine(documents) {
  const vm = requireResource(
    documents,
    "VirtualMachine",
    "assignment-local-demo-runtime",
  );
  const specification = vm.spec?.template?.spec;
  const devices = specification?.domain?.devices;
  const volumes = specification?.volumes ?? [];
  requireCondition(
    vm.spec?.runStrategy === "Halted" &&
      specification?.architecture === "arm64" &&
      specification?.domain?.machine?.type === "virt" &&
      specification?.domain?.resources?.requests?.cpu === "2" &&
      specification?.domain?.resources?.limits?.cpu === "4" &&
      specification?.domain?.resources?.requests?.memory === "4Gi" &&
      specification?.domain?.resources?.limits?.memory === "8Gi",
    "Checked-in Arm64 Assignment VM must be halted and resource bounded.",
  );
  requireCondition(
    devices?.autoattachPodInterface === false &&
      devices?.autoattachGraphicsDevice === false &&
      devices?.interfaces?.[0]?.masquerade !== undefined &&
      sameNumbers(
        devices.interfaces[0].ports?.map((port) => port.port),
        [4173, 4545, 8082, 8085, 8443],
      ) &&
      specification.networks?.[0]?.pod !== undefined,
    "Assignment VM must use only the explicit masquerade service interface.",
  );
  requireCondition(
    volumes.find((volume) => volume.name === "root")?.containerDisk?.image ===
      expectedBaseDisk &&
      volumes.find((volume) => volume.name === "bootstrap")?.configMap?.name ===
        "assignment-vm-bootstrap" &&
      volumes.find((volume) => volume.name === "identity")?.secret
        ?.secretName === "assignment-runtime-identity" &&
      volumes.find((volume) => volume.name === "runner-mtls")?.secret
        ?.secretName === "assignment-runner-mtls" &&
      volumes.find((volume) => volume.name === "state")?.persistentVolumeClaim
        ?.claimName === "assignment-state" &&
      volumes.find((volume) => volume.name === "workspace")
        ?.persistentVolumeClaim?.claimName === "assignment-workspace",
    "Assignment VM volumes do not match the reviewed artifact, identity, and RWO layout.",
  );
  const serials = Object.fromEntries(
    (devices?.disks ?? []).map((disk) => [disk.name, disk.serial]),
  );
  requireCondition(
    serials.bootstrap === "TUTTIBOOTSTRAP" &&
      serials.identity === "TUTTIIDENTITY" &&
      serials["runner-mtls"] === "TUTTIMTLS" &&
      serials.state === "TUTTISTATE" &&
      serials.workspace === "TUTTIWORKSPACE",
    "Guest disk serial identities drifted.",
  );
  const cloudInit = volumes.find((volume) => volume.name === "cloud-init")
    ?.cloudInitNoCloud?.userData;
  requireCondition(
    typeof cloudInit === "string" &&
      cloudInit.includes("uid: 2000") &&
      cloudInit.includes("- apparmor") &&
      cloudInit.includes("fuse-overlayfs") &&
      cloudInit.includes("/mnt/tutti-bootstrap/bootstrap.sh") &&
      !cloudInit.includes("kernel.apparmor_restrict_unprivileged_userns=0") &&
      !/fixture-(?:runner|tuttid)-token|BEGIN (?:RSA |EC )?PRIVATE KEY/iu.test(
        cloudInit,
      ),
    "Cloud-init must install rootless prerequisites without carrying credentials.",
  );
  verifyCloudInitBootstrap(cloudInit);
}

function verifyCloudInitBootstrap(cloudInit) {
  let document;
  try {
    document = parseDocument(cloudInit).toJSON();
  } catch {
    throw new Error("Cloud-init bootstrap YAML is invalid.");
  }
  const mountCommand = document?.runcmd?.find(
    (command) => Array.isArray(command) && command[0] === "mount",
  );
  requireCondition(
    Array.isArray(mountCommand) &&
      sameStrings(mountCommand, [
        "mount",
        "-o",
        "ro,nosuid,nodev,noexec",
        "/dev/disk/by-id/virtio-TUTTIBOOTSTRAP",
        "/mnt/tutti-bootstrap",
      ]),
    "Cloud-init must mount the read-only bootstrap disk with one bounded option argument.",
  );
}

function verifyBootstrap(kustomization, bootstrapText) {
  const generator = kustomization.configMapGenerator?.[0];
  requireCondition(
    kustomization.kind === "Kustomization" &&
      generator?.name === "assignment-vm-bootstrap" &&
      generator?.namespace === "tutti-assignment-local-demo-runtime" &&
      kustomization.generatorOptions?.disableNameSuffixHash === true &&
      Array.isArray(generator.files) &&
      generator.files.length === 10,
    "Bootstrap ConfigMap generator is incomplete or mutable.",
  );
  for (const required of [
    "sha256sum -c",
    "runtime-images-arm64.tar",
    "TUTTISTATE",
    "TUTTIWORKSPACE",
    "TUTTIIDENTITY",
    "TUTTIMTLS",
    "NEW_API_EXCHANGE_URL=https://tutti-sandbox-new-api-token-exchange.enterprise-llm-proxy.svc:8443",
    "LLM_PROXY_URL=http://assignment-runtime.tutti-assignment-local-demo-runtime.svc.cluster.local:8085",
    "new-api-exchange-runtime-session-id",
    "new-api-exchange-client-key.pem",
    "for port in 4545 8082 8085 8443 4173",
    "setfacl",
    "mapped_agent_uid=100999",
    "mapped_execution_uid=165531",
    "install_rootlesskit_apparmor_profile",
    '"${rootlesskit_path}" flags=(unconfined)',
    "apparmor_parser -r",
    "TUTTI_EXECUTION_IMAGE=alpine:3.22.1",
    "TUTTI_REFERENCE_LOCAL_IMAGE=1",
    "TUTTI_TERMINAL_IMAGE=docker:29-dind",
    "Delegate=cpu cpuset io memory pids",
    "loginctl enable-linger",
    "rootless_systemctl enable --now tutti-rootless-docker.service",
    "TUTTI_ASSIGNMENT_BOOTSTRAP",
    ">/dev/ttyS0 2>/dev/null",
    ">/dev/console 2>/dev/null",
  ]) {
    requireCondition(
      bootstrapText.includes(required),
      `Bootstrap is missing required invariant ${required}.`,
    );
  }
  requireCondition(
    !bootstrapText.includes("fixture-runner-token") &&
      !bootstrapText.includes("fixture-tuttid-token") &&
      !bootstrapText.includes("kubectl") &&
      !bootstrapText.includes("/var/run/docker.sock") &&
      !bootstrapText.includes("setfacl -Rm u:1000") &&
      !bootstrapText.includes("kernel.apparmor_restrict_unprivileged_userns=0"),
    "Bootstrap embeds a credential or host-control seam.",
  );
}

async function verifyUnits(overrides = {}) {
  const unitNames = [
    "tutti-llm-proxy.service",
    "tutti-preview.service",
    "tutti-rootless-docker.service",
    "tutti-runnerd.service",
    "tutti-runtime-images.service",
    "tutti-workspace-init.service",
    "tuttid.service",
  ];
  const texts = Object.fromEntries(
    await Promise.all(
      unitNames.map(async (name) => [
        name,
        overrides[name] ??
          (await readFile(resolve(directory, "units", name), "utf8")),
      ]),
    ),
  );
  requireCondition(
    unitNames
      .filter((name) => name !== "tutti-rootless-docker.service")
      .every((name) => texts[name].includes("User=sandbox")) &&
      !texts["tutti-rootless-docker.service"].includes("User=") &&
      texts["tutti-rootless-docker.service"].includes(
        "WantedBy=default.target",
      ),
    "Runtime services must use the sandbox account and rootless Docker must be a real user unit.",
  );
  requireCondition(
    texts["tutti-rootless-docker.service"].includes("dockerd-rootless.sh") &&
      texts["tutti-rootless-docker.service"].includes(
        "unix:///run/tutti-docker/docker.sock",
      ) &&
      texts["tutti-rootless-docker.service"].includes("--group=2000") &&
      texts["tutti-rootless-docker.service"].includes(
        "StandardOutput=journal",
      ) &&
      texts["tutti-runtime-images.service"].includes("TimeoutStartSec=900") &&
      !texts["tutti-runtime-images.service"].includes(
        "Requires=tutti-rootless-docker.service",
      ) &&
      texts["tutti-runtime-images.service"].includes(
        "StandardOutput=journal+console",
      ) &&
      texts["tutti-workspace-init.service"].includes(
        "StandardError=journal+console",
      ) &&
      texts["tutti-runnerd.service"].includes(
        "StandardError=journal+console",
      ) &&
      texts["tuttid.service"].includes("StandardError=journal+console") &&
      texts["tutti-runnerd.service"].includes(
        "EnvironmentFile=/run/tutti-secrets/runner.env",
      ) &&
      texts["tuttid.service"].includes(
        "EnvironmentFile=/run/tutti-secrets/tuttid.env",
      ),
    "Rootless Docker or runtime identity service wiring drifted.",
  );
}

function parseDocuments(text) {
  return parseAllDocuments(text).map((document) => {
    if (document.errors.length > 0)
      throw new Error("Runtime manifest is invalid YAML.");
    return document.toJSON();
  });
}

function parseOne(text, kind) {
  const document = parseDocument(text);
  if (document.errors.length > 0) throw new Error(`${kind} is invalid YAML.`);
  return document.toJSON();
}

function requireResource(documents, kind, name) {
  const matches = documents.filter(
    (document) => document.kind === kind && document.metadata?.name === name,
  );
  requireCondition(
    matches.length === 1,
    `Expected exactly one ${kind}/${name}.`,
  );
  return matches[0];
}

function sameStrings(actual, expected) {
  return (
    Array.isArray(actual) &&
    [...actual].sort().join("\0") === [...expected].sort().join("\0")
  );
}

function sameNumbers(actual, expected) {
  return sameStrings(
    actual?.map((value) => String(value)),
    expected.map((value) => String(value)),
  );
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(
      `${JSON.stringify(await verifyAssignmentRuntimeManifest())}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `Assignment runtime manifest verification failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
