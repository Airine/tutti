#!/bin/sh
set -eu

script_directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
service_directory=$(CDPATH= cd -- "$script_directory/../service" && pwd)
namespace=${NAMESPACE:-enterprise-llm-proxy}
kubectl_bin=${KUBECTL:-kubectl}
docker_bin=${DOCKER:-docker}

# Remote non-interactive SSH sessions on the OrbStack host omit its credential
# helper from PATH even when /usr/local/bin/docker is available.
if [ -d /Applications/OrbStack.app/Contents/MacOS/xbin ]; then
  PATH="/Applications/OrbStack.app/Contents/MacOS/xbin:$PATH"
  export PATH
fi

if [ "$("$kubectl_bin" config current-context)" != "orbstack" ]; then
  printf '%s\n' 'refusing to deploy outside the orbstack context' >&2
  exit 1
fi

for secret in tutti-sandbox-new-api-exchange-database tutti-sandbox-new-api-exchange-mtls api-postgresql-ca; do
  "$kubectl_bin" --namespace "$namespace" get secret "$secret" >/dev/null
done

"$docker_bin" build --tag tutti-sandbox-new-api-token-exchange:orb-v1 "$service_directory"
"$kubectl_bin" apply --filename "$script_directory/manifest.yaml"
"$kubectl_bin" --namespace "$namespace" rollout restart deployment/tutti-sandbox-new-api-token-exchange >/dev/null
"$kubectl_bin" --namespace "$namespace" rollout status deployment/tutti-sandbox-new-api-token-exchange --timeout=5m

printf '%s\n' 'deployed private New API assignment token-exchange service (no public Ingress)'
