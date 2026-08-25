#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parseAllDocuments } from "yaml";

const directory = dirname(fileURLToPath(import.meta.url));
const manifestPath = resolve(directory, "manifest.yaml");
const bootstrapPath = resolve(directory, "bootstrap.sh");
const contractSmokePath = resolve(directory, "contract-smoke.yaml");
const assignmentPolicyPath = resolve(directory, "assignment-policy.sh");
const cleanupPath = resolve(directory, "cleanup-contract-test.sh");

export async function verifyNewAPITokenExchangeDeployment(options = {}) {
  const [
    manifestText,
    bootstrapText,
    contractSmokeText,
    assignmentPolicyText,
    cleanupText
  ] = await Promise.all([
    options.manifestText ?? readFile(manifestPath, "utf8"),
    options.bootstrapText ?? readFile(bootstrapPath, "utf8"),
    options.contractSmokeText ?? readFile(contractSmokePath, "utf8"),
    options.assignmentPolicyText ?? readFile(assignmentPolicyPath, "utf8"),
    options.cleanupText ?? readFile(cleanupPath, "utf8")
  ]);
  const resources = parseAllDocuments(manifestText).map((document) =>
    document.toJSON()
  );
  const service = requireResource(resources, "Service");
  const deployment = requireResource(resources, "Deployment");
  const policy = requireResource(resources, "NetworkPolicy");

  requireCondition(
    !resources.some((resource) => resource.kind === "Ingress") &&
      service.metadata?.namespace === "enterprise-llm-proxy" &&
      service.spec?.type === "ClusterIP" &&
      service.spec?.ports?.length === 1 &&
      service.spec.ports[0]?.port === 8443,
    "Token exchange must be private and expose only its mTLS port."
  );

  const pod = deployment.spec?.template?.spec;
  const container = pod?.containers?.[0];
  requireCondition(
    deployment.spec?.replicas === 2 &&
      pod?.automountServiceAccountToken === false &&
      pod?.securityContext?.fsGroup === 65532 &&
      container?.image === "tutti-sandbox-new-api-token-exchange:orb-v1" &&
      container?.imagePullPolicy === "Never" &&
      container?.securityContext?.runAsNonRoot === true &&
      container?.securityContext?.readOnlyRootFilesystem === true &&
      container?.securityContext?.allowPrivilegeEscalation === false &&
      container?.env?.some(
        (entry) =>
          entry.name === "DATABASE_URL_FILE" &&
          entry.value === "/run/exchange-database/database-url"
      ) &&
      container?.env?.every(
        (entry) =>
          entry.name !== "DATABASE_URL" && entry.name !== "POSTGRES_PASSWORD"
      ) &&
      container?.volumeMounts?.some(
        (entry) => entry.name === "exchange-database" && entry.readOnly === true
      ) &&
      pod?.volumes?.some(
        (entry) =>
          entry.name === "exchange-database" &&
          entry.secret?.secretName === "tutti-sandbox-new-api-exchange-database"
      ),
    "Exchange deployment must run non-root with only its restricted database secret."
  );

  const ingressRule = policy.spec?.ingress?.[0];
  const assignmentVMRule = policy.spec?.ingress?.[1];
  const egressRules = policy.spec?.egress ?? [];
  requireCondition(
    policy.spec?.policyTypes?.includes("Ingress") &&
      policy.spec?.policyTypes?.includes("Egress") &&
      ingressRule?.ports?.[0]?.port === 8443 &&
      ingressRule?.from?.[0]?.namespaceSelector?.matchLabels?.[
        "kubernetes.io/metadata.name"
      ] === "tutti-sandbox-v1" &&
      ingressRule.from[0]?.podSelector?.matchLabels?.[
        "app.kubernetes.io/name"
      ] === "llm-proxy" &&
      assignmentVMRule?.ports?.[0]?.port === 8443 &&
      assignmentVMRule?.from?.[0]?.namespaceSelector?.matchExpressions?.[0]
        ?.key === "tutti.singularity-x.ai/assignment" &&
      assignmentVMRule.from[0]?.namespaceSelector?.matchExpressions?.[0]
        ?.operator === "Exists" &&
      assignmentVMRule.from[0]?.podSelector?.matchLabels?.[
        "app.kubernetes.io/component"
      ] === "assignment-vm" &&
      egressRules.some((rule) => rule.ports?.[0]?.port === 5432) &&
      egressRules.some((rule) => rule.ports?.some((port) => port.port === 53)),
    "Exchange NetworkPolicy must allow only assignment LLM proxies, PostgreSQL, and DNS."
  );

  requireCondition(
    bootstrapText.includes("SECURITY DEFINER") &&
      bootstrapText.includes("GRANT EXECUTE ON FUNCTION") &&
      bootstrapText.includes("tutti_sandbox_assignment_policy_version_guard") &&
      bootstrapText.includes("assignment_policy_version_not_monotonic") &&
      bootstrapText.includes(") >= 32 THEN") &&
      bootstrapText.includes("FOR UPDATE;") &&
      bootstrapText.includes("count(DISTINCT configured.model)") &&
      bootstrapText.includes("policy.policy_version > 9007199254740991") &&
      bootstrapText.includes("SET quota = 2147483647") &&
      bootstrapText.includes("WHERE token.used_quota > 0") &&
      bootstrapText.includes("TUTTI_ROTATE_EXCHANGE_DATABASE_PASSWORD") &&
      bootstrapText.includes('database_secret_exists" -eq 0') &&
      bootstrapText.includes("openssl base64 -A") &&
      !bootstrapText.includes("--from-literal=database-url") &&
      bootstrapText.includes(
        "REVOKE ALL ON TABLE public.tokens FROM tutti_sandbox_exchange"
      ) &&
      bootstrapText.includes("token_key_sha256") &&
      !bootstrapText.includes(
        "GRANT SELECT ON TABLE public.tokens TO tutti_sandbox_exchange"
      ),
    "Bootstrap must keep New API token-table access behind audited database functions."
  );

  requireCondition(
    assignmentPolicyText.includes("policy_version = EXCLUDED.policy_version") &&
      assignmentPolicyText.includes("9007199254740990") &&
      assignmentPolicyText.includes("models must not contain duplicates") &&
      assignmentPolicyText.includes("config current-context"),
    "Assignment policy writes must be canonical, bounded, context-pinned, and versioned."
  );

  requireCondition(
    cleanupText.includes("SET status = 0") &&
      cleanupText.includes("policy_version = policy_version + 1") &&
      cleanupText.indexOf("BEGIN;") < cleanupText.indexOf("delete secret") &&
      cleanupText.includes("config current-context"),
    "Contract cleanup must revoke and deactivate before deleting its client identity."
  );

  requireCondition(
    contractSmokeText.includes("exchange returned bounded correlated denial") &&
      contractSmokeText.includes('"error":"policy_denied"') &&
      contractSmokeText.includes('"requestId":"req_[a-f0-9]{32}"') &&
      contractSmokeText.includes("curl --config -") &&
      !contractSmokeText.includes('--header "Authorization: Bearer $'),
    "Contract smoke must verify a bounded, correlated private denial."
  );

  return Object.freeze({
    databaseRole: "tutti_sandbox_exchange",
    listener: "mTLS-only",
    namespace: "enterprise-llm-proxy",
    status: "ok"
  });
}

function requireResource(resources, kind) {
  const resource = resources.find(
    (candidate) =>
      candidate?.kind === kind &&
      candidate.metadata?.name === "tutti-sandbox-new-api-token-exchange"
  );
  if (!resource) {
    throw new Error(`Missing ${kind} token-exchange resource.`);
  }
  return resource;
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await verifyNewAPITokenExchangeDeployment();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
