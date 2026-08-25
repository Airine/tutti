#!/usr/bin/env node

import { parseAllDocuments } from "yaml";

const expectedNamespace = "tutti-sandbox-v1";
const expectedBoundary = "functional-remote-client-only-not-runner-isolated";

export function verifyRemoteClientManifest(source) {
  if (typeof source !== "string" || source.trim() === "") {
    throw new Error("remote-client manifest is empty");
  }
  const resources = parseAllDocuments(source).flatMap((document) => {
    if (document.errors.length > 0) {
      throw new Error("remote-client manifest contains invalid YAML");
    }
    const value = document.toJS();
    return value && typeof value === "object" ? [value] : [];
  });
  const deployments = resources.filter(
    (resource) =>
      resource.kind === "Deployment" &&
      resource.metadata?.namespace === expectedNamespace,
  );
  const fullTuttid = findDeployment(deployments, "tuttid-full");
  const gateway = findDeployment(deployments, "gateway");
  const runnerd = findDeployment(deployments, "runnerd");
  const preview = findDeployment(deployments, "preview-fixture");

  if (
    fullTuttid.metadata?.annotations?.["tutti.dev/security-boundary"] !==
    expectedBoundary
  ) {
    throw new Error("tuttid-full security boundary annotation is invalid");
  }
  verifyPodSecurity(fullTuttid, "tuttid-full");
  verifyPodSecurity(runnerd, "runnerd");
  verifyPodSecurity(preview, "preview-fixture");
  if (fullTuttid.spec.replicas !== 1) {
    throw new Error("tuttid-full must have exactly one replica for RWO state");
  }
  const fullTuttidEnv = environmentMap(fullTuttid);
  if (
    fullTuttidEnv.TUTTI_ENTERPRISE_SANDBOX !== "1" ||
    fullTuttidEnv.TUTTI_ASSIGNMENT_PHYSICAL_ROOT !== "/workspace" ||
    fullTuttidEnv.TUTTI_RUNNER_URL !== "https://runnerd:8443"
  ) {
    throw new Error("tuttid-full fixed assignment runner binding is invalid");
  }
  requireSecretValue(
    fullTuttid,
    "TUTTI_RUNNER_TOKEN",
    "tutti-sandbox-runtime",
    "runner-token",
  );
  verifyRunnerMTLSMount(
    fullTuttid,
    "client-cert.pem",
    "TUTTI_RUNNER_CLIENT_CERT_FILE",
  );
  verifyRunnerMTLSMount(
    fullTuttid,
    "client-key.pem",
    "TUTTI_RUNNER_CLIENT_KEY_FILE",
  );
  verifyRunnerMTLSMount(fullTuttid, "ca.pem", "TUTTI_RUNNER_CA_FILE");

  const runnerEnv = environmentMap(runnerd);
  if (
    runnerEnv.MTLS_PORT !== "8443" ||
    runnerEnv.TUTTI_AGENT_RUNTIME_IMAGE !== "tutti-sim-agent-runtime:orb-v1" ||
    runnerEnv.LLM_PROXY_URL !== "http://llm-proxy:8085" ||
    runnerEnv.PREVIEW_TARGET_HOST !== "preview-fixture"
  ) {
    throw new Error("runnerd must expose the fixed mTLS port");
  }
  requireSecretValue(
    runnerd,
    "LLM_TOKEN_EXCHANGE_TOKEN",
    "tutti-sandbox-runtime",
    "llm-token-exchange-token",
  );
  verifyRunnerMTLSMount(runnerd, "server-cert.pem", "MTLS_CERT_FILE");
  verifyRunnerMTLSMount(runnerd, "server-key.pem", "MTLS_KEY_FILE");
  verifyRunnerMTLSMount(runnerd, "ca.pem", "MTLS_CA_FILE");

  const gatewayEnv = environmentMap(gateway);
  if (gatewayEnv.TUTTID_PROTOCOL !== "daemon") {
    throw new Error("remote Gateway must use daemon upstream protocol");
  }
  if (gatewayEnv.TUTTID_URL !== "http://tuttid-full:4545") {
    throw new Error("remote Gateway must target the fixed tuttid-full service");
  }
  if (gatewayEnv.TERMINAL_RUNNER_URL !== "http://runnerd:8082") {
    throw new Error(
      "remote Gateway must target runnerd for terminal execution",
    );
  }
  if (gatewayEnv.PREVIEW_RUNNER_URL !== "http://runnerd:8082") {
    throw new Error("remote Gateway must target runnerd for preview dispatch");
  }
  if (gatewayEnv.PREVIEW_UPSTREAM_URL !== undefined) {
    throw new Error("remote Gateway must not target preview directly");
  }
  if (
    gatewayEnv.ASSIGNMENT_OIDC_SUBJECT !== "intern-local" ||
    gatewayEnv.MINIMUM_CLIENT_VERSION !== "0.0.0"
  ) {
    throw new Error("remote Gateway bootstrap policy is invalid");
  }
  requireSecretValue(
    gateway,
    "PREVIEW_TICKET_SECRET",
    "tutti-sandbox-runtime",
    "session-cookie-secret",
  );
  requireSecretValue(
    gateway,
    "PREVIEW_RUNNER_TOKEN",
    "tutti-sandbox-runtime",
    "runner-token",
  );
  const terminalToken = findEnvironmentEntry(gateway, "TERMINAL_RUNNER_TOKEN");
  if (
    terminalToken?.valueFrom?.secretKeyRef?.name !== "tutti-sandbox-runtime" ||
    terminalToken.valueFrom.secretKeyRef.key !== "runner-token"
  ) {
    throw new Error(
      "remote Gateway terminal runner token must come from Secret",
    );
  }
  requireHttps(gatewayEnv.OIDC_ISSUER, "OIDC_ISSUER");
  requireHttps(gatewayEnv.PUBLIC_BASE_URL, "PUBLIC_BASE_URL");

  return Object.freeze({
    deployments: deployments.length,
    gatewayTarget: gatewayEnv.TUTTID_URL,
    terminalTarget: gatewayEnv.TERMINAL_RUNNER_URL,
    status: "ok",
  });
}

function findDeployment(deployments, name) {
  const deployment = deployments.find(
    (resource) => resource.metadata?.name === name,
  );
  if (!deployment) {
    throw new Error(`remote-client manifest is missing ${name} Deployment`);
  }
  return deployment;
}

function verifyPodSecurity(deployment, name) {
  const podSpec = deployment.spec?.template?.spec;
  if (!podSpec || podSpec.automountServiceAccountToken !== false) {
    throw new Error(`${name} must disable service-account token automount`);
  }
  if ((podSpec.volumes ?? []).some((volume) => "hostPath" in volume)) {
    throw new Error(`${name} must not mount a hostPath`);
  }
  const containers = podSpec.containers;
  if (!Array.isArray(containers) || containers.length !== 1) {
    throw new Error(`${name} must have exactly one container`);
  }
  const security = containers[0].securityContext;
  if (
    security?.allowPrivilegeEscalation !== false ||
    security?.readOnlyRootFilesystem !== true ||
    security?.runAsNonRoot !== true ||
    !security.capabilities?.drop?.includes("ALL") ||
    security.seccompProfile?.type !== "RuntimeDefault"
  ) {
    throw new Error(`${name} container security context is not fail-closed`);
  }
}

function environmentMap(deployment) {
  const env = deployment.spec?.template?.spec?.containers?.[0]?.env;
  if (!Array.isArray(env)) throw new Error("Gateway environment is missing");
  return Object.fromEntries(
    env
      .filter(
        (entry) =>
          typeof entry?.name === "string" && typeof entry?.value === "string",
      )
      .map((entry) => [entry.name, entry.value]),
  );
}

function findEnvironmentEntry(deployment, name) {
  const env = deployment.spec?.template?.spec?.containers?.[0]?.env;
  if (!Array.isArray(env)) throw new Error("Gateway environment is missing");
  return env.find((entry) => entry?.name === name);
}

function requireSecretValue(deployment, name, secretName, key) {
  const entry = findEnvironmentEntry(deployment, name);
  if (
    entry?.valueFrom?.secretKeyRef?.name !== secretName ||
    entry.valueFrom.secretKeyRef.key !== key
  ) {
    throw new Error(`${name} must come from ${secretName}/${key}`);
  }
}

function verifyRunnerMTLSMount(deployment, fileName, environmentName) {
  const podSpec = deployment.spec?.template?.spec;
  const container = podSpec?.containers?.[0];
  const volume = (podSpec?.volumes ?? []).find(
    (candidate) => candidate?.name === "runner-mtls",
  );
  const mount = (container?.volumeMounts ?? []).find(
    (candidate) => candidate?.name === "runner-mtls",
  );
  if (
    volume?.secret?.secretName !== "tutti-runner-mtls" ||
    mount?.mountPath !== "/run/tutti-runner-mtls" ||
    mount.readOnly !== true ||
    environmentMap(deployment)[environmentName] !==
      `/run/tutti-runner-mtls/${fileName}`
  ) {
    throw new Error(`${deployment.metadata.name} runner mTLS mount is invalid`);
  }
}

function requireHttps(value, name) {
  if (typeof value !== "string" || !value.startsWith("https://")) {
    throw new Error(`${name} must be an HTTPS URL`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const source = Buffer.concat(chunks).toString("utf8");
  try {
    process.stdout.write(
      `${JSON.stringify(verifyRemoteClientManifest(source))}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `remote-client manifest rejected: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
