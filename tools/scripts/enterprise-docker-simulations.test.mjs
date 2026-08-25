import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse, parseAllDocuments } from "yaml";

import {
  checkGatewayWebSocketFlow,
  checkGitSmartHttpFlow,
  checkLlmProxyFlow,
  checkOidcPkceFlow
} from "../docker-simulations/scripts/smoke.mjs";
import { verifyRemoteClientManifest } from "../docker-simulations/kubernetes/remote-client/verify-manifest.mjs";
import "./enterprise-remote-gateway.test.mjs";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDirectory, "..", "..");
const simulationRoot = join(workspaceRoot, "tools", "docker-simulations");

test("enterprise Docker simulation compose graph is acyclic", async () => {
  const source = await readFile(
    join(simulationRoot, "docker-compose.yml"),
    "utf8"
  );
  const compose = parse(source);
  assert.ok(compose?.services && typeof compose.services === "object");
  assert.deepEqual(findDependencyCycles(compose.services), []);
  assert.equal(compose.version, undefined);
  assert.equal(compose.services.runnerd.privileged, undefined);
  assert.deepEqual(compose.services.runnerd.volumes, [
    "/var/run/docker.sock:/var/run/docker.sock"
  ]);
  assert.deepEqual(compose.services.runnerd.environment, [
    "ASSIGNMENT_ID=assignment-local-demo",
    "FIXTURE_BEARER_TOKEN=fixture-runner-token",
    "PREVIEW_TARGET_HOST=preview-fixture"
  ]);
  assert.deepEqual(compose.services["llm-proxy"].environment, [
    "ASSIGNMENT_ID=assignment-local-demo",
    "LLM_TOKEN_SECRET=fixture-llm-token-secret-32-bytes"
  ]);
  assert.deepEqual(compose.services["tuttid-fixture"].environment, [
    "ASSIGNMENT_ID=assignment-local-demo",
    "FIXTURE_BEARER_TOKEN=fixture-tuttid-token"
  ]);
  assert.equal(compose.services["tuttid-fixture"].ports, undefined);
  assert.deepEqual(compose.services["control-plane"].environment, [
    "ADMIN_SUBJECT=manager-local",
    "CONTROL_PLANE_TOKEN=fixture-control-plane-token",
    "DATABASE_PATH=/data/control-plane.sqlite",
    "USER_SUBJECT=intern-local"
  ]);
  assert.equal(compose.services["control-plane"].ports, undefined);
  for (const service of [
    "gateway",
    "gitlab-broker",
    "hsm",
    "juicefs-gateway",
    "llm-proxy",
    "minio",
    "oidc",
    "runnerd"
  ]) {
    assert.equal(
      compose.services[service].ports.every((port) =>
        String(port).startsWith("127.0.0.1:")
      ),
      true,
      `${service} must publish only on loopback`
    );
  }
  assert.deepEqual(compose.services.gateway.ports, [
    "127.0.0.1:${TUTTI_SIM_GATEWAY_PORT:-8080}:8080"
  ]);
  assert.equal(compose.networks.default.name, "tutti-sim");
  assert.equal(
    compose.services.minio.image,
    "minio/minio:RELEASE.2025-01-20T14-49-07Z@sha256:ed9be66eb5f2636c18289c34c3b725ddf57815f2777c77b5938543b78a44f144"
  );
  assert.equal(
    compose.services.redis.image,
    "redis:7-alpine@sha256:6ab0b6e7381779332f97b8ca76193e45b0756f38d4c0dcda72dbb3c32061ab99"
  );
  assert.equal(
    compose.services["juicefs-init"].image,
    "juicedata/mount:ce-v1.2.1@sha256:834629da5b89b0ca8672e292fb99b25b0d399ad7915b3717973b4ef145e63530"
  );
  assert.equal(
    compose.services["juicefs-gateway"].image,
    compose.services["juicefs-init"].image
  );
  assert.deepEqual(compose.services["juicefs-init"].entrypoint, ["juicefs"]);
  assert.deepEqual(compose.services["juicefs-init"].command.slice(0, 2), [
    "format",
    "--force"
  ]);
  assert.equal(
    compose.services["juicefs-init"].command.includes("|| true"),
    false
  );
  assert.deepEqual(compose.services["juicefs-gateway"].entrypoint, ["juicefs"]);
  assert.deepEqual(compose.services["juicefs-gateway"].command.slice(0, 3), [
    "gateway",
    "redis://redis:6379/0",
    "0.0.0.0:9002"
  ]);
  assert.deepEqual(compose.services["juicefs-gateway"].environment, {
    ACCESS_KEY: "tutti-sim-access-key",
    MINIO_ROOT_PASSWORD: "tutti-sim-gateway-password",
    MINIO_ROOT_USER: "tutti-sim-gateway-user",
    SECRET_KEY: "tutti-sim-secret-key"
  });
  assert.equal(
    compose.services["gitlab-broker"].environment.includes(
      "REPOSITORY_ROOT=/repos"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "FIXTURE_BEARER_TOKEN=fixture"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "FIXTURE_ADMIN_BEARER_TOKEN=fixture-admin-token"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "LLM_TOKEN_SECRET=fixture-llm-token-secret-32-bytes"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "GITLAB_BROKER_TOKEN=fixture-gitlab-broker-token"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "PUBLIC_PORT=${TUTTI_SIM_GATEWAY_PORT:-8080}"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "TUTTID_URL=http://tuttid-fixture:8086"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "TUTTID_TOKEN=fixture-tuttid-token"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "CONTROL_PLANE_URL=http://control-plane:8087"
    ),
    true
  );
  assert.equal(
    compose.services.gateway.environment.includes(
      "CONTROL_PLANE_TOKEN=fixture-control-plane-token"
    ),
    true
  );
  assert.equal(
    compose.services["gitlab-broker"].environment.includes(
      "ASSIGNMENT_ID=assignment-local-demo"
    ),
    true
  );
  assert.equal(
    compose.services["gitlab-broker"].environment.includes(
      "FIXTURE_BEARER_TOKEN=fixture-gitlab-broker-token"
    ),
    true
  );
});

test("OrbStack Kubernetes reference stays private and scopes its privileged engine", async () => {
  const kubernetesRoot = join(simulationRoot, "kubernetes");
  const resources = [];
  for (const fileName of [
    "namespace.yaml",
    "data-services.yaml",
    "sandbox-services.yaml",
    "preview-fixture.yaml",
    "network-policies.yaml"
  ]) {
    const source = await readFile(join(kubernetesRoot, fileName), "utf8");
    for (const document of parseAllDocuments(source)) {
      assert.deepEqual(document.errors, [], `${fileName} must parse as YAML`);
      resources.push(document.toJS());
    }
  }

  const namespace = resources.find((resource) => resource.kind === "Namespace");
  assert.equal(namespace.metadata.name, "tutti-sandbox-v1");
  assert.equal(
    namespace.metadata.labels["pod-security.kubernetes.io/audit"],
    "restricted"
  );

  const services = resources.filter((resource) => resource.kind === "Service");
  assert.equal(services.length, 13);
  for (const service of services) {
    assert.equal(service.spec.type, undefined);
    assert.equal(service.spec.externalIPs, undefined);
    assert.equal(
      service.spec.ports.every((port) => !port.nodePort),
      true
    );
  }
  assert.equal(
    resources.some((resource) => resource.kind === "Ingress"),
    false
  );
  assert.equal(
    resources.some((resource) => resource.kind === "Secret"),
    false
  );

  const deployments = resources.filter(
    (resource) => resource.kind === "Deployment"
  );
  assert.equal(deployments.length, 13);
  for (const deployment of deployments) {
    assert.equal(
      deployment.spec.template.spec.automountServiceAccountToken,
      false,
      `${deployment.metadata.name} must not mount a service-account token`
    );
    assert.equal(
      (deployment.spec.template.spec.volumes ?? []).some((volume) =>
        Object.hasOwn(volume, "hostPath")
      ),
      false,
      `${deployment.metadata.name} must not mount a host path`
    );
  }
  const privileged = deployments.flatMap((deployment) =>
    deployment.spec.template.spec.containers
      .filter((container) => container.securityContext?.privileged === true)
      .map(() => deployment.metadata.name)
  );
  assert.deepEqual(privileged, ["docker-engine"]);

  const dockerEngine = deployments.find(
    (deployment) => deployment.metadata.name === "docker-engine"
  );
  assert.match(
    dockerEngine.spec.template.spec.containers[0].image,
    /@sha256:/u
  );
  assert.deepEqual(
    dockerEngine.spec.template.spec.containers[0].env
      .filter((entry) => entry.name.endsWith("PROXY"))
      .map((entry) => entry.value),
    [
      "http://proxy.orb.internal:8305",
      "http://proxy.orb.internal:8305",
      "localhost,127.0.0.1,.tutti-sandbox-v1.svc,.svc"
    ]
  );

  const policies = resources
    .filter((resource) => resource.kind === "NetworkPolicy")
    .map((resource) => resource.metadata.name)
    .sort();
  assert.deepEqual(policies, [
    "allow-cluster-dns",
    "allow-docker-engine-orbstack-proxy",
    "allow-namespace-internal",
    "default-deny"
  ]);
  const proxyPolicy = resources.find(
    (resource) =>
      resource.kind === "NetworkPolicy" &&
      resource.metadata.name === "allow-docker-engine-orbstack-proxy"
  );
  assert.deepEqual(proxyPolicy.spec.egress, [
    {
      ports: [{ port: 8305, protocol: "TCP" }],
      to: [{ ipBlock: { cidr: "0.250.250.200/32" } }]
    }
  ]);

  const deployScript = await readFile(
    join(kubernetesRoot, "deploy.sh"),
    "utf8"
  );
  assert.match(deployScript, /current_context.*expected_context/u);
  assert.match(deployScript, /check-node-schedulability\.sh/u);
  assert.match(deployScript, /openssl rand -hex 32/u);
  assert.match(deployScript, /docker pull "\$execution_image"/u);
  assert.doesNotMatch(deployScript, /hostPath|\/var\/run\/docker\.sock/u);
  const remoteDeployScript = await readFile(
    join(kubernetesRoot, "remote-client", "deploy.sh"),
    "utf8"
  );
  assert.match(remoteDeployScript, /check-node-schedulability\.sh/u);
  assert.match(remoteDeployScript, /expected arm64/u);
});

test("Kubernetes deploy preflight rejects pressure and scheduling taints", async (t) => {
  const kubernetesRoot = join(simulationRoot, "kubernetes");
  const root = await mkdtemp(join(tmpdir(), "tutti-kubernetes-preflight-"));
  t.after(() => rm(root, { force: true, recursive: true }));

  const kubectlPath = join(root, "kubectl");
  await writeFile(
    kubectlPath,
    `#!/bin/sh
query=
for argument in "$@"; do
  query=$argument
done
case "$query" in
  *'.spec.unschedulable'*) printf '%s' "\${MOCK_UNSCHEDULABLE:-false}" ;;
  *'@.type=="Ready"'*) printf '%s' "\${MOCK_READY:-True}" ;;
  *'@.type=="DiskPressure"'*) printf '%s' "\${MOCK_DISK_PRESSURE:-False}" ;;
  *'@.type=="MemoryPressure"'*) printf '%s' "\${MOCK_MEMORY_PRESSURE:-False}" ;;
  *'@.type=="PIDPressure"'*) printf '%s' "\${MOCK_PID_PRESSURE:-False}" ;;
  *'.spec.taints'*) printf '%s' "\${MOCK_TAINTS:-}" ;;
  *) printf 'unexpected kubectl query: %s\\n' "$query" >&2; exit 2 ;;
esac
`
  );
  await chmod(kubectlPath, 0o755);

  const preflight = join(kubernetesRoot, "check-node-schedulability.sh");
  const baseEnvironment = {
    ...process.env,
    PATH: `${root}:/usr/bin:/bin`
  };
  const healthy = spawnSync(preflight, ["orbstack"], {
    encoding: "utf8",
    env: baseEnvironment
  });
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.match(healthy.stdout, /passed the schedulability preflight/u);

  const pressure = spawnSync(preflight, ["orbstack"], {
    encoding: "utf8",
    env: {
      ...baseEnvironment,
      MOCK_DISK_PRESSURE: "True",
      MOCK_TAINTS: "node.kubernetes.io/disk-pressure=:NoSchedule\n"
    }
  });
  assert.equal(pressure.status, 1);
  assert.match(pressure.stderr, /DiskPressure=True/u);
  assert.match(
    pressure.stderr,
    /node\.kubernetes\.io\/disk-pressure=:NoSchedule/u
  );
  assert.match(pressure.stderr, /instead of adding a toleration/u);
});

test("remote-client manifest guard rejects unsafe or fixture Gateway fallbacks", () => {
  const valid = `
apiVersion: apps/v1
kind: Deployment
metadata:
  name: tuttid-full
  namespace: tutti-sandbox-v1
  annotations:
    tutti.dev/security-boundary: functional-remote-client-only-not-runner-isolated
spec:
  replicas: 1
  template:
    spec:
      automountServiceAccountToken: false
      containers:
        - name: tuttid
          env:
            - name: TUTTI_ENTERPRISE_SANDBOX
              value: "1"
            - name: TUTTI_ASSIGNMENT_PHYSICAL_ROOT
              value: /workspace
            - name: TUTTI_RUNNER_URL
              value: https://runnerd:8443
            - name: TUTTI_RUNNER_TOKEN
              valueFrom:
                secretKeyRef:
                  name: tutti-sandbox-runtime
                  key: runner-token
            - name: TUTTI_RUNNER_CA_FILE
              value: /run/tutti-runner-mtls/ca.pem
            - name: TUTTI_RUNNER_CLIENT_CERT_FILE
              value: /run/tutti-runner-mtls/client-cert.pem
            - name: TUTTI_RUNNER_CLIENT_KEY_FILE
              value: /run/tutti-runner-mtls/client-key.pem
          volumeMounts:
            - name: runner-mtls
              mountPath: /run/tutti-runner-mtls
              readOnly: true
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            capabilities:
              drop: [ALL]
            seccompProfile:
              type: RuntimeDefault
      volumes:
        - name: runner-mtls
          secret:
            secretName: tutti-runner-mtls
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: runnerd
  namespace: tutti-sandbox-v1
spec:
  template:
    spec:
      automountServiceAccountToken: false
      containers:
        - name: runnerd
          env:
            - name: TUTTI_AGENT_RUNTIME_IMAGE
              value: tutti-sim-agent-runtime:orb-v1
            - name: LLM_PROXY_URL
              value: http://llm-proxy:8085
            - name: LLM_TOKEN_EXCHANGE_TOKEN
              valueFrom:
                secretKeyRef:
                  name: tutti-sandbox-runtime
                  key: llm-token-exchange-token
            - name: PREVIEW_TARGET_HOST
              value: preview-fixture
            - name: MTLS_PORT
              value: "8443"
            - name: MTLS_CA_FILE
              value: /run/tutti-runner-mtls/ca.pem
            - name: MTLS_CERT_FILE
              value: /run/tutti-runner-mtls/server-cert.pem
            - name: MTLS_KEY_FILE
              value: /run/tutti-runner-mtls/server-key.pem
          volumeMounts:
            - name: runner-mtls
              mountPath: /run/tutti-runner-mtls
              readOnly: true
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            capabilities:
              drop: [ALL]
            seccompProfile:
              type: RuntimeDefault
      volumes:
        - name: runner-mtls
          secret:
            secretName: tutti-runner-mtls
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: gateway
  namespace: tutti-sandbox-v1
spec:
  template:
    spec:
      containers:
        - name: gateway
          env:
            - name: TUTTID_PROTOCOL
              value: daemon
            - name: TUTTID_URL
              value: http://tuttid-full:4545
            - name: OIDC_ISSUER
              value: https://sandbox.singularity-x.ai:9443/tutti-sandbox/oidc
            - name: ASSIGNMENT_OIDC_SUBJECT
              value: intern-local
            - name: MINIMUM_CLIENT_VERSION
              value: 0.0.0
            - name: PUBLIC_BASE_URL
              value: https://sandbox.singularity-x.ai:9443/tutti-sandbox/gateway
            - name: TERMINAL_RUNNER_TOKEN
              valueFrom:
                secretKeyRef:
                  name: tutti-sandbox-runtime
                  key: runner-token
            - name: TERMINAL_RUNNER_URL
              value: http://runnerd:8082
            - name: PREVIEW_RUNNER_URL
              value: http://runnerd:8082
            - name: PREVIEW_RUNNER_TOKEN
              valueFrom:
                secretKeyRef:
                  name: tutti-sandbox-runtime
                  key: runner-token
            - name: PREVIEW_TICKET_SECRET
              valueFrom:
                secretKeyRef:
                  name: tutti-sandbox-runtime
                  key: session-cookie-secret
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: tutti-sandbox-gateway
  namespace: tutti-sandbox-v1
  annotations:
    traefik.ingress.kubernetes.io/router.entrypoints: apiwebsecure
spec:
  ingressClassName: traefik
  rules:
    - host: sandbox.singularity-x.ai
      http:
        paths:
          - path: /tutti-sandbox/gateway
            pathType: Prefix
            backend:
              service:
                name: gateway
                port:
                  number: 8080
  tls:
    - hosts: [sandbox.singularity-x.ai]
      secretName: sandbox-singularity-x-ai-tls
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: tutti-sandbox-oidc
  namespace: tutti-sandbox-v1
  annotations:
    traefik.ingress.kubernetes.io/router.entrypoints: apiwebsecure
spec:
  ingressClassName: traefik
  rules:
    - host: sandbox.singularity-x.ai
      http:
        paths:
          - path: /tutti-sandbox/oidc
            pathType: Prefix
            backend:
              service:
                name: oidc
                port:
                  number: 8081
  tls:
    - hosts: [sandbox.singularity-x.ai]
      secretName: sandbox-singularity-x-ai-tls
---
apiVersion: cert-manager.io/v1
kind: Certificate
metadata:
  name: sandbox-singularity-x-ai-tls
  namespace: tutti-sandbox-v1
spec:
  secretName: sandbox-singularity-x-ai-tls
  issuerRef:
    name: cloudflare-dns01
    kind: ClusterIssuer
    group: cert-manager.io
  dnsNames:
    - sandbox.singularity-x.ai
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: preview-fixture
  namespace: tutti-sandbox-v1
spec:
  template:
    spec:
      automountServiceAccountToken: false
      containers:
        - name: preview
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            capabilities:
              drop: [ALL]
            seccompProfile:
              type: RuntimeDefault
`;
  assert.deepEqual(verifyRemoteClientManifest(valid), {
    deployments: 4,
    gatewayTarget: "http://tuttid-full:4545",
    terminalTarget: "http://runnerd:8082",
    status: "ok"
  });
  assert.throws(
    () =>
      verifyRemoteClientManifest(
        valid.replace("value: daemon", "value: fixture")
      ),
    /daemon upstream protocol/u
  );
  assert.throws(
    () =>
      verifyRemoteClientManifest(
        valid.replace(
          "            secretName: tutti-runner-mtls\n---",
          "            secretName: tutti-runner-mtls\n        - name: escape\n          hostPath: {}\n---"
        )
      ),
    /service-account token|hostPath/u
  );
});

test("enterprise Docker simulation OIDC enforces PKCE and signs bound tokens", async () => {
  const port = await reserveLoopbackPort();
  const issuer = `http://localhost:${port}`;
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "oidc", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        CLIENT_ID: "tutti-enterprise-local",
        ISSUER: issuer,
        PORT: String(port),
        REDIRECT_URIS: "tutti-enterprise://callback"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    await waitForHealthyOidc(issuer, child);
    await checkOidcPkceFlow({ oidcBaseUrl: issuer });
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(child);
  }
});

test("enterprise Docker simulation runner rejects unauthenticated and invalid scopes before Docker", async () => {
  const port = await reserveLoopbackPort();
  const baseUrl = `http://localhost:${port}`;
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "runnerd", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: { ...process.env, PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    await waitForHealthyUrl(`${baseUrl}/health`, child);
    const unauthenticated = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/processes`,
      { body: "{}", method: "POST" }
    );
    assert.equal(unauthenticated.status, 401);

    const invalidScope = await fetch(
      `${baseUrl}/assignments/INVALID/processes`,
      {
        body: JSON.stringify({ launchId: "valid-launch" }),
        headers: {
          Authorization: "Bearer fixture-runner-token",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(invalidScope.status, 400);
    assert.deepEqual(await invalidScope.json(), {
      error: "invalid_process_scope"
    });

    const wrongToken = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/processes`,
      {
        body: JSON.stringify({ launchId: "valid-launch" }),
        headers: {
          Authorization: "Bearer wrong-token",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(wrongToken.status, 403);

    const unknownField = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/processes`,
      {
        body: JSON.stringify({
          command: ["do-not-run"],
          launchId: "valid-launch"
        }),
        headers: {
          Authorization: "Bearer fixture-runner-token",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(unknownField.status, 400);
    assert.deepEqual(await unknownField.json(), {
      error: "invalid_process_scope"
    });

    const arbitraryInteractiveCommand = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/processes`,
      {
        body: JSON.stringify({
          attributes: { provider: "codex" },
          command: {
            arguments: ["runner-process-ok"],
            environment: [],
            executable: "printf",
            workingDirectory: "/workspace"
          },
          purpose: "agent",
          runtimeSessionId: "valid-runtime-session"
        }),
        headers: {
          Authorization: "Bearer fixture-runner-token",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(arbitraryInteractiveCommand.status, 400);
    assert.deepEqual(await arbitraryInteractiveCommand.json(), {
      error: "invalid_process_policy"
    });

    const injectedAgentEnvironment = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/processes`,
      {
        body: JSON.stringify({
          attributes: { provider: "codex" },
          command: {
            arguments: ["app-server"],
            environment: [
              "LD_PRELOAD=",
              "NO_BROWSER=1",
              "OPENAI_API_KEY=long-lived-secret",
              "TUTTI_AGENT_ROUTING=1"
            ],
            executable: "codex",
            workingDirectory: "/workspace"
          },
          purpose: "agent",
          runtimeSessionId: "injected-environment"
        }),
        headers: {
          Authorization: "Bearer fixture-runner-token",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(injectedAgentEnvironment.status, 400);
    assert.deepEqual(await injectedAgentEnvironment.json(), {
      error: "invalid_process_policy"
    });
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(child);
  }
});

test("enterprise Docker simulation runner starts and stops each launch generation idempotently", async (t) => {
  const port = await reserveLoopbackPort();
  const root = await mkdtemp(join(tmpdir(), "tutti-runner-fixture-test-"));
  const binDirectory = join(root, "bin");
  const dockerPath = join(binDirectory, "docker");
  const dockerLogPath = join(root, "docker.jsonl");
  await mkdir(binDirectory, { recursive: true });
  await writeFile(
    dockerPath,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(process.env.FAKE_DOCKER_LOG, `${JSON.stringify(args)}\\n`);",
      'if (args[0] === "run") process.stdout.write("a".repeat(64));'
    ].join("\n") + "\n"
  );
  await chmod(dockerPath, 0o755);
  t.after(() => rm(root, { force: true, recursive: true }));

  const baseUrl = `http://localhost:${port}`;
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "runnerd", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        FAKE_DOCKER_LOG: dockerLogPath,
        PATH: `${binDirectory}:${process.env.PATH}`,
        PORT: String(port)
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    await waitForHealthyUrl(`${baseUrl}/health`, child);
    const start = () =>
      fetch(`${baseUrl}/assignments/assignment-local-demo/processes`, {
        body: JSON.stringify({ launchId: "launch-idempotent" }),
        headers: {
          Authorization: "Bearer fixture-runner-token",
          "Content-Type": "application/json"
        },
        method: "POST"
      });
    const first = await start();
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    assert.equal(firstBody.state, "active");

    const replay = await start();
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), firstBody);

    const stopUrl = `${baseUrl}/assignments/assignment-local-demo/processes/${firstBody.processId}`;
    const stop = () =>
      fetch(stopUrl, {
        headers: { Authorization: "Bearer fixture-runner-token" },
        method: "DELETE"
      });
    const firstStop = await stop();
    assert.equal(firstStop.status, 200);
    assert.equal((await firstStop.json()).state, "exited");
    const stopReplay = await stop();
    assert.equal(stopReplay.status, 200);
    assert.equal((await stopReplay.json()).state, "exited");

    const exitedReplay = await start();
    assert.equal(exitedReplay.status, 200);
    assert.equal((await exitedReplay.json()).state, "exited");

    const dockerCalls = (await readFile(dockerLogPath, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(dockerCalls.length, 2);
    assert.equal(dockerCalls[0][0], "run");
    assert.equal(dockerCalls[1][0], "kill");
    const networkIndex = dockerCalls[0].indexOf("--network");
    const labelValues = dockerCalls[0]
      .flatMap((value, index, values) =>
        value === "--label" ? [values[index + 1]] : []
      )
      .filter(Boolean);
    assert.deepEqual(labelValues, [
      "tutti.sim.assignment=assignment-local-demo",
      "tutti.sim.launch=launch-idempotent",
      `tutti.sim.process=${firstBody.processId}`
    ]);
    assert.deepEqual(dockerCalls[0].slice(networkIndex, networkIndex + 4), [
      "--network",
      "none",
      "--read-only",
      "--cap-drop"
    ]);
    assert.equal(dockerCalls[0].includes("ALL"), true);
    assert.equal(dockerCalls[0].includes("no-new-privileges"), true);
    assert.equal(dockerCalls[0].includes("65532:65532"), true);
    assert.equal(
      dockerCalls[0].includes(
        "alpine:3.22.1@sha256:4bcff63911fcb4448bd4fdacec207030997caf25e9bea4045fa6c8c44de311d1"
      ),
      true
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(child);
  }
});

test("enterprise Docker simulation gateway keeps the assignment and capability scope fixed", async () => {
  const port = await reserveLoopbackPort();
  const tuttidPort = await reserveLoopbackPort();
  const baseUrl = `http://localhost:${port}`;
  const tuttidBaseUrl = `http://localhost:${tuttidPort}`;
  const tuttid = spawn(
    process.execPath,
    [join(simulationRoot, "tuttid-fixture", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: { ...process.env, PORT: String(tuttidPort) },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(port),
        TUTTID_URL: tuttidBaseUrl
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    await waitForHealthyUrl(`${tuttidBaseUrl}/health`, tuttid);
    await waitForHealthyUrl(`${baseUrl}/health`, child);
    const assignment = await fetch(
      `${baseUrl}/api/v1/assignments/assignment-local-demo`,
      { headers: { Authorization: "Bearer fixture" } }
    );
    assert.equal(assignment.status, 200);
    const body = await assignment.json();
    assert.equal(body.assignmentId, "assignment-local-demo");
    assert.deepEqual(body.capabilities, [
      "agent",
      "files",
      "git",
      "merge-request",
      "preview",
      "terminal"
    ]);

    const otherAssignment = await fetch(
      `${baseUrl}/api/v1/assignments/assignment-other`,
      { headers: { Authorization: "Bearer fixture" } }
    );
    assert.equal(otherAssignment.status, 404);

    const invalidTicket = await fetch(
      `${baseUrl}/api/v1/assignments/assignment-local-demo/ws-ticket`,
      {
        body: JSON.stringify({ route: "unknown" }),
        headers: {
          Authorization: "Bearer fixture",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(invalidTicket.status, 400);

    const ticketResponse = await fetch(
      `${baseUrl}/api/v1/assignments/assignment-local-demo/ws-ticket`,
      {
        body: JSON.stringify({ route: "events" }),
        headers: {
          Authorization: "Bearer fixture",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(ticketResponse.status, 201);
    const ticket = await ticketResponse.json();
    assert.match(ticket.ticket, /^[A-Za-z0-9_-]{32}$/u);
    assert.equal(ticket.websocketUrl.includes("fixture"), false);
    assert.equal(
      new URL(ticket.websocketUrl).searchParams.get("ticket"),
      ticket.ticket
    );

    const malformedHandshake = await performWebSocketUpgrade(
      ticket.websocketUrl,
      { key: "invalid" }
    );
    assert.equal(malformedHandshake.status, 400);

    const wrongRoute = new URL(ticket.websocketUrl);
    wrongRoute.pathname = wrongRoute.pathname.replace(
      /\/events$/u,
      "/terminal"
    );
    assert.equal((await performWebSocketUpgrade(wrongRoute)).status, 403);

    const wrongAssignment = new URL(ticket.websocketUrl);
    wrongAssignment.pathname = wrongAssignment.pathname.replace(
      "/assignment-local-demo/",
      "/assignment-other/"
    );
    assert.equal((await performWebSocketUpgrade(wrongAssignment)).status, 403);

    assert.equal(
      (await performWebSocketUpgrade(ticket.websocketUrl)).status,
      101
    );
    assert.equal(
      (await performWebSocketUpgrade(ticket.websocketUrl)).status,
      409
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await Promise.all([stopChild(child), stopChild(tuttid)]);
  }
});

test("enterprise Docker simulation Gateway forwards fixed MR ensure with service auth", async () => {
  const brokerPort = await reserveLoopbackPort();
  const gatewayPort = await reserveLoopbackPort();
  const repositoryRoot = await mkdtemp(
    join(tmpdir(), "tutti-enterprise-gateway-mr-test-")
  );
  const brokerBaseUrl = `http://localhost:${brokerPort}`;
  const gatewayBaseUrl = `http://localhost:${gatewayPort}`;
  const broker = spawn(
    process.execPath,
    [join(simulationRoot, "gitlab-broker", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(brokerPort),
        REPOSITORY_ROOT: repositoryRoot
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const gateway = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        FIXTURE_BEARER_TOKEN: "fixture-gateway-user-token",
        GITLAB_BROKER_TOKEN: "fixture-gitlab-broker-token",
        GITLAB_BROKER_URL: brokerBaseUrl,
        PORT: String(gatewayPort)
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  for (const child of [broker, gateway]) {
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
  }

  try {
    await Promise.all([
      waitForHealthyUrl(`${brokerBaseUrl}/health`, broker),
      waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway)
    ]);
    const ensureUrl = `${gatewayBaseUrl}/api/v1/assignments/assignment-local-demo/merge-request/ensure`;
    const validIntent = (idempotencyKey = "gateway-mr-ensure-0001") => ({
      assignmentId: "assignment-local-demo",
      correlation: { correlationId: "gateway-mr-correlation-0001" },
      idempotencyKey
    });
    const request = (
      body = validIntent(),
      idempotencyKey = "gateway-mr-ensure-0001"
    ) =>
      fetch(ensureUrl, {
        body: JSON.stringify(body),
        headers: {
          Authorization: "Bearer fixture-gateway-user-token",
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey
        },
        method: "POST"
      });

    const invalid = await request({
      ...validIntent(),
      sourceBranch: "attacker-controlled"
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), {
      error: "invalid_merge_request_intent"
    });
    assert.deepEqual(await readdir(repositoryRoot), []);

    const mismatchedIdempotency = await request(
      validIntent("gateway-mr-body-mismatch-0001"),
      "gateway-mr-header-mismatch-0001"
    );
    assert.equal(mismatchedIdempotency.status, 400);
    assert.deepEqual(await mismatchedIdempotency.json(), {
      error: "invalid_merge_request_intent"
    });
    const widenedCorrelation = await request({
      ...validIntent(),
      correlation: {
        correlationId: "gateway-mr-correlation-0001",
        oidcSubject: "attacker-controlled"
      }
    });
    assert.equal(widenedCorrelation.status, 400);
    assert.deepEqual(await widenedCorrelation.json(), {
      error: "invalid_merge_request_intent"
    });
    assert.deepEqual(await readdir(repositoryRoot), []);

    const foreign = await fetch(
      `${gatewayBaseUrl}/api/v1/assignments/assignment-other/merge-request/ensure`,
      {
        body: "{}",
        headers: {
          Authorization: "Bearer fixture-gateway-user-token",
          "Content-Type": "application/json",
          "Idempotency-Key": "gateway-mr-foreign-0001"
        },
        method: "POST"
      }
    );
    assert.equal(foreign.status, 404);
    assert.deepEqual(await readdir(repositoryRoot), []);

    const first = await request();
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    assertAssignmentMergeRequestEnsureContract(firstBody);
    assert.deepEqual(Object.keys(firstBody).sort(), ["projection", "receipt"]);
    assert.equal(firstBody.projection.assignmentId, "assignment-local-demo");
    assert.equal(
      firstBody.projection.auditRecordId,
      firstBody.receipt.auditRecordId
    );
    assert.equal(firstBody.projection.status, "open");
    assert.equal(firstBody.projection.mergeRequestId, "1");
    assert.equal(firstBody.projection.updatedAt, firstBody.receipt.completedAt);
    assert.match(firstBody.projection.url, /^https:\/\//u);
    assert.equal(firstBody.receipt.assignmentId, "assignment-local-demo");
    assert.equal(firstBody.receipt.operation, "merge-request-ensure");
    assert.equal(firstBody.receipt.outcome, "applied");
    assert.equal(firstBody.receipt.idempotencyKey, "gateway-mr-ensure-0001");
    assert.match(
      firstBody.receipt.requestFingerprint,
      /^sha256:[0-9a-f]{64}$/u
    );
    assert.equal(
      firstBody.projection.sourceBranch,
      "sandbox/intern-local/assignment-local-demo"
    );
    assert.equal(firstBody.projection.targetBranch, "main");

    const replay = await request();
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assertAssignmentMergeRequestEnsureContract(replayBody);
    assert.equal(replayBody.receipt.outcome, "replayed");
    assert.deepEqual(replayBody.projection, firstBody.projection);
    assert.equal(
      replayBody.receipt.auditRecordId,
      firstBody.receipt.auditRecordId
    );
    assert.equal(replayBody.receipt.completedAt, firstBody.receipt.completedAt);
    assert.equal(output.includes("fixture-gateway-user-token"), false);
    assert.equal(output.includes("fixture-gitlab-broker-token"), false);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await Promise.all([stopChild(gateway), stopChild(broker)]);
    await rm(repositoryRoot, { force: true, recursive: true });
  }
});

test("enterprise Docker simulation Gateway enforces output promotion approval and metadata audit", async () => {
  const gatewayPort = await reserveLoopbackPort();
  const gatewayBaseUrl = `http://localhost:${gatewayPort}`;
  const gateway = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        FIXTURE_ADMIN_BEARER_TOKEN: "fixture-manager-token",
        FIXTURE_BEARER_TOKEN: "fixture-intern-token",
        PORT: String(gatewayPort)
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  gateway.stdout.on("data", (chunk) => {
    output += chunk;
  });
  gateway.stderr.on("data", (chunk) => {
    output += chunk;
  });

  const postJson = (url, token, idempotencyKey, body) =>
    fetch(url, {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})
      },
      method: "POST"
    });

  try {
    await waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway);
    const assignmentId = "assignment-local-demo";
    const promotionUrl = `${gatewayBaseUrl}/api/v1/assignments/${assignmentId}/output-promotions`;
    const requestKey = "promotion-request-key-0001";
    const promotionRequest = {
      assignmentId,
      contentSha256: `sha256:${"a".repeat(64)}`,
      correlation: { correlationId: "promotion-request-correlation-0001" },
      expectedAssignmentVersion: 1,
      idempotencyKey: requestKey,
      outputPath: `/workspace/outputs/${assignmentId}/result.json`
    };

    const first = await postJson(
      promotionUrl,
      "fixture-intern-token",
      requestKey,
      promotionRequest
    );
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    assertSandboxContract("decodeOutputPromotionResult", firstBody);
    assert.equal(firstBody.promotion.status, "requested");
    assert.equal(firstBody.promotion.version, 1);
    assert.equal(firstBody.receipt.operation, "output-promotion-request");
    assert.equal(firstBody.receipt.outcome, "applied");

    const replay = await postJson(
      promotionUrl,
      "fixture-intern-token",
      requestKey,
      promotionRequest
    );
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assertSandboxContract("decodeOutputPromotionResult", replayBody);
    assert.equal(replayBody.receipt.outcome, "replayed");
    assert.deepEqual(replayBody.promotion, firstBody.promotion);
    assert.equal(
      replayBody.receipt.auditRecordId,
      firstBody.receipt.auditRecordId
    );

    const conflict = await postJson(
      promotionUrl,
      "fixture-intern-token",
      requestKey,
      { ...promotionRequest, contentSha256: `sha256:${"b".repeat(64)}` }
    );
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), {
      error: "idempotency_key_conflict"
    });

    const pathEscape = await postJson(
      promotionUrl,
      "fixture-intern-token",
      "promotion-path-escape-0001",
      {
        ...promotionRequest,
        idempotencyKey: "promotion-path-escape-0001",
        outputPath: `/workspace/outputs/${assignmentId}/../secret.json`
      }
    );
    assert.equal(pathEscape.status, 409);
    assert.deepEqual(await pathEscape.json(), {
      error: "invalid_promotion_request"
    });

    const decisionKey = "promotion-decision-key-0001";
    const decisionUrl = `${promotionUrl}/${firstBody.promotion.id}/decision`;
    const decision = {
      assignmentId,
      correlation: { correlationId: "promotion-decision-correlation-0001" },
      decision: "approve",
      expectedVersion: 1,
      idempotencyKey: decisionKey,
      promotionId: firstBody.promotion.id
    };
    const userDecision = await postJson(
      decisionUrl,
      "fixture-intern-token",
      decisionKey,
      decision
    );
    assert.equal(userDecision.status, 403);
    assert.deepEqual(await userDecision.json(), { error: "forbidden" });

    const approved = await postJson(
      decisionUrl,
      "fixture-manager-token",
      decisionKey,
      decision
    );
    assert.equal(approved.status, 200);
    const approvedBody = await approved.json();
    assertSandboxContract("decodeOutputPromotionResult", approvedBody);
    assert.equal(approvedBody.promotion.status, "approved");
    assert.equal(approvedBody.promotion.version, 2);
    assert.equal(approvedBody.promotion.decidedBySubject, "manager-local");
    assert.match(
      approvedBody.promotion.targetDatasetVersion,
      /^fixture-promoted-promotion-1-v2$/u
    );
    assert.equal(approvedBody.receipt.operation, "output-promotion-decision");

    const replayedDecision = await postJson(
      decisionUrl,
      "fixture-manager-token",
      decisionKey,
      decision
    );
    assert.equal(replayedDecision.status, 200);
    const replayedDecisionBody = await replayedDecision.json();
    assertSandboxContract("decodeOutputPromotionResult", replayedDecisionBody);
    assert.equal(replayedDecisionBody.receipt.outcome, "replayed");
    assert.deepEqual(replayedDecisionBody.promotion, approvedBody.promotion);

    const changedDecision = await postJson(
      decisionUrl,
      "fixture-manager-token",
      decisionKey,
      { ...decision, decision: "reject" }
    );
    assert.equal(changedDecision.status, 409);
    assert.deepEqual(await changedDecision.json(), {
      error: "idempotency_key_conflict"
    });

    const auditUrl = `${gatewayBaseUrl}/api/v1/assignments/${assignmentId}/audit/query`;
    const auditQuery = {
      assignmentId,
      categories: ["output-promotion"],
      limit: 1
    };
    const userAudit = await postJson(
      auditUrl,
      "fixture-intern-token",
      null,
      auditQuery
    );
    assert.equal(userAudit.status, 403);

    const firstAudit = await postJson(
      auditUrl,
      "fixture-manager-token",
      null,
      auditQuery
    );
    assert.equal(firstAudit.status, 200);
    const firstAuditBody = await firstAudit.json();
    assertSandboxContract("decodeAssignmentAuditMetadataPage", firstAuditBody);
    assert.equal(firstAuditBody.records.length, 1);
    assert.equal(firstAuditBody.records[0].action, "request");
    assert.match(firstAuditBody.nextCursor, /^cursor:\d+$/u);

    const secondAudit = await postJson(
      auditUrl,
      "fixture-manager-token",
      null,
      { ...auditQuery, afterCursor: firstAuditBody.nextCursor }
    );
    assert.equal(secondAudit.status, 200);
    const secondAuditBody = await secondAudit.json();
    assertSandboxContract("decodeAssignmentAuditMetadataPage", secondAuditBody);
    assert.equal(secondAuditBody.records.length, 1);
    assert.equal(secondAuditBody.records[0].action, "approve");
    assert.equal(Object.hasOwn(secondAuditBody, "nextCursor"), false);
    const auditText = JSON.stringify([firstAuditBody, secondAuditBody]);
    assert.equal(auditText.includes("result.json"), false);
    assert.equal(auditText.includes("sha256:"), false);
    assert.equal(output.includes("fixture-intern-token"), false);
    assert.equal(output.includes("fixture-manager-token"), false);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(gateway);
  }
});

test("enterprise Docker simulation Gateway enforces lifecycle CAS and idempotent replay", async () => {
  const gatewayPort = await reserveLoopbackPort();
  const gatewayBaseUrl = `http://localhost:${gatewayPort}`;
  const gateway = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        FIXTURE_BEARER_TOKEN: "fixture-lifecycle-token",
        PORT: String(gatewayPort)
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  gateway.stdout.on("data", (chunk) => {
    output += chunk;
  });
  gateway.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const assignmentId = "assignment-lifecycle-demo";
  const lifecycleUrl = `${gatewayBaseUrl}/api/v1/assignments/${assignmentId}/lifecycle`;
  const postLifecycle = (token, key, body) =>
    fetch(lifecycleUrl, {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": key
      },
      method: "POST"
    });

  try {
    await waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway);
    const firstKey = "lifecycle-provision-0001";
    const firstRequest = {
      action: "provision",
      assignmentId,
      correlation: { correlationId: "lifecycle-provision-correlation" },
      expectedState: "draft",
      expectedVersion: 0,
      idempotencyKey: firstKey
    };
    const first = await postLifecycle(
      "fixture-lifecycle-token",
      firstKey,
      firstRequest
    );
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    assertSandboxContract("decodeAssignmentLifecycleResult", firstBody);
    assert.equal(firstBody.assignment.state, "provisioning");
    assert.equal(firstBody.assignment.version, 1);
    assert.equal(firstBody.receipt.fromState, "draft");
    assert.equal(firstBody.receipt.toState, "provisioning");
    assert.equal(firstBody.receipt.outcome, "applied");
    assert.equal(
      firstBody.assignment.lastMutationAudit.auditRecordId,
      firstBody.receipt.auditRecordId
    );

    const replay = await postLifecycle(
      "fixture-lifecycle-token",
      firstKey,
      firstRequest
    );
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assertSandboxContract("decodeAssignmentLifecycleResult", replayBody);
    assert.equal(replayBody.receipt.outcome, "replayed");
    assert.deepEqual(replayBody.assignment, firstBody.assignment);

    const idempotencyConflict = await postLifecycle(
      "fixture-lifecycle-token",
      firstKey,
      { ...firstRequest, expectedVersion: 1 }
    );
    assert.equal(idempotencyConflict.status, 409);
    assert.deepEqual(await idempotencyConflict.json(), {
      error: "idempotency_key_conflict"
    });

    const casConflictKey = "lifecycle-cas-conflict-0001";
    const casConflict = await postLifecycle(
      "fixture-lifecycle-token",
      casConflictKey,
      {
        action: "mark-ready",
        assignmentId,
        correlation: { correlationId: "lifecycle-cas-conflict" },
        expectedState: "provisioning",
        expectedVersion: 0,
        idempotencyKey: casConflictKey
      }
    );
    assert.equal(casConflict.status, 409);
    assert.deepEqual(await casConflict.json(), {
      error: "assignment_version_conflict"
    });

    const transitions = [
      ["mark-ready", "provisioning", "ready"],
      ["start", "ready", "running"],
      ["pause", "running", "paused"],
      ["resume", "paused", "running"],
      ["close", "running", "closed"],
      ["retain", "closed", "retained"],
      ["delete", "retained", "deleted"]
    ];
    let version = 1;
    for (const [index, [action, fromState, toState]] of transitions.entries()) {
      const idempotencyKey = `lifecycle-${action}-${String(index + 2).padStart(4, "0")}`;
      const response = await postLifecycle(
        "fixture-lifecycle-token",
        idempotencyKey,
        {
          action,
          assignmentId,
          correlation: { correlationId: `lifecycle-${action}-correlation` },
          expectedState: fromState,
          expectedVersion: version,
          idempotencyKey
        }
      );
      assert.equal(response.status, 201, action);
      const body = await response.json();
      assertSandboxContract("decodeAssignmentLifecycleResult", body);
      assert.equal(body.assignment.state, toState);
      assert.equal(body.assignment.version, version + 1);
      assert.equal(body.receipt.fromState, fromState);
      assert.equal(body.receipt.toState, toState);
      assert.equal(body.receipt.previousVersion, version);
      assert.equal(body.receipt.resultingVersion, version + 1);
      version += 1;
    }
    assert.equal(version, 8);
    assert.equal(output.includes("fixture-lifecycle-token"), false);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(gateway);
  }
});

test("enterprise Docker simulation control plane persists lifecycle receipts across Gateway restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "tutti-control-plane-durable-"));
  const controlPlanePort = await reserveLoopbackPort();
  const gatewayPort = await reserveLoopbackPort();
  const controlPlaneBaseUrl = `http://localhost:${controlPlanePort}`;
  const gatewayBaseUrl = `http://localhost:${gatewayPort}`;
  const assignmentId = "assignment-lifecycle-demo";
  const idempotencyKey = "durable-lifecycle-provision-01";
  const requestBody = {
    action: "provision",
    assignmentId,
    correlation: { correlationId: "durable-lifecycle-correlation" },
    expectedState: "draft",
    expectedVersion: 0,
    idempotencyKey
  };
  const controlPlane = spawn(
    process.execPath,
    [join(simulationRoot, "control-plane", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        CONTROL_PLANE_TOKEN: "durable-control-plane-token",
        DATABASE_PATH: join(root, "control-plane.sqlite"),
        PORT: String(controlPlanePort)
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let gateway;
  const startGateway = () =>
    spawn(process.execPath, [join(simulationRoot, "gateway", "server.mjs")], {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        CONTROL_PLANE_TOKEN: "durable-control-plane-token",
        CONTROL_PLANE_URL: controlPlaneBaseUrl,
        PORT: String(gatewayPort)
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
  const post = () =>
    fetch(`${gatewayBaseUrl}/api/v1/assignments/${assignmentId}/lifecycle`, {
      body: JSON.stringify(requestBody),
      headers: {
        Authorization: "Bearer fixture",
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey
      },
      method: "POST"
    });

  try {
    await waitForHealthyUrl(`${controlPlaneBaseUrl}/health`, controlPlane);
    gateway = startGateway();
    await waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway);
    const first = await post();
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    assertSandboxContract("decodeAssignmentLifecycleResult", firstBody);
    await stopChild(gateway);
    gateway = startGateway();
    await waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway);
    const replay = await post();
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assertSandboxContract("decodeAssignmentLifecycleResult", replayBody);
    assert.equal(replayBody.receipt.outcome, "replayed");
    assert.deepEqual(replayBody.assignment, firstBody.assignment);
    assert.equal(
      replayBody.receipt.auditRecordId,
      firstBody.receipt.auditRecordId
    );
  } finally {
    if (gateway) await stopChild(gateway).catch(() => {});
    await stopChild(controlPlane);
    await rm(root, { force: true, recursive: true });
  }
});

test("enterprise Docker simulation Gateway exposes the strict V1 WebSocket ticket envelope", async () => {
  const gatewayPort = await reserveLoopbackPort();
  const gatewayBaseUrl = `http://localhost:${gatewayPort}`;
  const gateway = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        FIXTURE_BEARER_TOKEN: "fixture-ticket-contract-token",
        PORT: String(gatewayPort)
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  gateway.stdout.on("data", (chunk) => {
    output += chunk;
  });
  gateway.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const assignmentId = "assignment-local-demo";
  const ticketUrl = `${gatewayBaseUrl}/api/v1/assignments/${assignmentId}/ws-ticket-v1`;
  const idempotencyKey = "ticket-contract-events-0001";
  const request = {
    assignmentId,
    channel: "events",
    correlation: { correlationId: "ticket-contract-correlation-0001" },
    idempotencyKey
  };
  const post = (body, key = idempotencyKey) =>
    fetch(ticketUrl, {
      body: JSON.stringify(body),
      headers: {
        Authorization: "Bearer fixture-ticket-contract-token",
        "Content-Type": "application/json",
        "Idempotency-Key": key
      },
      method: "POST"
    });

  try {
    await waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway);
    const issued = await post(request);
    assert.equal(issued.status, 201);
    const issuedBody = await issued.json();
    assertSandboxContract("decodeAssignmentWebSocketTicketResult", issuedBody);
    assert.equal(issuedBody.ticket.channel, "events");
    assert.equal(issuedBody.ticket.outcome, "issued");
    assert.equal(issuedBody.receipt.operation, "websocket-ticket");
    assert.equal(issuedBody.receipt.outcome, "applied");
    assert.match(issuedBody.ticket.url, /^wss:\/\/gateway\.example\.test\//u);
    assert.equal(
      issuedBody.ticket.auditRecordId,
      issuedBody.receipt.auditRecordId
    );

    const replayed = await post(request);
    assert.equal(replayed.status, 200);
    const replayedBody = await replayed.json();
    assertSandboxContract(
      "decodeAssignmentWebSocketTicketResult",
      replayedBody
    );
    assert.equal(replayedBody.ticket.outcome, "replayed");
    assert.equal(replayedBody.receipt.outcome, "replayed");
    assert.equal(replayedBody.ticket.ticketId, issuedBody.ticket.ticketId);
    assert.equal(
      replayedBody.receipt.auditRecordId,
      issuedBody.receipt.auditRecordId
    );

    const terminalWithoutSession = await post(
      {
        ...request,
        channel: "terminal",
        idempotencyKey: "ticket-contract-terminal-0001"
      },
      "ticket-contract-terminal-0001"
    );
    assert.equal(terminalWithoutSession.status, 400);
    assert.deepEqual(await terminalWithoutSession.json(), {
      error: "invalid_ticket_session_scope"
    });

    const eventWithSession = await post(
      {
        ...request,
        idempotencyKey: "ticket-contract-event-session-01",
        sessionId: "terminal-session-1"
      },
      "ticket-contract-event-session-01"
    );
    assert.equal(eventWithSession.status, 400);
    assert.deepEqual(await eventWithSession.json(), {
      error: "invalid_ticket_session_scope"
    });

    const terminal = await post(
      {
        ...request,
        afterSeq: 7,
        channel: "terminal",
        idempotencyKey: "ticket-contract-terminal-0002",
        sessionId: "terminal-session-1"
      },
      "ticket-contract-terminal-0002"
    );
    assert.equal(terminal.status, 201);
    const terminalBody = await terminal.json();
    assertSandboxContract(
      "decodeAssignmentWebSocketTicketResult",
      terminalBody
    );
    assert.equal(terminalBody.ticket.channel, "terminal");
    assert.equal(terminalBody.ticket.sessionId, "terminal-session-1");
    assert.equal(terminalBody.ticket.afterSeq, 7);
    assert.equal(output.includes("fixture-ticket-contract-token"), false);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(gateway);
  }
});

function assertAssignmentMergeRequestEnsureContract(value) {
  assertSandboxContract("decodeAssignmentMergeRequestEnsureResult", value);
}

function assertSandboxContract(decoderName, value) {
  assert.equal(
    new Set([
      "decodeAssignmentAuditMetadataPage",
      "decodeAssignmentLifecycleResult",
      "decodeAssignmentMergeRequestEnsureResult",
      "decodeAssignmentWebSocketTicketResult",
      "decodeOutputPromotionResult"
    ]).has(decoderName),
    true,
    "unsupported sandbox contract decoder"
  );
  const contractsUrl = pathToFileURL(
    join(
      workspaceRoot,
      "packages",
      "sandbox",
      "assignment-contracts",
      "src",
      "index.ts"
    )
  ).href;
  const source = [
    `import { ${decoderName} } from ${JSON.stringify(contractsUrl)};`,
    'let input = "";',
    "process.stdin.setEncoding('utf8');",
    "for await (const chunk of process.stdin) input += chunk;",
    `${decoderName}(JSON.parse(input));`
  ].join("\n");
  const result = spawnSync(
    process.execPath,
    [
      "--no-warnings",
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      source
    ],
    {
      encoding: "utf8",
      input: JSON.stringify(value),
      maxBuffer: 1024 * 1024
    }
  );
  assert.equal(
    result.status,
    0,
    `public sandbox contract ${decoderName} rejected Gateway response: ${result.stderr}`
  );
}

test("enterprise Docker simulation Gateway tickets expire before upgrade", async () => {
  const port = await reserveLoopbackPort();
  const baseUrl = `http://localhost:${port}`;
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: { ...process.env, PORT: String(port), TICKET_TTL_MS: "100" },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    await waitForHealthyUrl(`${baseUrl}/health`, child);
    const response = await fetch(
      `${baseUrl}/api/v1/assignments/assignment-local-demo/ws-ticket`,
      {
        body: JSON.stringify({ route: "terminal" }),
        headers: {
          Authorization: "Bearer fixture",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(response.status, 201);
    const { websocketUrl } = await response.json();
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    assert.equal((await performWebSocketUpgrade(websocketUrl)).status, 410);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(child);
  }
});

test("enterprise Docker simulation Gateway sends scoped WebSocket frames and rejects replay", async () => {
  const port = await reserveLoopbackPort();
  const tuttidPort = await reserveLoopbackPort();
  const baseUrl = `http://localhost:${port}`;
  const tuttidBaseUrl = `http://localhost:${tuttidPort}`;
  const tuttid = spawn(
    process.execPath,
    [join(simulationRoot, "tuttid-fixture", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: { ...process.env, PORT: String(tuttidPort) },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(port),
        TUTTID_URL: tuttidBaseUrl
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    await waitForHealthyUrl(`${tuttidBaseUrl}/health`, tuttid);
    await waitForHealthyUrl(`${baseUrl}/health`, child);
    await Promise.all([
      checkGatewayWebSocketFlow({ baseUrl, route: "events" }),
      checkGatewayWebSocketFlow({ baseUrl, route: "terminal" })
    ]);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await Promise.all([stopChild(child), stopChild(tuttid)]);
  }
});

test("enterprise Docker simulation internal tuttid peer requires its service token and assignment", async () => {
  const tuttidPort = await reserveLoopbackPort();
  const baseUrl = `http://localhost:${tuttidPort}`;
  const tuttid = spawn(
    process.execPath,
    [join(simulationRoot, "tuttid-fixture", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: { ...process.env, PORT: String(tuttidPort) },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  try {
    await waitForHealthyUrl(`${baseUrl}/health`, tuttid);
    const internalPath = (id) =>
      `ws://127.0.0.1:${tuttidPort}/internal/v1/assignments/${id}/events`;
    assert.equal(
      (await performWebSocketUpgrade(internalPath("assignment-local-demo")))
        .status,
      403
    );
    assert.equal(
      (
        await performWebSocketUpgrade(internalPath("assignment-local-demo"), {
          headers: { Authorization: "Bearer wrong-token" }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await performWebSocketUpgrade(internalPath("assignment-other"), {
          headers: { Authorization: "Bearer fixture-tuttid-token" }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await performWebSocketUpgrade(internalPath("assignment-local-demo"), {
          headers: { Authorization: "Bearer fixture-tuttid-token" }
        })
      ).status,
      101
    );
  } finally {
    await stopChild(tuttid);
  }
});

test("enterprise Docker simulation Gateway consumes a ticket when its internal peer is unavailable", async () => {
  const gatewayPort = await reserveLoopbackPort();
  const unavailablePort = await reserveLoopbackPort();
  const baseUrl = `http://localhost:${gatewayPort}`;
  const gateway = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(gatewayPort),
        TUTTID_URL: `http://127.0.0.1:${unavailablePort}`
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  try {
    await waitForHealthyUrl(`${baseUrl}/health`, gateway);
    const response = await fetch(
      `${baseUrl}/api/v1/assignments/assignment-local-demo/ws-ticket`,
      {
        body: JSON.stringify({ route: "events" }),
        headers: {
          Authorization: "Bearer fixture",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(response.status, 201);
    const { websocketUrl } = await response.json();
    assert.equal((await performWebSocketUpgrade(websocketUrl)).status, 502);
    assert.equal((await performWebSocketUpgrade(websocketUrl)).status, 409);
  } finally {
    await stopChild(gateway);
  }
});

test("enterprise Docker simulation exchanges a short assignment token for allowlisted synthetic LLM streams", async () => {
  const gatewayPort = await reserveLoopbackPort();
  const proxyPort = await reserveLoopbackPort();
  const gatewayBaseUrl = `http://localhost:${gatewayPort}`;
  const proxyBaseUrl = `http://localhost:${proxyPort}`;
  const sharedEnvironment = {
    ...process.env,
    LLM_TOKEN_SECRET: "fixture-llm-token-secret-32-bytes"
  };
  const gateway = spawn(
    process.execPath,
    [join(simulationRoot, "gateway", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...sharedEnvironment,
        LLM_TOKEN_TTL_MS: "500",
        PORT: String(gatewayPort)
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const proxy = spawn(
    process.execPath,
    [join(simulationRoot, "llm-proxy", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: { ...sharedEnvironment, PORT: String(proxyPort) },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  for (const child of [gateway, proxy]) {
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
  }

  try {
    await Promise.all([
      waitForHealthyUrl(`${gatewayBaseUrl}/health`, gateway),
      waitForHealthyUrl(`${proxyBaseUrl}/health`, proxy)
    ]);
    const evidence = await checkLlmProxyFlow({
      expiryDelayMs: 550,
      gatewayBaseUrl,
      proxyBaseUrl
    });
    assert.match(evidence.responsesRequestId, /^responses-req-/u);
    assert.match(evidence.messagesRequestId, /^messages-req-/u);
    for (const canary of evidence.sensitiveCanaries) {
      assert.equal(output.includes(canary), false);
    }
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await Promise.all([stopChild(gateway), stopChild(proxy)]);
  }
});

test("enterprise Docker simulation Git broker serves fixed-scope Smart HTTP", async () => {
  const port = await reserveLoopbackPort();
  const repositoryRoot = await mkdtemp(
    join(tmpdir(), "tutti-enterprise-git-smart-http-test-")
  );
  const baseUrl = `http://localhost:${port}`;
  const remoteUrl = `${baseUrl}/assignments/assignment-local-demo/git/smart/fixed-project.git`;
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "gitlab-broker", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(port),
        REPOSITORY_ROOT: repositoryRoot
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const runHttpGit = (arguments_, token = "fixture-gitlab-broker-token") =>
    spawnSync(
      "git",
      ["-c", `http.extraHeader=Authorization: Bearer ${token}`, ...arguments_],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1"
        }
      }
    );

  try {
    await waitForHealthyUrl(`${baseUrl}/health`, child);

    const wrongToken = runHttpGit(["ls-remote", remoteUrl], "wrong-token");
    assert.notEqual(wrongToken.status, 0);
    const foreignAssignment = runHttpGit([
      "ls-remote",
      remoteUrl.replace("assignment-local-demo", "assignment-other")
    ]);
    assert.notEqual(foreignAssignment.status, 0);
    assert.deepEqual(await readdir(repositoryRoot), []);

    const result = await checkGitSmartHttpFlow({ brokerBaseUrl: baseUrl });
    assert.match(result.revision, /^[0-9a-f]{40,64}$/u);
    assert.match(result.mainRevision, /^[0-9a-f]{40,64}$/u);
    assert.equal(output.includes("fixture-gitlab-broker-token"), false);
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(child);
    await rm(repositoryRoot, { force: true, recursive: true });
  }
});

test("enterprise Docker simulation Git broker fixes assignment and sandbox branch scope", async () => {
  const port = await reserveLoopbackPort();
  const repositoryRoot = await mkdtemp(
    join(tmpdir(), "tutti-enterprise-git-broker-test-")
  );
  const baseUrl = `http://localhost:${port}`;
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "gitlab-broker", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(port),
        REPOSITORY_ROOT: repositoryRoot
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    await waitForHealthyUrl(`${baseUrl}/health`, child);

    const unauthenticated = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/git/status`
    );
    assert.equal(unauthenticated.status, 401);

    const wrongToken = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/git/status`,
      { headers: { Authorization: "Bearer wrong-token" } }
    );
    assert.equal(wrongToken.status, 403);

    const foreignAssignment = await fetch(
      `${baseUrl}/assignments/assignment-other/git/status`,
      { headers: { Authorization: "Bearer fixture-gitlab-broker-token" } }
    );
    assert.equal(foreignAssignment.status, 404);
    assert.deepEqual(await foreignAssignment.json(), {
      error: "assignment_not_found"
    });
    assert.deepEqual(await readdir(repositoryRoot), []);

    const status = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/git/status`,
      {
        headers: {
          Authorization: "Bearer fixture-gitlab-broker-token"
        }
      }
    );
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      assignmentId: "assignment-local-demo",
      branch: "sandbox/intern-local/assignment-local-demo",
      staged: [],
      unstaged: [],
      untracked: []
    });

    const invalidDiffQuery = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/git/diff?staged=true&staged=false`,
      {
        headers: {
          Authorization: "Bearer fixture-gitlab-broker-token"
        }
      }
    );
    assert.equal(invalidDiffQuery.status, 400);

    const ensureUrl = `${baseUrl}/assignments/assignment-local-demo/git/mr/ensure`;
    const missingIdempotencyKey = await fetch(ensureUrl, {
      body: "{}",
      headers: {
        Authorization: "Bearer fixture-gitlab-broker-token",
        "Content-Type": "application/json"
      },
      method: "POST"
    });
    assert.equal(missingIdempotencyKey.status, 400);
    assert.deepEqual(await missingIdempotencyKey.json(), {
      error: "invalid_idempotency_key"
    });

    const ensure = (idempotencyKey, body = {}) =>
      fetch(ensureUrl, {
        body: JSON.stringify(body),
        headers: {
          Authorization: "Bearer fixture-gitlab-broker-token",
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey
        },
        method: "POST"
      });
    const invalidIntent = await ensure("mr-ensure-invalid-0001", {
      sourceBranch: "attacker-controlled"
    });
    assert.equal(invalidIntent.status, 400);
    assert.deepEqual(await invalidIntent.json(), {
      error: "invalid_merge_request_intent"
    });

    const firstEnsure = await ensure("mr-ensure-key-0001");
    assert.equal(firstEnsure.status, 201);
    const firstEnsureBody = await firstEnsure.json();
    assert.equal(firstEnsureBody.receipt.outcome, "applied");
    assert.match(
      firstEnsureBody.receipt.requestFingerprint,
      /^sha256:[0-9a-f]{64}$/u
    );
    assert.equal(firstEnsureBody.mergeRequest.targetBranch, "main");
    assert.equal(
      firstEnsureBody.mergeRequest.sourceBranch,
      "sandbox/intern-local/assignment-local-demo"
    );
    assert.equal(firstEnsureBody.mergeRequest.version, 1);

    const replay = await ensure("mr-ensure-key-0001");
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.receipt.outcome, "replayed");
    assert.deepEqual(replayBody.mergeRequest, firstEnsureBody.mergeRequest);

    const repositoryPath = join(repositoryRoot, "tutti-sim-gitlab-assignment");
    await writeFile(
      join(repositoryPath, "README.md"),
      "# Fixed assignment fixture\n\nUpdated by test.\n"
    );
    for (const arguments_ of [
      ["-C", repositoryPath, "add", "--", "README.md"],
      ["-C", repositoryPath, "commit", "-q", "-m", "fixture update"],
      [
        "-C",
        repositoryPath,
        "push",
        "-q",
        "origin",
        "refs/heads/sandbox/intern-local/assignment-local-demo"
      ]
    ]) {
      const git = spawnSync("git", arguments_, {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1"
        }
      });
      assert.equal(git.status, 0, git.stderr);
    }

    const conflict = await ensure("mr-ensure-key-0001");
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), {
      error: "idempotency_key_conflict"
    });

    const update = await ensure("mr-ensure-key-0002");
    assert.equal(update.status, 201);
    const updateBody = await update.json();
    assert.equal(updateBody.mergeRequest.version, 2);
    assert.notEqual(
      updateBody.mergeRequest.sourceRevision,
      firstEnsureBody.mergeRequest.sourceRevision
    );

    const mergeRequests = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/git/mr`,
      {
        headers: {
          Authorization: "Bearer fixture-gitlab-broker-token"
        }
      }
    );
    assert.equal(mergeRequests.status, 200);
    const mergeRequestBody = await mergeRequests.json();
    assert.equal(mergeRequestBody.mergeRequests.length, 1);
    assert.deepEqual(
      mergeRequestBody.mergeRequests[0],
      updateBody.mergeRequest
    );
    assert.equal(mergeRequestBody.mergeRequests[0].targetBranch, "main");
    assert.equal(
      mergeRequestBody.mergeRequests[0].sourceBranch,
      "sandbox/intern-local/assignment-local-demo"
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(child);
    await rm(repositoryRoot, { force: true, recursive: true });
  }
});

test("enterprise Docker simulation runner injects a fixed Codex provider and short LLM token", async (t) => {
  const runnerPort = await reserveLoopbackPort();
  const proxyPort = await reserveLoopbackPort();
  const root = await mkdtemp(join(tmpdir(), "tutti-runner-agent-policy-test-"));
  const binDirectory = join(root, "bin");
  const dockerPath = join(binDirectory, "docker");
  const dockerLogPath = join(root, "docker.jsonl");
  await mkdir(binDirectory, { recursive: true });
  await writeFile(
    dockerPath,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(process.env.FAKE_DOCKER_LOG, `${JSON.stringify(args)}\\n`);",
      'if (args[0] === "image") process.stdout.write("[]");'
    ].join("\n") + "\n"
  );
  await chmod(dockerPath, 0o755);
  t.after(() => rm(root, { force: true, recursive: true }));

  const proxy = spawn(
    process.execPath,
    [join(simulationRoot, "llm-proxy", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        ASSIGNMENT_ID: "assignment-local-demo",
        LLM_RESPONSES_MODELS: "gpt-5.5",
        LLM_TOKEN_EXCHANGE_TOKEN: "fixture-llm-exchange-token",
        LLM_TOKEN_SECRET: "fixture-llm-token-secret-32-bytes",
        PORT: String(proxyPort)
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const runner = spawn(
    process.execPath,
    [join(simulationRoot, "runnerd", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        FAKE_DOCKER_LOG: dockerLogPath,
        LLM_PROXY_URL: `http://127.0.0.1:${proxyPort}`,
        LLM_TOKEN_EXCHANGE_TOKEN: "fixture-llm-exchange-token",
        PATH: `${binDirectory}:${process.env.PATH}`,
        PORT: String(runnerPort),
        TUTTI_AGENT_RUNTIME_IMAGE: "fixture/agent-runtime:1"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  for (const child of [proxy, runner]) {
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
  }

  try {
    const proxyBaseUrl = `http://127.0.0.1:${proxyPort}`;
    const runnerBaseUrl = `http://127.0.0.1:${runnerPort}`;
    await Promise.all([
      waitForHealthyUrl(`${proxyBaseUrl}/health`, proxy),
      waitForHealthyUrl(`${runnerBaseUrl}/health`, runner)
    ]);
    const response = await fetch(
      `${runnerBaseUrl}/assignments/assignment-local-demo/processes`,
      {
        body: JSON.stringify({
          attributes: {
            agentSessionId: "agent-session",
            provider: "codex"
          },
          command: {
            arguments: ["app-server"],
            environment: [
              "LD_PRELOAD=",
              "NO_BROWSER=1",
              "TUTTI_AGENT_ROUTING=1",
              "TUTTI_WORKSPACE_ID=assignment-local-demo"
            ],
            executable: "codex",
            workingDirectory: "/workspace"
          },
          purpose: "agent",
          runtimeSessionId: "agent-runtime-policy"
        }),
        headers: {
          Authorization: "Bearer fixture-runner-token",
          "Content-Type": "application/json"
        },
        method: "POST"
      }
    );
    assert.equal(response.status, 201, output);
    const process = await response.json();
    assert.deepEqual(Object.keys(process).sort(), [
      "assignmentId",
      "launchId",
      "processId",
      "runtimeSessionId",
      "state"
    ]);
    assert.equal(process.assignmentId, "assignment-local-demo");
    assert.equal(process.launchId, "agent-runtime-policy");
    assert.equal(process.runtimeSessionId, "agent-runtime-policy");
    assert.match(process.processId, /^proc-[a-f0-9]{32}$/u);
    assert.equal(process.state, "active");

    let dockerCalls = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        dockerCalls = (await readFile(dockerLogPath, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(JSON.parse);
        if (dockerCalls.some((call) => call[0] === "run")) break;
      } catch {
        // The runner writes the inspection and run records asynchronously.
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    const dockerRun = dockerCalls.find((call) => call[0] === "run");
    assert.ok(
      dockerRun,
      `missing docker run call: ${JSON.stringify(dockerCalls)}`
    );
    const imageIndex = dockerRun.indexOf("fixture/agent-runtime:1");
    assert.ok(imageIndex > 0, JSON.stringify(dockerRun));
    assert.deepEqual(dockerRun.slice(imageIndex), [
      "fixture/agent-runtime:1",
      "app-server",
      "-c",
      'model_provider="tutti_sandbox"',
      "-c",
      'model_providers.tutti_sandbox.name="Tutti Sandbox"',
      "-c",
      `model_providers.tutti_sandbox.base_url=${JSON.stringify(`${proxyBaseUrl}/assignments/assignment-local-demo/v1`)}`,
      "-c",
      'model_providers.tutti_sandbox.env_key="OPENAI_API_KEY"',
      "-c",
      'model_providers.tutti_sandbox.wire_api="responses"'
    ]);
    assert.equal(
      dockerRun.some((value) => value.startsWith("OPENAI_BASE_URL=")),
      false
    );
    const apiKey = dockerRun.find((value) =>
      value.startsWith("OPENAI_API_KEY=")
    );
    assert.match(
      apiKey ?? "",
      /^OPENAI_API_KEY=[A-Za-z0-9_-]{20,1800}\.[A-Za-z0-9_-]{43}$/u
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await Promise.all([stopChild(proxy), stopChild(runner)]);
  }
});

test("enterprise Docker simulation seals an exact process generation before retry", async () => {
  const port = await reserveLoopbackPort();
  const baseUrl = `http://localhost:${port}`;
  const child = spawn(
    process.execPath,
    [join(simulationRoot, "runnerd", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: { ...process.env, PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  try {
    await waitForHealthyUrl(`${baseUrl}/health`, child);
    const headers = {
      Authorization: "Bearer fixture-runner-token",
      "Content-Type": "application/json"
    };
    const runtimeSessionId = "settled-generation";
    const settle = (body) =>
      fetch(
        `${baseUrl}/assignments/assignment-local-demo/process-settlements`,
        {
          body: JSON.stringify(body),
          headers,
          method: "POST"
        }
      );
    const first = await settle({
      metadata: { idempotencyKey: runtimeSessionId },
      runtimeSessionId
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), {
      runtimeSessionId,
      scopeId: "assignment-local-demo",
      sealed: true
    });

    const replay = await settle({
      metadata: { idempotencyKey: runtimeSessionId },
      runtimeSessionId
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), {
      runtimeSessionId,
      scopeId: "assignment-local-demo",
      sealed: true
    });

    const conflictingIdentity = await settle({
      expectedProcessId: "proc-not-this-generation",
      metadata: { idempotencyKey: runtimeSessionId },
      runtimeSessionId
    });
    assert.equal(conflictingIdentity.status, 409);
    assert.deepEqual(await conflictingIdentity.json(), {
      error: "process_settlement_identity_conflict"
    });

    const fencedStart = await fetch(
      `${baseUrl}/assignments/assignment-local-demo/processes`,
      {
        body: JSON.stringify({
          attributes: { provider: "codex" },
          command: {
            arguments: ["app-server"],
            environment: [
              "LD_PRELOAD=",
              "NO_BROWSER=1",
              "TUTTI_AGENT_ROUTING=1",
              "TUTTI_WORKSPACE_ID=assignment-local-demo"
            ],
            executable: "codex",
            workingDirectory: "/workspace"
          },
          purpose: "agent",
          runtimeSessionId
        }),
        headers,
        method: "POST"
      }
    );
    assert.equal(fencedStart.status, 409);
    assert.deepEqual(await fencedStart.json(), {
      error: "process_generation_settled"
    });
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${output.slice(-4_096)}`
    );
  } finally {
    await stopChild(child);
  }
});

test("enterprise Docker simulation runner dispatches only its scoped preview port", async () => {
  const previewPort = await reserveLoopbackPort();
  const runnerPort = await reserveLoopbackPort();
  const unavailablePort = await reserveLoopbackPort();
  const previewBaseUrl = `http://127.0.0.1:${previewPort}`;
  const runnerBaseUrl = `http://127.0.0.1:${runnerPort}`;
  const preview = spawn(
    process.execPath,
    [join(simulationRoot, "preview-fixture", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: { ...process.env, PORT: String(previewPort) },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  const runner = spawn(
    process.execPath,
    [join(simulationRoot, "runnerd", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PORT: String(runnerPort),
        PREVIEW_TARGET_HOST: "localhost"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  try {
    await Promise.all([
      waitForHealthyUrl(`${previewBaseUrl}/health`, preview),
      waitForHealthyUrl(`${runnerBaseUrl}/health`, runner)
    ]);
    const headers = {
      Authorization: "Bearer fixture-runner-token",
      "X-Tutti-Assignment-Id": "assignment-local-demo",
      "X-Tutti-Preview-Port": String(previewPort)
    };
    const page = await fetch(
      `${runnerBaseUrl}/assignments/assignment-local-demo/preview/ports/${previewPort}/api/state`,
      { headers }
    );
    assert.equal(page.status, 200);
    assert.equal((await page.json()).source, "preview-fixture");
    const missingScope = await fetch(
      `${runnerBaseUrl}/assignments/assignment-local-demo/preview/ports/${previewPort}/api/state`,
      { headers: { Authorization: headers.Authorization } }
    );
    assert.equal(missingScope.status, 403);
    const wrongPort = await fetch(
      `${runnerBaseUrl}/assignments/assignment-local-demo/preview/ports/${unavailablePort}/api/state`,
      {
        headers: {
          ...headers,
          "X-Tutti-Preview-Port": String(unavailablePort)
        }
      }
    );
    assert.equal(wrongPort.status, 502);
  } finally {
    await Promise.all([stopChild(preview), stopChild(runner)]);
  }
});

test("enterprise Docker simulation runner resolves assignment-container preview targets fail closed", async (t) => {
  const runnerPort = await reserveLoopbackPort();
  const root = await mkdtemp(join(tmpdir(), "tutti-runner-preview-mode-test-"));
  const binDirectory = join(root, "bin");
  const dockerPath = join(binDirectory, "docker");
  const dockerLogPath = join(root, "docker.jsonl");
  await mkdir(binDirectory, { recursive: true });
  await writeFile(
    dockerPath,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(process.env.FAKE_DOCKER_LOG, `${JSON.stringify(args)}\\n`);",
      'if (args[0] === "ps") process.stdout.write("abcdef123456\\n");',
      'if (args[0] === "inspect") process.stdout.write(JSON.stringify([{State:{Running:true},NetworkSettings:{Networks:{bridge:{IPAddress:"172.18.0.999"}}}}]));'
    ].join("\n") + "\n"
  );
  await chmod(dockerPath, 0o755);
  t.after(() => rm(root, { force: true, recursive: true }));

  const runner = spawn(
    process.execPath,
    [join(simulationRoot, "runnerd", "server.mjs")],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        FAKE_DOCKER_LOG: dockerLogPath,
        PATH: `${binDirectory}:${process.env.PATH}`,
        PORT: String(runnerPort),
        PREVIEW_TARGET_MODE: "assignment-containers"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  try {
    const runnerBaseUrl = `http://127.0.0.1:${runnerPort}`;
    await waitForHealthyUrl(`${runnerBaseUrl}/health`, runner);
    const response = await fetch(
      `${runnerBaseUrl}/assignments/assignment-local-demo/preview/ports/4173/`,
      {
        headers: {
          Authorization: "Bearer fixture-runner-token",
          "X-Tutti-Assignment-Id": "assignment-local-demo",
          "X-Tutti-Preview-Port": "4173"
        }
      }
    );
    assert.equal(response.status, 502);
    const calls = (await readFile(dockerLogPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
    assert.equal(
      calls.some((args) => args[0] === "ps"),
      true
    );
    assert.equal(
      calls.some((args) => args[0] === "inspect"),
      true
    );
  } finally {
    await stopChild(runner);
  }
});

test("enterprise Docker simulation sources are syntactically valid and scoped honestly", async () => {
  const modulePaths = await listModulePaths(simulationRoot);
  for (const modulePath of modulePaths) {
    const result = spawnSync(process.execPath, ["--check", modulePath], {
      cwd: workspaceRoot,
      encoding: "utf8"
    });
    assert.equal(
      result.status,
      0,
      `${modulePath} failed syntax validation:\n${result.stderr}`
    );
  }

  const readme = await readFile(join(simulationRoot, "README.md"), "utf8");
  const integration = await readFile(
    join(simulationRoot, "docs", "integration.md"),
    "utf8"
  );
  const certificateServer = await readFile(
    join(simulationRoot, "hsm", "server.mjs"),
    "utf8"
  );
  const runnerDockerfile = await readFile(
    join(simulationRoot, "runnerd", "Dockerfile"),
    "utf8"
  );
  const gitBrokerDockerfile = await readFile(
    join(simulationRoot, "gitlab-broker", "Dockerfile"),
    "utf8"
  );
  const certificateDockerfile = await readFile(
    join(simulationRoot, "hsm", "Dockerfile"),
    "utf8"
  );
  const gitBrokerServer = await readFile(
    join(simulationRoot, "gitlab-broker", "server.mjs"),
    "utf8"
  );
  const runnerServer = await readFile(
    join(simulationRoot, "runnerd", "server.mjs"),
    "utf8"
  );
  const previewDispatch = await readFile(
    join(simulationRoot, "runnerd", "preview-dispatch.mjs"),
    "utf8"
  );
  const llmProxyServer = await readFile(
    join(simulationRoot, "llm-proxy", "server.mjs"),
    "utf8"
  );
  const tuttidFixtureServer = await readFile(
    join(simulationRoot, "tuttid-fixture", "server.mjs"),
    "utf8"
  );
  const controlPlaneStore = await readFile(
    join(simulationRoot, "control-plane", "store.mjs"),
    "utf8"
  );
  assert.match(readme, /plaintext HTTP or WS/u);
  assert.match(readme, /host-root-equivalent/u);
  assert.match(integration, /Do not point the hardened Remote desktop/u);
  assert.doesNotMatch(integration, /WIN_CSC_LINK="https?:/u);
  assert.match(certificateServer, /\/signing-metadata/u);
  assert.doesNotMatch(certificateServer, /WIN_CSC_LINK/u);
  assert.match(runnerDockerfile, /FROM node:24-alpine/u);
  assert.match(runnerDockerfile, /apk add --no-cache docker-cli/u);
  assert.doesNotMatch(runnerServer, /alpine:latest/u);
  assert.match(runnerServer, /alpine:3\.22\.1@sha256:[a-f0-9]{64}/u);
  assert.match(runnerServer, /"--network",\s*"none"/u);
  assert.match(runnerServer, /"--cap-drop",\s*"ALL"/u);
  assert.match(runnerServer, /"no-new-privileges"/u);
  assert.match(runnerServer, /processesByLaunch/u);
  assert.match(runnerServer, /createAssignmentPreviewDispatch/u);
  assert.match(runnerServer, /assignment-containers/u);
  assert.match(runnerServer, /NetworkSettings/u);
  assert.match(previewDispatch, /PREVIEW_TARGET_HOST|targetHost/u);
  assert.match(previewDispatch, /x-tutti-preview-port/u);
  assert.match(previewDispatch, /connectTcp/u);
  assert.doesNotMatch(previewDispatch, /process.env.(HTTP|HTTPS)_PROXY/u);
  assert.match(llmProxyServer, /timingSafeEqual/u);
  assert.doesNotMatch(llmProxyServer, /api-new\.singularity-x\.ai/u);
  assert.match(tuttidFixtureServer, /timingSafeEqual/u);
  assert.match(tuttidFixtureServer, /fixture\.echo/u);
  assert.match(controlPlaneStore, /DatabaseSync/u);
  assert.match(controlPlaneStore, /BEGIN IMMEDIATE/u);
  assert.match(controlPlaneStore, /idempotency_key_conflict/u);
  const nodeBase =
    "node:24-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd";
  for (const directory of [
    "gateway",
    "gitlab-broker",
    "llm-proxy",
    "oidc",
    "runnerd",
    "control-plane",
    "tuttid-fixture"
  ]) {
    assert.match(
      await readFile(join(simulationRoot, directory, "Dockerfile"), "utf8"),
      new RegExp(
        `^FROM ${nodeBase.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`,
        "mu"
      )
    );
  }
  assert.match(
    certificateDockerfile,
    /^FROM alpine:3\.21@sha256:48b0309ca019d89d40f670aa1bc06e426dc0931948452e8491e3d65087abc07d$/mu
  );
  assert.match(gitBrokerDockerfile, /apk add --no-cache git git-daemon/u);
  assert.doesNotMatch(gitBrokerServer, /details:\s*error\.message/u);
  assert.match(gitBrokerServer, /--no-ext-diff/u);
  assert.match(gitBrokerServer, /sandbox\/\$\{sandboxUserSlug\}/u);
  assert.match(certificateDockerfile, /COPY[^\n]*code-signing\.ext/u);
});

function findDependencyCycles(services) {
  const cycles = [];
  const visiting = [];
  const visited = new Set();

  const visit = (serviceName) => {
    const cycleStart = visiting.indexOf(serviceName);
    if (cycleStart !== -1) {
      cycles.push([...visiting.slice(cycleStart), serviceName].join(" -> "));
      return;
    }
    if (visited.has(serviceName)) {
      return;
    }
    visiting.push(serviceName);
    const dependencies = services[serviceName]?.depends_on ?? {};
    const dependencyNames = Array.isArray(dependencies)
      ? dependencies
      : Object.keys(dependencies);
    for (const dependencyName of dependencyNames) {
      assert.ok(
        Object.hasOwn(services, dependencyName),
        `${serviceName} depends on unknown service ${dependencyName}`
      );
      visit(dependencyName);
    }
    visiting.pop();
    visited.add(serviceName);
  };

  for (const serviceName of Object.keys(services)) {
    visit(serviceName);
  }
  return cycles.sort();
}

function reserveLoopbackPort() {
  const server = createServer();
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolvePort(port);
      });
    });
  });
}

function performWebSocketUpgrade(
  value,
  { headers = {}, key = "dGhlIHNhbXBsZSBub25jZQ==" } = {}
) {
  const url = value instanceof URL ? value : new URL(value);
  return new Promise((resolveUpgrade, rejectUpgrade) => {
    const socket = connect({ host: "127.0.0.1", port: Number(url.port) });
    let response = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectUpgrade(new Error("WebSocket upgrade fixture timed out"));
    }, 3_000);
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      socket.write(
        [
          `GET ${url.pathname}${url.search} HTTP/1.1`,
          `Host: 127.0.0.1:${url.port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          ...Object.entries(headers).map(
            ([name, headerValue]) => `${name}: ${headerValue}`
          ),
          "",
          ""
        ].join("\r\n")
      );
    });
    socket.on("data", (chunk) => {
      response += chunk;
      if (!settled && response.includes("\r\n\r\n")) {
        const match = /^HTTP\/1\.1 (\d{3}) /u.exec(response);
        if (!match) return;
        settled = true;
        clearTimeout(timeout);
        socket.destroy();
        resolveUpgrade({ response, status: Number(match[1]) });
      }
    });
    socket.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      rejectUpgrade(error);
    });
    socket.once("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      const match = /^HTTP\/1\.1 (\d{3}) /u.exec(response);
      if (!match) {
        rejectUpgrade(
          new Error("WebSocket upgrade fixture returned no status")
        );
        return;
      }
      resolveUpgrade({ response, status: Number(match[1]) });
    });
  });
}

async function waitForHealthyOidc(issuer, child) {
  await waitForHealthyUrl(`${issuer}/.well-known/openid-configuration`, child);
}

async function waitForHealthyUrl(url, child) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`OIDC simulation exited with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(500)
      });
      if (response.ok) {
        return;
      }
    } catch {
      // Startup races are retried within the fixed deadline.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error("OIDC simulation did not become healthy");
}

function stopChild(child) {
  if (child.exitCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolveStop) => {
    const forceTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    child.once("exit", () => {
      clearTimeout(forceTimer);
      resolveStop();
    });
    child.kill("SIGTERM");
  });
}

async function listModulePaths(root) {
  const result = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      result.push(...(await listModulePaths(path)));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      result.push(path);
    }
  }
  return result.sort();
}
