#!/usr/bin/env node

import { parseAllDocuments } from "yaml";

const expectedNamespace = "tutti-sandbox-v1";
const expectedBoundary = "functional-remote-client-only-not-runner-isolated";
const expectedHost = "sandbox.singularity-x.ai";
const expectedTlsSecret = "sandbox-singularity-x-ai-tls";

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
      resource.metadata?.namespace === expectedNamespace
  );
  const fullTuttid = findDeployment(deployments, "tuttid-full");
  const gateway = findDeployment(deployments, "gateway");
  const llmProxy = findDeployment(deployments, "llm-proxy");
  const runnerd = findDeployment(deployments, "runnerd");
  const preview = findDeployment(deployments, "preview-fixture");
  verifySandboxIngress(resources);
  verifySandboxCertificate(resources);

  if (
    fullTuttid.metadata?.annotations?.["tutti.dev/security-boundary"] !==
    expectedBoundary
  ) {
    throw new Error("tuttid-full security boundary annotation is invalid");
  }
  verifyPodSecurity(fullTuttid, "tuttid-full");
  verifyPodSecurity(llmProxy, "llm-proxy");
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
  verifyAssignmentProviderManifest(
    fullTuttidEnv.TUTTI_ASSIGNMENT_PROVIDER_MANIFEST
  );
  requireSecretValue(
    fullTuttid,
    "TUTTI_RUNNER_TOKEN",
    "tutti-sandbox-runtime",
    "runner-token"
  );
  verifyRunnerMTLSMount(
    fullTuttid,
    "client-cert.pem",
    "TUTTI_RUNNER_CLIENT_CERT_FILE"
  );
  verifyRunnerMTLSMount(
    fullTuttid,
    "client-key.pem",
    "TUTTI_RUNNER_CLIENT_KEY_FILE"
  );
  verifyRunnerMTLSMount(fullTuttid, "ca.pem", "TUTTI_RUNNER_CA_FILE");

  const runnerEnv = environmentMap(runnerd);
  if (
    runnerEnv.MTLS_PORT !== "8443" ||
    runnerEnv.TUTTI_AGENT_RUNTIME_IMAGE !== "tutti-sim-agent-runtime:orb-v2" ||
    runnerEnv.LLM_PROXY_URL !== "http://llm-proxy:8085" ||
    runnerEnv.CHILD_LLM_BROKER_URL !== "http://runnerd:8082" ||
    runnerEnv.PREVIEW_TARGET_HOST !== "preview-fixture"
  ) {
    throw new Error("runnerd must expose the fixed mTLS port");
  }
  requireSecretValue(
    runnerd,
    "LLM_TOKEN_EXCHANGE_TOKEN",
    "tutti-sandbox-runtime",
    "llm-token-exchange-token"
  );
  verifyRunnerMTLSMount(runnerd, "server-cert.pem", "MTLS_CERT_FILE");
  verifyRunnerMTLSMount(runnerd, "server-key.pem", "MTLS_KEY_FILE");
  verifyRunnerMTLSMount(runnerd, "ca.pem", "MTLS_CA_FILE");

  verifyNewAPIForwarding(resources, llmProxy);

  const gatewayEnv = environmentMap(gateway);
  if (gatewayEnv.TUTTID_PROTOCOL !== "daemon") {
    throw new Error("remote Gateway must use daemon upstream protocol");
  }
  if (gatewayEnv.TUTTID_URL !== "http://tuttid-full:4545") {
    throw new Error("remote Gateway must target the fixed tuttid-full service");
  }
  if (gatewayEnv.TERMINAL_RUNNER_URL !== "http://runnerd:8082") {
    throw new Error(
      "remote Gateway must target runnerd for terminal execution"
    );
  }
  if (gatewayEnv.PREVIEW_RUNNER_URL !== "http://runnerd:8082") {
    throw new Error("remote Gateway must target runnerd for preview dispatch");
  }
  if (gatewayEnv.PREVIEW_UPSTREAM_URL !== undefined) {
    throw new Error("remote Gateway must not target preview directly");
  }
  if (
    gatewayEnv.ASSIGNMENT_OIDC_SUBJECT !==
      "ou_fa0b9f86f1162800d8e8c2aa3c8dfe3f" ||
    gatewayEnv.MINIMUM_CLIENT_VERSION !== "0.0.0"
  ) {
    throw new Error("remote Gateway bootstrap policy is invalid");
  }
  requireSecretValue(
    gateway,
    "PREVIEW_TICKET_SECRET",
    "tutti-sandbox-runtime",
    "session-cookie-secret"
  );
  requireSecretValue(
    gateway,
    "PREVIEW_RUNNER_TOKEN",
    "tutti-sandbox-runtime",
    "runner-token"
  );
  const terminalToken = findEnvironmentEntry(gateway, "TERMINAL_RUNNER_TOKEN");
  if (
    terminalToken?.valueFrom?.secretKeyRef?.name !== "tutti-sandbox-runtime" ||
    terminalToken.valueFrom.secretKeyRef.key !== "runner-token"
  ) {
    throw new Error(
      "remote Gateway terminal runner token must come from Secret"
    );
  }
  requireHttps(gatewayEnv.OIDC_ISSUER, "OIDC_ISSUER");
  requireHttps(gatewayEnv.PUBLIC_BASE_URL, "PUBLIC_BASE_URL");
  requireExactEndpoint(
    gatewayEnv.OIDC_ISSUER,
    "https://sso.singularity-x.ai",
    "OIDC_ISSUER"
  );
  requireExactEndpoint(
    gatewayEnv.PUBLIC_BASE_URL,
    "https://sandbox.singularity-x.ai:9443/tutti-sandbox/gateway",
    "PUBLIC_BASE_URL"
  );

  return Object.freeze({
    deployments: deployments.length,
    gatewayTarget: gatewayEnv.TUTTID_URL,
    terminalTarget: gatewayEnv.TERMINAL_RUNNER_URL,
    status: "ok"
  });
}

function verifyAssignmentProviderManifest(source) {
  let manifest;
  try {
    manifest = JSON.parse(source);
  } catch {
    throw new Error("assignment provider manifest must be valid JSON");
  }
  const providers = manifest?.providers?.map((entry) => entry?.provider);
  if (
    !Array.isArray(providers) ||
    providers.length !== 3 ||
    providers[0] !== "codex" ||
    providers[1] !== "claude-code" ||
    providers[2] !== "pi"
  ) {
    throw new Error(
      "assignment provider manifest must expose only Codex, Claude Code, and Pi"
    );
  }
}

function verifySandboxIngress(resources) {
  for (const expected of [
    {
      name: "tutti-sandbox-gateway",
      path: "/tutti-sandbox/gateway",
      service: "gateway",
      port: 8080
    },
    {
      name: "tutti-sandbox-oidc",
      path: "/tutti-sandbox/oidc",
      service: "oidc",
      port: 8081
    }
  ]) {
    const ingress = resources.find(
      (resource) =>
        resource.kind === "Ingress" &&
        resource.metadata?.namespace === expectedNamespace &&
        resource.metadata?.name === expected.name
    );
    if (!ingress) {
      throw new Error(
        `direct 9443 Sandbox ingress is missing ${expected.name}`
      );
    }
    if (
      ingress.metadata?.annotations?.[
        "traefik.ingress.kubernetes.io/router.entrypoints"
      ] !== "apiwebsecure" ||
      ingress.metadata?.annotations?.["cert-manager.io/cluster-issuer"] !==
        undefined
    ) {
      throw new Error(
        `${expected.name} must use only the direct apiwebsecure entrypoint`
      );
    }
    const rule = ingress.spec?.rules?.find(
      (candidate) => candidate.host === expectedHost
    );
    const path = rule?.http?.paths?.find(
      (candidate) => candidate.path === expected.path
    );
    if (
      !path ||
      path.backend?.service?.name !== expected.service ||
      path.backend?.service?.port?.number !== expected.port
    ) {
      throw new Error(
        `${expected.name} is not bound to its fixed service path`
      );
    }
    if (
      ingress.spec?.tls?.[0]?.secretName !== expectedTlsSecret ||
      !ingress.spec.tls[0].hosts?.includes(expectedHost)
    ) {
      throw new Error(`${expected.name} must use the Sandbox TLS certificate`);
    }
  }
}

function verifySandboxCertificate(resources) {
  const certificate = resources.find(
    (resource) =>
      resource.kind === "Certificate" &&
      resource.metadata?.namespace === expectedNamespace &&
      resource.metadata?.name === expectedTlsSecret
  );
  if (
    certificate?.spec?.secretName !== expectedTlsSecret ||
    certificate.spec?.issuerRef?.kind !== "ClusterIssuer" ||
    certificate.spec?.issuerRef?.name !== "cloudflare-dns01" ||
    JSON.stringify(certificate.spec?.dnsNames) !==
      JSON.stringify([expectedHost])
  ) {
    throw new Error(
      "sandbox TLS Certificate must issue the direct sandbox hostname"
    );
  }
}

function findDeployment(deployments, name) {
  const deployment = deployments.find(
    (resource) => resource.metadata?.name === name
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
          typeof entry?.name === "string" && typeof entry?.value === "string"
      )
      .map((entry) => [entry.name, entry.value])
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
    (candidate) => candidate?.name === "runner-mtls"
  );
  const mount = (container?.volumeMounts ?? []).find(
    (candidate) => candidate?.name === "runner-mtls"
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

function verifyNewAPIForwarding(resources, deployment) {
  const environment = environmentMap(deployment);
  if (
    environment.NEW_API_BASE_URL !== "https://api.singularity-x.ai:9443" ||
    environment.NEW_API_EXCHANGE_URL !==
      "https://tutti-sandbox-new-api-token-exchange.enterprise-llm-proxy.svc:8443" ||
    environment.NEW_API_MTLS_CA_FILE !== "/run/tutti-new-api-exchange/ca.pem" ||
    environment.NEW_API_MTLS_CERT_FILE !==
      "/run/tutti-new-api-exchange/client-cert.pem" ||
    environment.NEW_API_MTLS_KEY_FILE !==
      "/run/tutti-new-api-exchange/client-key.pem"
  ) {
    throw new Error("llm-proxy New API forwarding endpoints are invalid");
  }
  requireSecretValue(
    deployment,
    "NEW_API_RUNTIME_SESSION_ID",
    "tutti-sandbox-runtime",
    "new-api-exchange-runtime-session-id"
  );
  const podSpec = deployment.spec?.template?.spec;
  const container = podSpec?.containers?.[0];
  const volume = (podSpec?.volumes ?? []).find(
    (candidate) => candidate?.name === "new-api-exchange-identity"
  );
  const mount = (container?.volumeMounts ?? []).find(
    (candidate) => candidate?.name === "new-api-exchange-identity"
  );
  const itemKeys = new Set(
    (volume?.secret?.items ?? []).map((item) => item?.key)
  );
  if (
    podSpec?.securityContext?.fsGroup !== 1000 ||
    volume?.secret?.secretName !== "tutti-sandbox-runtime" ||
    volume?.secret?.defaultMode !== 288 ||
    mount?.mountPath !== "/run/tutti-new-api-exchange" ||
    mount.readOnly !== true ||
    ![
      "new-api-exchange-ca.pem",
      "new-api-exchange-client-cert.pem",
      "new-api-exchange-client-key.pem"
    ].every((key) => itemKeys.has(key))
  ) {
    throw new Error("llm-proxy New API mTLS projection is invalid");
  }

  const policy = resources.find(
    (resource) =>
      resource.kind === "NetworkPolicy" &&
      resource.metadata?.namespace === expectedNamespace &&
      resource.metadata?.name === "allow-llm-proxy-new-api"
  );
  const serializedPolicy = JSON.stringify(policy?.spec ?? {});
  if (
    !serializedPolicy.includes("tutti-sandbox-new-api-token-exchange") ||
    !serializedPolicy.includes("124.135.65.110/32") ||
    !serializedPolicy.includes("9443")
  ) {
    throw new Error("llm-proxy New API egress policy is invalid");
  }
}

function requireHttps(value, name) {
  if (typeof value !== "string" || !value.startsWith("https://")) {
    throw new Error(`${name} must be an HTTPS URL`);
  }
}

function requireExactEndpoint(value, expected, name) {
  if (value !== expected) {
    throw new Error(`${name} must use the direct API 9443 endpoint`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const source = Buffer.concat(chunks).toString("utf8");
  try {
    process.stdout.write(
      `${JSON.stringify(verifyRemoteClientManifest(source))}\n`
    );
  } catch (error) {
    process.stderr.write(
      `remote-client manifest rejected: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  }
}
