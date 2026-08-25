#!/usr/bin/env bash
set -Eeuo pipefail

context=""
timeout_seconds=900

while (($# > 0)); do
  case "$1" in
    --context)
      (($# >= 2)) || exit 2
      context=$2
      shift 2
      ;;
    --timeout-seconds)
      (($# >= 2)) || exit 2
      timeout_seconds=$2
      shift 2
      ;;
    *)
      printf 'Unknown Assignment runtime smoke option: %s\n' "$1" >&2
      exit 2
      ;;
  esac
done

if [[ ! $context =~ ^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,254}$ || \
      ! $timeout_seconds =~ ^[1-9][0-9]{0,3}$ ]]; then
  printf 'A bounded context and timeout are required.\n' >&2
  exit 2
fi

kubectl_bin=${KUBECTL:-kubectl}
namespace=tutti-assignment-local-demo-runtime
gateway_namespace=tutti-sandbox-v1
deadline=$((SECONDS + timeout_seconds))

while ((SECONDS < deadline)); do
  gateway_pod=$($kubectl_bin --context "$context" -n "$gateway_namespace" \
    get pods -l app.kubernetes.io/name=gateway \
    --field-selector=status.phase=Running -o name 2>/dev/null | head -n 1)
  if [[ $gateway_pod =~ ^pod/gateway-[a-z0-9-]+$ ]] && \
    $kubectl_bin --context "$context" -n "$gateway_namespace" exec \
      "$gateway_pod" -c gateway -- node -e '
        const base = "http://assignment-runtime.tutti-assignment-local-demo-runtime.svc.cluster.local";
        const assignmentId = "assignment-local-demo";
        const runnerToken = process.env.PREVIEW_RUNNER_TOKEN;
        const tuttidToken = process.env.TUTTID_TOKEN;
        if (!runnerToken || !tuttidToken) process.exit(2);
        const expect = async (url, options, validate) => {
          const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
          const body = await response.json();
          if (!response.ok || !validate(body)) throw new Error(`unexpected ${url} response`);
          return body;
        };
        const authorization = { Authorization: `Bearer ${runnerToken}` };
        await expect(`${base}:8082/health`, {}, (body) => body.status === "ok");
        await expect(`${base}:4545/v1/health`, { headers: { Authorization: `Bearer ${tuttidToken}` } }, (body) => body.status === "ok");
        await expect(
          `${base}:8082/assignments/${assignmentId}/preview/ports/4173/api/state`,
          { headers: { ...authorization, "x-tutti-assignment-id": assignmentId, "x-tutti-preview-port": "4173" } },
          (body) => body.assignment === assignmentId && body.source === "preview-fixture",
        );
        const launchId = "vm-runtime-smoke";
        const created = await expect(
          `${base}:8082/assignments/${assignmentId}/processes`,
          { body: JSON.stringify({ launchId }), headers: { ...authorization, "content-type": "application/json" }, method: "POST" },
          (body) => body.assignmentId === assignmentId && body.launchId === launchId && body.state === "active",
        );
        await expect(
          `${base}:8082/assignments/${assignmentId}/processes/${created.processId}`,
          { headers: authorization, method: "DELETE" },
          (body) => body.state === "exited",
        );
        process.stdout.write(JSON.stringify({ assignmentId, preview: true, rootlessProcess: true, runner: true, status: "ok", tuttid: true }));
      ' >/dev/null 2>&1
  then
    launcher_pod=$($kubectl_bin --context "$context" -n "$namespace" get pods \
      -l 'kubevirt.io=virt-launcher,app.kubernetes.io/component=assignment-vm,tutti.singularity-x.ai/assignment=assignment-local-demo' \
      -o name | head -n 1)
    [[ $launcher_pod =~ ^pod/virt-launcher-[a-z0-9-]+$ ]] || exit 1
    printf '{"assignmentId":"assignment-local-demo","context":"%s","preview":true,"rootlessProcess":true,"runner":true,"status":"ok","tuttid":true}\n' \
      "$context"
    exit 0
  fi
  sleep 5
done

printf 'Assignment VM services did not become ready within %s seconds.\n' \
  "$timeout_seconds" >&2
$kubectl_bin --context "$context" -n "$namespace" get vm,vmi,pods,pvc >&2 || true
exit 1
