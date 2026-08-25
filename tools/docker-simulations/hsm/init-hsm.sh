#!/bin/sh
set -e

HSM_DIR="/var/lib/softhsm"
mkdir -p "$HSM_DIR/tokens"

# Initialize SoftHSM slot 0 with a test token.
softhsm2-util --init-token --slot 0 --label "tutti-sim-hsm" --so-pin 1234 --pin 1234 || true

# Generate self-signed CA + code-signing cert.
openssl req -x509 -newkey rsa:2048 -keyout /app/ca.key -out /app/ca.crt \
  -days 365 -nodes -subj "/CN=Tutti Sim CA/O=Tutti" \
  -sha256 2>/dev/null

openssl req -newkey rsa:2048 -keyout /app/signing.key -out /app/signing.csr \
  -nodes -subj "/CN=Tutti Enterprise Sim Signing/O=Tutti" 2>/dev/null

openssl x509 -req -in /app/signing.csr -CA /app/ca.crt -CAkey /app/ca.key \
  -CAcreateserial -out /app/signing.crt -days 365 -sha256 \
  -extfile /app/code-signing.ext 2>/dev/null

# Create PFX for electron-builder signing simulation.
openssl pkcs12 -export -out /app/signing.pfx \
  -inkey /app/signing.key -in /app/signing.crt -certfile /app/ca.crt \
  -password pass:sim-password 2>/dev/null

# Thumbprint and subject for verification scripts.
openssl x509 -in /app/signing.crt -noout -fingerprint -sha1 | sed 's/SHA1 Fingerprint=//' | tr -d ':' | tr 'a-f' 'A-F' > /app/thumbprint.txt
openssl x509 -in /app/signing.crt -noout -subject -nameopt RFC2253 | sed 's/subject=//' > /app/subject.txt

exec node server.mjs
