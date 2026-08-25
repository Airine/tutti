#!/bin/sh
set -eu

namespace=${1:-tutti-sandbox-v1}
temporary_directory=$(mktemp -d "${TMPDIR:-/tmp}/tutti-runner-mtls.XXXXXX")
cleanup() {
  rm -rf "$temporary_directory"
}
trap cleanup EXIT INT TERM

ca_key="$temporary_directory/ca-key.pem"
ca_certificate="$temporary_directory/ca.pem"
server_key="$temporary_directory/server-key.pem"
server_request="$temporary_directory/server.csr"
server_certificate="$temporary_directory/server-cert.pem"
client_key="$temporary_directory/client-key.pem"
client_request="$temporary_directory/client.csr"
client_certificate="$temporary_directory/client-cert.pem"
server_extensions="$temporary_directory/server.ext"
client_extensions="$temporary_directory/client.ext"

openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 30 \
  -subj '/CN=Tutti Sandbox Runner Fixture CA' \
  -keyout "$ca_key" -out "$ca_certificate" >/dev/null 2>&1

openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj '/CN=runnerd' \
  -keyout "$server_key" -out "$server_request" >/dev/null 2>&1
printf '%s\n' \
  'basicConstraints=CA:FALSE' \
  'keyUsage=digitalSignature,keyEncipherment' \
  'extendedKeyUsage=serverAuth' \
  "subjectAltName=DNS:runnerd,DNS:runnerd.${namespace}.svc,DNS:runnerd.${namespace}.svc.cluster.local" \
  >"$server_extensions"
openssl x509 -req -sha256 -days 30 \
  -in "$server_request" -CA "$ca_certificate" -CAkey "$ca_key" \
  -CAcreateserial -extfile "$server_extensions" \
  -out "$server_certificate" >/dev/null 2>&1

openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj '/CN=tuttid-fixed-assignment' \
  -keyout "$client_key" -out "$client_request" >/dev/null 2>&1
printf '%s\n' \
  'basicConstraints=CA:FALSE' \
  'keyUsage=digitalSignature,keyEncipherment' \
  'extendedKeyUsage=clientAuth' \
  >"$client_extensions"
openssl x509 -req -sha256 -days 30 \
  -in "$client_request" -CA "$ca_certificate" -CAkey "$ca_key" \
  -CAcreateserial -extfile "$client_extensions" \
  -out "$client_certificate" >/dev/null 2>&1

kubectl --namespace "$namespace" create secret generic tutti-runner-mtls \
  --from-file=ca.pem="$ca_certificate" \
  --from-file=server-cert.pem="$server_certificate" \
  --from-file=server-key.pem="$server_key" \
  --from-file=client-cert.pem="$client_certificate" \
  --from-file=client-key.pem="$client_key" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null

printf 'rotated fixture runner mTLS identity in namespace %s\n' "$namespace"
