import { parseAst } from "vite";

const forbiddenEnterpriseRuntimeCredentialMarkers = Object.freeze([
  "-----BEGIN EC PRIVATE KEY-----",
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "-----BEGIN PRIVATE KEY-----",
  "-----BEGIN RSA PRIVATE KEY-----",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "DAEMON_CAPABILITY",
  "GITLAB_OAUTH_TOKEN",
  "GITLAB_PRIVATE_TOKEN",
  "GITLAB_TOKEN",
  "JUICEFS_ACCESS_KEY",
  "JUICEFS_META_URL",
  "JUICEFS_SECRET_KEY",
  "NEW_API_KEY",
  "NEW_API_TOKEN",
  "OPENAI_API_KEY",
  "TUTTID_ACCESS_TOKEN",
  "TUTTID_CAPABILITY",
  "VAULT_TOKEN"
]);
export function assertEnterpriseRuntimeCredentialMarkersAbsent(source, entry) {
  if (typeof source !== "string" || typeof entry !== "string") {
    throw new Error("Enterprise runtime credential-marker input is invalid.");
  }
  const candidates = forbiddenEnterpriseRuntimeCredentialMarkers.filter(
    (marker) => hasStandaloneMarkerCandidate(source, marker)
  );
  if (candidates.length === 0) {
    return;
  }

  let program;
  try {
    program = parseAst(source);
  } catch {
    throw new Error(
      `Enterprise runtime script ${entry} is not valid JavaScript.`
    );
  }
  const marker = findStaticCredentialMarker(program, candidates);
  if (marker !== null) {
    throw new Error(
      `Enterprise runtime script ${entry} references forbidden service credential marker ${marker}.`
    );
  }
}

function findStaticCredentialMarker(program, candidates) {
  const pending = [program];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || typeof node !== "object") {
      continue;
    }
    const marker = matchingStaticCredentialMarker(node, candidates);
    if (marker !== null) {
      return marker;
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        pending.push(...child);
      } else if (child && typeof child === "object") {
        pending.push(child);
      }
    }
  }
  return null;
}

function matchingStaticCredentialMarker(node, candidates) {
  if (node.type === "Identifier" && typeof node.name === "string") {
    return candidates.find((marker) => marker === node.name) ?? null;
  }
  if (node.type === "Literal" && typeof node.value === "string") {
    return findStandaloneMarker(node.value, candidates);
  }
  if (node.type === "Literal" && typeof node.regex?.pattern === "string") {
    return findStandaloneMarker(node.regex.pattern, candidates);
  }
  if (node.type === "TemplateElement") {
    if (typeof node.value?.cooked === "string") {
      return findStandaloneMarker(node.value.cooked, candidates);
    }
    if (typeof node.value?.raw === "string") {
      return findStandaloneMarker(node.value.raw, candidates);
    }
  }
  return null;
}

function findStandaloneMarker(value, candidates) {
  return (
    candidates.find((marker) => hasStandaloneMarkerCandidate(value, marker)) ??
    null
  );
}

function hasStandaloneMarkerCandidate(source, marker) {
  let offset = source.indexOf(marker);
  while (offset !== -1) {
    const before = source[offset - 1];
    const after = source[offset + marker.length];
    if (!isAsciiIdentifierPart(before) && !isAsciiIdentifierPart(after)) {
      return true;
    }
    offset = source.indexOf(marker, offset + marker.length);
  }
  return false;
}

function isAsciiIdentifierPart(value) {
  return typeof value === "string" && /[A-Z_a-z0-9$]/u.test(value);
}
