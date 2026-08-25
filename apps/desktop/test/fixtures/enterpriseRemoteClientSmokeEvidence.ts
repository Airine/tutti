export { enterpriseRemoteClientSmokeEvidenceSchemaVersion } from "../../../../tools/scripts/enterprise-remote-client-smoke-evidence-contract.mjs";

const limitationEntries = [
  {
    id: "no-real-enterprise-services",
    text: "This public client-composition fixture does not validate a real Gateway, control plane, RBAC, signed bootstrap, or deployed 60-second offboarding.",
  },
  {
    id: "loopback-network-is-not-production-network",
    text: "The real loopback HTTPS/WSS fixture uses a pinned public test certificate and does not validate company DNS, proxy, HTTP/2, public certificate trust, or production Gateway behavior.",
  },
  {
    id: "no-production-event-stream-or-runner",
    text: "It validates the real renderer event-stream client automatically reconnecting once with a distinct one-shot ticket and restoring its subscription, plus a preload/IPC/main terminal ticket and bidirectional fixture frames, but not repeated-failure backoff timing, production event or terminal-adapter semantics, or a runner process.",
  },
  {
    id: "synthetic-oidc-callback",
    text: "The OIDC callback uses Electron app.emit rather than an installed OS deep link or second-instance handoff.",
  },
  {
    id: "fixture-credential-and-updater-peers",
    text: "The token client, credential cipher, and updater are fixtures; Keychain and DPAPI remain separate platform smoke requirements.",
  },
  {
    id: "unpackaged-launcher-switch-normalized",
    text: "The unpackaged Electron test entry removes the launcher-added allow-file-access-from-files switch before bootstrap; packaged command-line hardening remains separate evidence.",
  },
  {
    id: "no-package-or-private-runtime-services",
    text: "It is not a packaged AppImage, DMG, or NSIS signing, mandatory-update-feed, VM, KubeVirt, Docker, GitLab, JuiceFS, or New API test.",
  },
  {
    id: "single-platform-is-not-cross-platform-hardening",
    text: `A passing ${process.platform} fixture run does not prove macOS and Windows platform hardening.`,
  },
  {
    id: "windows-process-tree-cleanup-not-ci-verified",
    text: "POSIX process-group cleanup is regression-tested; the bounded Windows taskkill path is not exercised by this Linux CI lane.",
  },
  {
    id: "no-intentional-process-crash",
    text: "The fixture verifies that Electron crashReporter startup is irreversibly denied and the isolated crash directory is removed, but it does not intentionally crash the process or inspect a native minidump.",
  },
] as const;

export const enterpriseRemoteClientSmokeLimitationIds = limitationEntries.map(
  ({ id }) => id,
);
export const enterpriseRemoteClientSmokeLimitations = limitationEntries.map(
  ({ text }) => text,
);
