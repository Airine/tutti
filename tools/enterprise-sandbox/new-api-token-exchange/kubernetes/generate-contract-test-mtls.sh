#!/bin/sh
set -eu
LC_ALL=C
export LC_ALL

exchange_namespace=${EXCHANGE_NAMESPACE:-enterprise-llm-proxy}
client_namespace=${CLIENT_NAMESPACE:-tutti-sandbox-v1}
assignment_id=${ASSIGNMENT_ID:-assignment-contract-test}
runtime_session_id=${RUNTIME_SESSION_ID:-runtime-contract-test}
kubectl_bin=${KUBECTL:-kubectl}

case "$assignment_id" in ''|*[!a-z0-9-]*|-*|*-) printf '%s\n' 'assignment id must be a lowercase workload identifier' >&2; exit 64;; esac
case "$runtime_session_id" in ''|*[!a-z0-9-]*|-*|*-) printf '%s\n' 'runtime session id must be a lowercase workload identifier' >&2; exit 64;; esac
if [ "${#assignment_id}" -gt 63 ] || [ "${#runtime_session_id}" -gt 63 ]; then
  printf '%s\n' 'assignment and runtime session ids must contain at most 63 characters' >&2
  exit 64
fi

temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/tutti-new-api-exchange-mtls.XXXXXX")
cleanup() {
  rm -rf "$temporary_directory"
}
trap cleanup EXIT INT TERM

ca_key="$temporary_directory/ca-key.pem"
ca_certificate="$temporary_directory/ca.pem"
server_key="$temporary_directory/server-key.pem"
server_request="$temporary_directory/server.csr"
server_certificate="$temporary_directory/server-cert.pem"
server_extensions="$temporary_directory/server.ext"
client_key="$temporary_directory/client-key.pem"
client_request="$temporary_directory/client.csr"
client_certificate="$temporary_directory/client-cert.pem"
client_extensions="$temporary_directory/client.ext"

openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 30 \
  -subj '/CN=Tutti Sandbox New API Contract Test CA' \
  -keyout "$ca_key" -out "$ca_certificate" >/dev/null 2>&1

openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj '/CN=tutti-sandbox-new-api-token-exchange' \
  -keyout "$server_key" -out "$server_request" >/dev/null 2>&1
printf '%s\n' \
  'basicConstraints=CA:FALSE' \
  'keyUsage=digitalSignature,keyEncipherment' \
  'extendedKeyUsage=serverAuth' \
  "subjectAltName=DNS:tutti-sandbox-new-api-token-exchange,DNS:tutti-sandbox-new-api-token-exchange.${exchange_namespace}.svc,DNS:tutti-sandbox-new-api-token-exchange.${exchange_namespace}.svc.cluster.local" \
  >"$server_extensions"
openssl x509 -req -sha256 -days 30 \
  -in "$server_request" -CA "$ca_certificate" -CAkey "$ca_key" \
  -CAcreateserial -extfile "$server_extensions" \
  -out "$server_certificate" >/dev/null 2>&1

openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj '/CN=tutti-sandbox-contract-test-llm-proxy' \
  -keyout "$client_key" -out "$client_request" >/dev/null 2>&1
printf '%s\n' \
  'basicConstraints=CA:FALSE' \
  'keyUsage=digitalSignature,keyEncipherment' \
  'extendedKeyUsage=clientAuth' \
  "subjectAltName=URI:spiffe://tutti.singularity-x.ai/assignment/${assignment_id}/runtime/${runtime_session_id}/llm-proxy" \
  >"$client_extensions"
openssl x509 -req -sha256 -days 30 \
  -in "$client_request" -CA "$ca_certificate" -CAkey "$ca_key" \
  -CAcreateserial -extfile "$client_extensions" \
  -out "$client_certificate" >/dev/null 2>&1

"$kubectl_bin" --namespace "$exchange_namespace" create secret generic tutti-sandbox-new-api-exchange-mtls \
  --from-file=ca.pem="$ca_certificate" \
  --from-file=server-cert.pem="$server_certificate" \
  --from-file=server-key.pem="$server_key" \
  --dry-run=client --output=yaml | "$kubectl_bin" apply --filename=- >/dev/null
"$kubectl_bin" --namespace "$client_namespace" create secret generic tutti-sandbox-new-api-exchange-contract-test-client \
  --from-file=ca.pem="$ca_certificate" \
  --from-file=client-cert.pem="$client_certificate" \
  --from-file=client-key.pem="$client_key" \
  --dry-run=client --output=yaml | "$kubectl_bin" apply --filename=- >/dev/null

printf '%s\n' 'generated 30-day contract-test mTLS material; production assignment certificates must be issued by Vault'
