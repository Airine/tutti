import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const registrationScript = join(
  repositoryRoot,
  "tools",
  "enterprise-sandbox",
  "identity",
  "register-casdoor-desktop-client.sh",
);
const pkceSmokeScript = join(
  repositoryRoot,
  "tools",
  "enterprise-sandbox",
  "identity",
  "smoke-casdoor-desktop-pkce.sh",
);

test("Casdoor Desktop registration is context-pinned and requires PKCE", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tutti-casdoor-client-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const kubectl = join(directory, "kubectl");
  const capturedSql = join(directory, "registration.sql");
  await writeFile(
    kubectl,
    `#!/bin/sh
set -eu
if [ "$*" = "config current-context" ]; then
  printf '%s\\n' "\${FAKE_CONTEXT:-orbstack}"
  exit 0
fi
case " $* " in
  *" get pod "*) exit 0 ;;
  *" exec -i "*)
    cat >"$CAPTURED_SQL"
    printf '%s\\n' 'admin | tutti-enterprise-desktop | tutti-enterprise-desktop | [tutti-enterprise://oidc/callback] | [authorization_code,refresh_token] | JWT | 0.25 | 720 | t'
    exit 0
    ;;
esac
printf 'unexpected kubectl invocation: %s\\n' "$*" >&2
exit 70
`,
  );
  await chmod(kubectl, 0o700);

  const environment = {
    ...process.env,
    CAPTURED_SQL: capturedSql,
    KUBECTL: kubectl,
  };
  const result = spawnSync("sh", [registrationScript], {
    encoding: "utf8",
    env: environment,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /client_secret|secret=/u);

  const sql = await readFile(capturedSql, "utf8");
  assert.match(sql, /'client_id', 'tutti-enterprise-desktop'/u);
  assert.match(sql, /'client_secret', '[0-9a-f]{64}'/u);
  assert.match(
    sql,
    /client_secret IS NULL OR octet_length\(client_secret\) < 32/u,
  );
  assert.match(
    sql,
    /'redirect_uris', '\["tutti-enterprise:\/\/oidc\/callback"\]'/u,
  );
  assert.match(
    sql,
    /'grant_types', '\["authorization_code","refresh_token"\]'/u,
  );
  assert.match(sql, /'expire_in_hours', 0\.25/u);
  assert.match(sql, /'refresh_expire_in_hours', 720/u);
  assert.match(sql, /octet_length\(client_secret\) >= 32 AS pkce_enforced/u);

  const wrongContext = spawnSync("sh", [registrationScript], {
    encoding: "utf8",
    env: { ...environment, FAKE_CONTEXT: "production" },
  });
  assert.equal(wrongContext.status, 1);
  assert.match(wrongContext.stderr, /refusing to register/u);
});

test("Casdoor Desktop PKCE smoke proves both deployed exchange outcomes", async () => {
  const source = await readFile(pkceSmokeScript, "utf8");
  assert.match(
    source,
    /https:\/\/sso\.singularity-x\.ai\/api\/login\/oauth\/access_token/u,
  );
  assert.match(source, /'code_challenge', ''/u);
  assert.match(source, /'code_challenge', '\$\{challenge\}'/u);
  assert.match(source, /negativeStatus !== "401"/u);
  assert.match(source, /positiveStatus !== "200"/u);
  assert.match(source, /DELETE FROM token/u);
  assert.match(source, /trap cleanup EXIT HUP INT TERM/u);
  assert.match(
    source,
    /"negativeNoChallenge":"denied","positiveS256":"accepted"/u,
  );
  assert.doesNotMatch(
    source,
    /SELECT\s+client_secret\s+FROM|client_secret=.*curl/iu,
  );
});
