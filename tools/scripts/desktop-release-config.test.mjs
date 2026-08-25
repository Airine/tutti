import test from "node:test";
import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { isVendoredNodeResourceExcluded } from "../../apps/desktop/scripts/copy-vendored-node-resources-after-pack.mjs";
import {
  normalizeClaudeSdkPlatformPackages,
  resolveClaudeSdkPlatformPackageNames,
  resolveVendoredClaudeSidecarSourceFiles
} from "../../apps/desktop/scripts/vendor-claude-sdk-sidecar.mjs";
import {
  resolveNpmInvocation,
  validateVendoredRuntimeLock,
  verifyVendoredRuntimeInstall
} from "../../apps/desktop/scripts/install-locked-vendored-runtime.mjs";
import { inspectWindowsAmd64PE } from "../../apps/desktop/scripts/verify-windows-pe.mjs";
import {
  enterpriseMacAppTransportSecurity,
  hardenEnterpriseMacBundleAfterPack
} from "../../apps/desktop/scripts/harden-enterprise-mac-bundle-after-pack.mjs";

const desktopPackagePath = new URL(
  "../../apps/desktop/package.json",
  import.meta.url
);
const workspaceRootPackagePath = new URL("../../package.json", import.meta.url);
const workflowPath = new URL(
  "../../.github/workflows/desktop-release.yml",
  import.meta.url
);
const buildScriptPath = new URL(
  "../../tools/scripts/build-desktop-package.sh",
  import.meta.url
);
const browserVendorLockPath = new URL(
  "../../apps/desktop/scripts/vendor-locks/browser-mcp/package-lock.json",
  import.meta.url
);
const browserVendorScriptPath = new URL(
  "../../apps/desktop/scripts/vendor-browser-mcp.mjs",
  import.meta.url
);
const claudeVendorLockPath = new URL(
  "../../apps/desktop/scripts/vendor-locks/claude-sdk-sidecar/package-lock.json",
  import.meta.url
);
const claudeVendorScriptPath = new URL(
  "../../apps/desktop/scripts/vendor-claude-sdk-sidecar.mjs",
  import.meta.url
);
const electronViteConfigPath = new URL(
  "../../apps/desktop/electron.vite.config.ts",
  import.meta.url
);
const enterpriseBuilderConfigPath = new URL(
  "../../apps/desktop/electron-builder.enterprise.yml",
  import.meta.url
);
const enterpriseWindowsSignedBuilderConfigPath = new URL(
  "../../apps/desktop/electron-builder.enterprise.windows-signed.yml",
  import.meta.url
);
const enterpriseProductEntrypointPath = new URL(
  "../../apps/desktop/src/main/enterprise/productEntrypoint.ts",
  import.meta.url
);
const enterpriseProductMainPath = new URL(
  "../../apps/desktop/src/main/enterprise/productMain.ts",
  import.meta.url
);
const enterpriseEntitlementsPath = new URL(
  "../../apps/desktop/build/entitlements.enterprise.mac.plist",
  import.meta.url
);
const gitignorePath = new URL("../../.gitignore", import.meta.url);
const browserNodeGuestPreloadPath = new URL(
  "../../apps/desktop/src/preload/entries/browserNodeGuest.ts",
  import.meta.url
);
const loopbackPreviewProxyPath = new URL(
  "../../packages/browser/workbench-node/src/electron-main/loopbackPreviewProxy.ts",
  import.meta.url
);
const desktopBuildIconPath = new URL(
  "../../apps/desktop/build/icon.png",
  import.meta.url
);

test("desktop release workflow uses the published desktop package name", async () => {
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));
  const workflow = await readFile(workflowPath, "utf8");
  const packageName = packageJson.name;

  assert.equal(typeof packageName, "string");
  assert.match(packageName, /^@tutti-os\/desktop$/);

  const filterMatches = [
    ...workflow.matchAll(
      /pnpm --filter (\S+) build:(?:mac:unsigned|mac:signed|win|linux)/g
    )
  ];

  assert.ok(
    filterMatches.length > 0,
    "desktop release workflow should invoke package-scoped build commands"
  );

  for (const [, filterName] of filterMatches) {
    assert.equal(
      filterName,
      packageName,
      `desktop release workflow filter should stay aligned with ${packageName}`
    );
  }
});

test("desktop release workflow publishes rc tags as prereleases and keeps stable tags as latest", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /push:\s*\n\s*tags:\s*\n\s*-\s*"v\*"/);
  assert.doesNotMatch(workflow, /-\s*"tutti-desktop-v\*"/);
  assert.match(workflow, /default:\s*patch_rc_release/);
  assert.match(
    workflow,
    /release_mode:[\s\S]*?options:\s*\n\s*-\s*unsigned_dry_run\n\s*-\s*patch_beta_release\n\s*-\s*patch_rc_release\n\s*-\s*patch_release\n\s*-\s*minor_release\n\s*-\s*major_release\n\s*-\s*explicit_version_release/
  );
  assert.match(
    workflow,
    /prerelease:\s+\${{\s*needs\.resolve\.outputs\.release_prerelease\s*==\s*'true'\s*}}/
  );
  assert.match(
    workflow,
    /make_latest:\s+\${{\s*needs\.resolve\.outputs\.release_make_latest\s*==\s*'true'\s*}}/
  );
  assert.match(
    workflow,
    /release_channel:\s+\${{\s*steps\.release\.outputs\.release_channel\s*}}/
  );
  assert.match(workflow, /patch_beta_release\)\s*\n\s*strategy=patch_beta/);
});

test("desktop release workflow gates manual rc and stable modes by release branch", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /name:\s+Validate release dispatch branch/);
  assert.match(
    workflow,
    /RELEASE_EVENT_NAME:\s+\${{\s*github\.event_name\s*}}/
  );
  assert.match(workflow, /RELEASE_REF_NAME:\s+\${{\s*github\.ref_name\s*}}/);
  assert.match(workflow, /RELEASE_REF_TYPE:\s+\${{\s*github\.ref_type\s*}}/);
  assert.match(
    workflow,
    /if \[\[ "\$\{RELEASE_EVENT_NAME\}" != "workflow_dispatch" \]\]; then/
  );
  assert.match(
    workflow,
    /patch_rc_release\|patch_release\|minor_release\|major_release\)/
  );
  assert.match(workflow, /patch_release\|minor_release\|major_release\)/);
  assert.match(workflow, /main\|release\/\*/);
  assert.match(
    workflow,
    /git ls-remote --heads origin "refs\/heads\/release\/\*"/
  );
  assert.match(
    workflow,
    /Stable desktop release modes must run from a release\/\* branch while release branches exist\./
  );
});

test("desktop release workflow binds manual targets to the triggering ref commit", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const targetStep = workflow.match(
    /- name: Resolve target commit[\s\S]*?(?=\n\s{6}- name:)/
  )?.[0];

  assert.ok(targetStep, "target resolution step should exist");
  assert.match(
    targetStep,
    /RELEASE_EVENT_NAME:\s+\${{\s*github\.event_name\s*}}/
  );
  assert.match(
    targetStep,
    /REQUESTED_TARGET_COMMITISH:\s+\${{\s*inputs\.target_commitish\s*}}/
  );
  assert.match(targetStep, /TRIGGER_SHA:\s+\${{\s*github\.sha\s*}}/);
  assert.match(
    targetStep,
    /"\${RELEASE_EVENT_NAME}" == "workflow_dispatch"[\s\S]*?-n "\${requested_target}"[\s\S]*?"\${requested_target}" != "\${TRIGGER_SHA}"/
  );
  assert.match(
    targetStep,
    /target_commitish must exactly match the triggering ref commit \${TRIGGER_SHA}/
  );
  assert.match(targetStep, /exit 1/);
  assert.match(targetStep, /release_target="\${TRIGGER_SHA}"/);
  assert.doesNotMatch(targetStep, /inputs\.target_commitish\s*\|\|/);
  assert.doesNotMatch(
    targetStep,
    /release_target="\${REQUESTED_TARGET_COMMITISH}/
  );
});

test("desktop release workflow scopes write and OIDC permissions to the jobs that need them", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /^permissions:\s*\n\s{2}contents:\s*read$/m);
  assert.match(
    workflow,
    /resolve:[\s\S]*?permissions:\s*\n\s{6}contents:\s*write[\s\S]*?steps:/
  );
  assert.match(
    workflow,
    /build-macos:[\s\S]*?permissions:\s*\n\s{6}contents:\s*read[\s\S]*?steps:/
  );
  assert.match(
    workflow,
    /publish:[\s\S]*?permissions:\s*\n\s{6}actions:\s*read\s*\n\s{6}contents:\s*write\s*\n\s{6}id-token:\s*write[\s\S]*?steps:/
  );
  assert.match(
    workflow,
    /notify-feishu:[\s\S]*?permissions:\s*\n\s{6}actions:\s*read\s*\n\s{6}contents:\s*read[\s\S]*?steps:/
  );
});

test("desktop release workflow does not persist tokens in read-only build and notification checkouts", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const buildJob = workflow.match(
    /build-macos:[\s\S]*?(?=\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  )?.[0];
  const notifyJob = workflow.match(
    /notify-feishu:[\s\S]*?(?=\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  )?.[0];

  assert.ok(buildJob);
  assert.ok(notifyJob);
  assert.match(
    buildJob,
    /name:\s+Checkout[\s\S]*?persist-credentials:\s*false/
  );
  assert.match(
    notifyJob,
    /name:\s+Checkout notification script[\s\S]*?persist-credentials:\s*false/
  );
});

test("desktop release workflow schedules a daily Beijing 4:16am rc release", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /schedule:\s*\n\s*-\s*cron:\s*"16 20 \* \* \*"/);
  assert.doesNotMatch(workflow, /timezone:\s*"Asia\/Shanghai"/);
  assert.match(
    workflow,
    /RELEASE_EVENT_NAME:\s+\${{\s*github\.event_name\s*}}/
  );
  assert.match(
    workflow,
    /if \[\[ "\$\{RELEASE_EVENT_NAME\}" == "schedule" \]\]; then\s*\n\s*strategy=patch_rc/
  );
});

test("desktop release workflow keeps less common rc bumps behind explicit version input", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /minor_rc_release\)/);
  assert.match(workflow, /major_rc_release\)/);
  assert.doesNotMatch(workflow, /tag_name:\s*\n/);
});

test("desktop release workflow reserves unique tags instead of serializing whole runs", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.doesNotMatch(workflow, /^concurrency:/m);
  assert.match(workflow, /apps\/desktop\/scripts\/reserve-release-tag\.mjs/);
  assert.match(
    workflow,
    /args\+=\(--target "\${{\s*steps\.target\.outputs\.release_target\s*}}"\)/
  );
});

test("desktop release workflow passes tsh-aligned Feishu card context", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(
    workflow,
    /name:\s+Download built artifacts[\s\S]*pattern:\s+tutti-desktop-release-assets-macos/
  );
  assert.match(
    workflow,
    /FEISHU_WEBHOOK_URL:\s+\${{\s*secrets\.FEISHU_RELEASE_WEBHOOK_URL\s*}}/
  );
  assert.match(workflow, /RELEASE_ACTOR:\s+\${{\s*github\.actor\s*}}/);
  assert.match(
    workflow,
    /RELEASE_BRANCH:\s+\${{\s*github\.ref_type == 'branch' && github\.ref_name \|\| ''\s*}}/
  );
  assert.match(
    workflow,
    /TUTTI_DESKTOP_RELEASE_ASSETS_BASE_URL:\s+\${{\s*vars\.TUTTI_DESKTOP_RELEASE_ASSETS_BASE_URL\s*}}/
  );
  assert.match(workflow, /RELEASE_ASSET_DIRECTORY:\s+release-assets/);
});

test("desktop release workflow defaults Feishu notifications on outside manual dispatch", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.doesNotMatch(
    workflow,
    /notify_feishu=\${{\s*inputs\.notify_feishu\s*!=\s*false\s*}}/
  );
  assert.match(
    workflow,
    /notify_feishu=\${{\s*github\.event_name\s*!=\s*'workflow_dispatch'\s*\|\|\s*inputs\.notify_feishu\s*!=\s*false\s*}}/
  );
});

test("desktop release workflow downloads Feishu artifacts after checkout", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const notifyJobMatch = workflow.match(
    /notify-feishu:[\s\S]*?(?=\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  );

  assert.ok(notifyJobMatch, "notify-feishu job should exist");

  const notifyJob = notifyJobMatch[0];
  const checkoutIndex = notifyJob.indexOf("name: Checkout notification script");
  const setupNodeIndex = notifyJob.indexOf("name: Setup Node.js");
  const downloadIndex = notifyJob.indexOf("name: Download built artifacts");
  const sendIndex = notifyJob.indexOf("name: Send release card");

  assert.notEqual(checkoutIndex, -1, "notify job should checkout the script");
  assert.notEqual(setupNodeIndex, -1, "notify job should setup Node.js");
  assert.notEqual(downloadIndex, -1, "notify job should download artifacts");
  assert.notEqual(sendIndex, -1, "notify job should send the release card");
  assert.ok(
    checkoutIndex < downloadIndex,
    "checkout must run before artifact download because actions/checkout cleans the workspace"
  );
  assert.ok(setupNodeIndex < downloadIndex);
  assert.ok(downloadIndex < sendIndex);
});

test("desktop release workflow can mirror release assets to S3 and upsert direct download links", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(
    workflow,
    /publish:[\s\S]*?permissions:\s*\n\s*actions:\s*read\s*\n\s*contents:\s*write\s*\n\s*id-token:\s*write/
  );
  assert.match(workflow, /Upload release assets to AWS S3/);
  assert.match(
    workflow,
    /aws-actions\/configure-aws-credentials@[0-9a-f]{40}\s+# v4/
  );
  assert.match(
    workflow,
    /TUTTI_DESKTOP_RELEASE_ASSETS_BASE_URL=https:\/\/\${TUTTI_DESKTOP_RELEASE_ASSETS_S3_BUCKET}\.s3-accelerate\.amazonaws\.com\/\${TUTTI_DESKTOP_RELEASE_ASSETS_S3_PREFIX%\/}/
  );
  assert.match(
    workflow,
    /apps\/desktop\/scripts\/upsert-release-download-links\.mjs/
  );
  assert.match(workflow, /Build desktop release latest metadata/);
  assert.match(workflow, /apps\/desktop\/scripts\/build-release-latest\.mjs/);
  assert.match(
    workflow,
    /aws s3 cp release-latest\.json "\$\{s3_root\}\/latest\.json"/
  );
});

test("desktop release workflow only publishes root latest metadata for stable releases", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const latestBuildStep = workflow.match(
    /- name: Build desktop release latest metadata[\s\S]*?run: node apps\/desktop\/scripts\/build-release-latest\.mjs[^\n]*/
  )?.[0];
  const latestUploadStep = workflow.match(
    /- name: Upload desktop release latest metadata to AWS S3[\s\S]*?aws s3 cp release-latest\.json "\$\{s3_root\}\/latest\.json"/
  )?.[0];

  assert.ok(latestBuildStep, "latest metadata build step should exist");
  assert.ok(latestUploadStep, "latest metadata upload step should exist");
  assert.match(
    latestBuildStep,
    /needs\.resolve\.outputs\.release_make_latest\s*==\s*'true'/
  );
  assert.match(
    latestUploadStep,
    /needs\.resolve\.outputs\.release_make_latest\s*==\s*'true'/
  );
  assert.match(workflow, /Build desktop prerelease channel latest metadata/);
  assert.match(
    workflow,
    /needs\.resolve\.outputs\.release_channel\s*!=\s*'stable'/
  );
  assert.match(
    workflow,
    /channels\/preview\/latest\.json[\s\S]*channels\/rc\/latest\.json/
  );
  assert.match(workflow, /channels\/beta\/latest\.json/);
});

test("desktop release workflow generates summaries and stable changelog metadata", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /Generate desktop release summary/);
  assert.match(
    workflow,
    /apps\/desktop\/scripts\/generate-release-summary\.mjs/
  );
  assert.match(workflow, /secrets\.AGNES_API_KEY/);
  assert.match(workflow, /Upload desktop release summary artifact/);
  assert.match(workflow, /Update release notes with summary/);
  assert.match(workflow, /apps\/desktop\/scripts\/upsert-release-summary\.mjs/);
  assert.match(workflow, /Update desktop release changelog metadata/);
  assert.match(
    workflow,
    /apps\/desktop\/scripts\/upsert-release-changelog\.mjs/
  );
  assert.match(
    workflow,
    /grep -Eq "\(404\|NoSuchKey\|Not Found\)" changelog-download\.err/
  );
  assert.match(workflow, /"schemaVersion":"tutti\.desktop\.changelog\.v1"/);
  assert.match(workflow, /"\$\{s3_root\}\/changelog\.json"/);
  assert.match(workflow, /Download release summary/);
  assert.match(
    workflow,
    /RELEASE_SUMMARY_PATH:\s+release-summary\/release-summary\.json/
  );
});

test("desktop release workflow keeps GitHub release draft until assets are ready", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const publishJobMatch = workflow.match(
    /publish:[\s\S]*?(?=\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  );

  assert.ok(publishJobMatch, "publish job should exist");
  const publishJob = publishJobMatch[0];
  const stageIndex = publishJob.indexOf("name: Stage GitHub release assets");
  const s3Index = publishJob.indexOf("name: Upload release assets to AWS S3");
  const notesIndex = publishJob.indexOf(
    "name: Update release notes with direct downloads"
  );
  const publishIndex = publishJob.indexOf("name: Publish GitHub release");
  const stableAliasIndex = publishJob.indexOf(
    "name: Refresh stable release alias"
  );

  assert.notEqual(stageIndex, -1, "release assets should be staged");
  assert.notEqual(publishIndex, -1, "release should be published explicitly");
  assert.notEqual(stableAliasIndex, -1, "stable release alias should refresh");
  assert.match(publishJob, /draft:\s*true/);
  assert.match(
    publishJob,
    /gh release edit "\$\{TUTTI_DESKTOP_RELEASE_TAG\}" --draft=false/
  );
  assert.ok(stageIndex < s3Index);
  assert.ok(s3Index < notesIndex);
  assert.ok(notesIndex < publishIndex);
  assert.ok(publishIndex < stableAliasIndex);
});

test("desktop release workflow refreshes the stable alias without taking Latest", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const publishJobMatch = workflow.match(
    /publish:[\s\S]*?(?=\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  );

  assert.ok(publishJobMatch, "publish job should exist");
  const publishJob = publishJobMatch[0];
  const stableAliasStep = publishJob.match(
    /- name: Refresh stable release alias[\s\S]*?(?=\n\s{6}- name:|\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  )?.[0];

  assert.ok(stableAliasStep, "stable alias step should exist");
  assert.match(stableAliasStep, /TUTTI_DESKTOP_RELEASE_CHANNEL/);
  assert.match(stableAliasStep, /gh release list/);
  assert.match(stableAliasStep, /--exclude-drafts/);
  assert.match(stableAliasStep, /--exclude-pre-releases/);
  assert.match(stableAliasStep, /\.tagName != "stable"/);
  assert.match(
    stableAliasStep,
    /select\(\.tagName != "stable" and \(\.tagName \| test\("\^v\[0-9\]\+\\\\\.\[0-9\]\+\\\\\.\[0-9\]\+\$"\)\)\)\]/
  );
  assert.match(
    stableAliasStep,
    /apps\/desktop\/scripts\/build-stable-release-alias-body\.mjs/
  );
  assert.match(stableAliasStep, /git tag -f stable "\$\{stable_sha\}"/);
  assert.match(stableAliasStep, /git push origin refs\/tags\/stable --force/);
  assert.match(stableAliasStep, /gh release delete stable --yes/);
  assert.doesNotMatch(stableAliasStep, /--cleanup-tag/);
  assert.doesNotMatch(stableAliasStep, /git push origin :refs\/tags\/stable/);
  assert.doesNotMatch(stableAliasStep, /git tag -a/);
  assert.match(stableAliasStep, /gh release create stable/);
  assert.match(stableAliasStep, /--verify-tag/);
  assert.doesNotMatch(stableAliasStep, /--target "\$\{stable_sha\}"/);
  assert.match(stableAliasStep, /--latest=false/);
  assert.match(stableAliasStep, /gh release edit "\$\{stable_tag\}" --latest/);
});

test("desktop release workflow publishes only macOS release assets for now", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const publishJobMatch = workflow.match(
    /publish:[\s\S]*?(?=\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  );
  const notifyJobMatch = workflow.match(
    /notify-feishu:[\s\S]*?(?=\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  );

  assert.ok(publishJobMatch, "publish job should exist");
  assert.ok(notifyJobMatch, "notify-feishu job should exist");
  assert.doesNotMatch(workflow, /\n\s{2}build-windows:\n/);
  assert.doesNotMatch(workflow, /\n\s{2}build-linux:\n/);
  assert.match(publishJobMatch[0], /needs:\s+\[resolve, build-macos\]/);
  assert.doesNotMatch(publishJobMatch[0], /build-windows|build-linux/);
  assert.match(
    publishJobMatch[0],
    /pattern:\s+tutti-desktop-release-assets-macos/
  );
  assert.doesNotMatch(
    publishJobMatch[0],
    /pattern:\s+tutti-desktop-release-assets-\*/
  );
  assert.match(
    notifyJobMatch[0],
    /pattern:\s+tutti-desktop-release-assets-macos/
  );
  assert.doesNotMatch(
    notifyJobMatch[0],
    /pattern:\s+tutti-desktop-release-assets-\*/
  );
});

test("desktop release workflow materializes macOS signing certificate before packaging", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /name:\s+Prepare macOS signing certificate/);
  assert.match(
    workflow,
    /MACOS_CSC_LINK:\s+\${{\s*secrets\.MACOS_CSC_LINK\s*}}/
  );
  assert.match(
    workflow,
    /certificate_path="\$\{RUNNER_TEMP\}\/macos-codesign-certificate\.p12"/
  );
  assert.match(
    workflow,
    /echo "CSC_LINK=\$\{certificate_path\}" >> "\$\{GITHUB_ENV\}"/
  );
  assert.doesNotMatch(
    workflow,
    /Build release artifacts[\s\S]*?CSC_LINK:\s+\${{\s*secrets\.MACOS_CSC_LINK\s*}}[\s\S]*?pnpm --filter @tutti-os\/desktop build:mac:signed/
  );
  const notarizationKeyStep = workflow.match(
    /- name: Prepare Apple notarization API key[\s\S]*?(?=\n\s{6}- name:)/
  )?.[0];
  assert.ok(notarizationKeyStep);
  for (const field of [
    "APPLE_API_KEY_P8_BASE64",
    "APPLE_API_KEY_ID",
    "APPLE_API_ISSUER"
  ]) {
    assert.match(notarizationKeyStep, new RegExp(`secrets\\.${field}`, "u"));
    assert.match(
      notarizationKeyStep,
      new RegExp(`-z "\\$\\{${field}\\}"`, "u")
    );
  }
});

test("desktop release workflow never downloads executable tooling in the publish job", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const publishJob = workflow.match(
    /publish:[\s\S]*?(?=\n\s{2}[a-z][a-z0-9_-]+:\n|$)/
  )?.[0];

  assert.ok(publishJob);
  assert.match(publishJob, /name:\s+Verify AWS CLI/);
  assert.match(publishJob, /command -v aws/);
  assert.doesNotMatch(publishJob, /curl\s|wget\s|awscli\.amazonaws\.com/u);
});

test("desktop macOS packaging builds architecture-specific and universal artifacts", async () => {
  const buildScript = await readFile(buildScriptPath, "utf8");
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));

  assert.match(packageJson.build.artifactName, /\$\{arch\}/);
  assert.match(buildScript, /GOOS=darwin\s+GOARCH=arm64\s+go build/);
  assert.match(buildScript, /GOOS=darwin\s+GOARCH=amd64\s+go build/);
  assert.match(buildScript, /lipo\s+-create/);
  assert.match(
    buildScript,
    /lipo\s+"\$\{output_path\}"\s+-verify_arch\s+arm64\s+x86_64\s+\|\|\s+\{/
  );
  assert.match(buildScript, /electron-builder --mac --x64 --arm64 --universal/);
  assert.equal(
    packageJson.build.mac.x64ArchFiles,
    "Contents/Resources/bin/claude-sdk-sidecar/node_modules/@anthropic-ai/claude-agent-sdk-darwin-*/claude",
    "Claude SDK sidecar arch-specific binary must be covered for electron-builder universal merges"
  );
});

test("desktop release workflow opts JavaScript actions into Node 24", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /FORCE_JAVASCRIPT_ACTIONS_TO_NODE24:\s*true/);
  assert.doesNotMatch(workflow, /actions\/checkout@v4/);
  assert.doesNotMatch(workflow, /actions\/setup-node@v4/);
  assert.doesNotMatch(workflow, /actions\/setup-go@v5/);
  assert.doesNotMatch(workflow, /actions\/upload-artifact@v4/);
  assert.doesNotMatch(workflow, /pnpm\/action-setup@v4/);
});

test("desktop release workflow pins every external action to an audited commit", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const expectedPins = new Map([
    [
      "actions/checkout",
      { sha: "df4cb1c069e1874edd31b4311f1884172cec0e10", version: "v6" }
    ],
    [
      "actions/setup-node",
      { sha: "48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e", version: "v6" }
    ],
    [
      "pnpm/action-setup",
      { sha: "0ebf47130e4866e96fce0953f49152a61190b271", version: "v6" }
    ],
    [
      "actions/setup-go",
      { sha: "924ae3a1cded613372ab5595356fb5720e22ba16", version: "v6" }
    ],
    [
      "actions/upload-artifact",
      { sha: "043fb46d1a93c77aae656e7c1c64a875d1fc6a0a", version: "v7" }
    ],
    [
      "actions/download-artifact",
      { sha: "d3f86a106a0bac45b974a628896c90dbdf5c8093", version: "v4" }
    ],
    [
      "softprops/action-gh-release",
      { sha: "3bb12739c298aeb8a4eeaf626c5b8d85266b0e65", version: "v2" }
    ],
    [
      "aws-actions/configure-aws-credentials",
      { sha: "7474bc4690e29a8392af63c5b98e7449536d5c3a", version: "v4" }
    ]
  ]);
  const actionUses = [
    ...workflow.matchAll(
      /^\s*uses:\s+([^\s@]+)@([0-9a-f]{40})\s+#\s+(v\d+)\s*$/gmu
    )
  ];

  assert.ok(actionUses.length > 0, "release workflow should use actions");
  assert.equal(
    actionUses.length,
    [...workflow.matchAll(/^\s*uses:\s+/gmu)].length,
    "every uses entry must be a 40-hex commit pin with a version comment"
  );
  for (const [, action, sha, version] of actionUses) {
    const expected = expectedPins.get(action);
    assert.ok(expected, `${action} must have an audited pin`);
    assert.equal(sha, expected.sha, `${action} commit pin drifted`);
    assert.equal(
      version,
      expected.version,
      `${action} version comment drifted`
    );
  }
  assert.deepEqual(
    new Set(actionUses.map(([, action]) => action)),
    new Set(expectedPins.keys())
  );
  assert.doesNotMatch(
    workflow,
    /^\s*uses:\s+[^\s#]+@(v?\d+|main|master|latest)(?:\s|#|$)/gmu
  );
});

test("desktop package declares the workspace package manager for electron-builder", async () => {
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));

  assert.equal(packageJson.packageManager, "pnpm@10.11.0");
});

test("desktop package allowlists production app files and pruned runtime dependencies", async () => {
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));

  assert.deepEqual(packageJson.build.files, [
    "out/**/*",
    "package.json",
    "!**/*.map",
    "!**/.env*"
  ]);
  for (const dependency of ["electron-updater", "ws", "yazl"]) {
    assert.equal(
      typeof packageJson.dependencies[dependency],
      "string",
      `${dependency} must remain a production dependency so electron-builder includes it`
    );
    assert.equal(packageJson.devDependencies[dependency], undefined);
  }
  for (const forbiddenPattern of [
    "src/**/*",
    "test/**/*",
    "scripts/**/*",
    "dev-app-update.yml",
    ".env"
  ]) {
    assert.equal(packageJson.build.files.includes(forbiddenPattern), false);
  }
  assert.equal(
    packageJson.build.afterPack,
    "scripts/copy-vendored-node-resources-after-pack.mjs"
  );
  assert.equal(
    packageJson.build.afterAllArtifactBuild,
    "scripts/notarize-mac-dmg-artifacts.mjs"
  );
  for (const extraResource of [
    "build/tuttid",
    "build/tutti",
    "build/browser-mcp",
    "build/claude-sdk-sidecar"
  ]) {
    assert.equal(
      packageJson.build.extraResources.some(
        ({ from }) => from === extraResource
      ),
      true,
      `${extraResource} must remain an external packaged resource`
    );
  }
  const claudeSidecar = packageJson.build.extraResources.find(
    ({ from }) => from === "build/claude-sdk-sidecar"
  );
  assert.ok(claudeSidecar);
  for (const excluded of [
    "!**/*.map",
    "!**/*.spec.*",
    "!**/*.test.*",
    "!**/.env*"
  ]) {
    assert.equal(claudeSidecar.filter.includes(excluded), true, excluded);
  }
});

test("desktop vendoring excludes sidecar tests and non-runtime node resources", async () => {
  const sidecarPackage = JSON.parse(
    await readFile(
      new URL(
        "../../packages/agent/claude-sdk-sidecar/package.json",
        import.meta.url
      ),
      "utf8"
    )
  );
  const runtimeSources = resolveVendoredClaudeSidecarSourceFiles(
    sidecarPackage.files
  );

  assert.deepEqual(runtimeSources, [
    "src/main.ts",
    "src/normalizer.ts",
    "src/options.ts",
    "src/taskNotification.ts"
  ]);
  assert.equal(
    runtimeSources.some((file) => file.includes(".test.")),
    false
  );
  assert.throws(
    () => resolveVendoredClaudeSidecarSourceFiles(["src/main.test.ts"]),
    /must include src\/main\.ts/u
  );
  for (const path of [
    "/bundle/source.js.map",
    "/bundle/module.test.js",
    "/bundle/module.test.d.ts",
    "/bundle/module.spec.ts",
    "/bundle/module.spec.d.ts",
    "/bundle/.env.production"
  ]) {
    assert.equal(isVendoredNodeResourceExcluded(path), true, path);
  }
  assert.equal(
    isVendoredNodeResourceExcluded("/bundle/node_modules/pkg/package.json"),
    false
  );
});

test("desktop sidecar vendoring binds native Claude packages to the package target", async () => {
  assert.deepEqual(resolveClaudeSdkPlatformPackageNames("win32", ["x64"]), [
    "@anthropic-ai/claude-agent-sdk-win32-x64"
  ]);
  assert.deepEqual(
    resolveClaudeSdkPlatformPackageNames("darwin", ["x64", "arm64"]),
    [
      "@anthropic-ai/claude-agent-sdk-darwin-arm64",
      "@anthropic-ai/claude-agent-sdk-darwin-x64"
    ]
  );
  assert.throws(
    () => resolveClaudeSdkPlatformPackageNames("freebsd", ["x64"]),
    /Unsupported Claude SDK target OS/u
  );
  assert.throws(
    () => resolveClaudeSdkPlatformPackageNames("win32", ["ia32"]),
    /Unsupported Claude SDK target CPU/u
  );

  const buildScript = await readFile(buildScriptPath, "utf8");
  assert.match(
    buildScript,
    /win\)[\s\S]*?TUTTI_CLAUDE_SDK_SIDECAR_TARGET_OS=win32[\s\S]*?TUTTI_CLAUDE_SDK_SIDECAR_TARGET_CPUS=x64/u
  );
  assert.match(
    buildScript,
    /mac\|mac-unsigned\|mac-signed\)[\s\S]*?TUTTI_CLAUDE_SDK_SIDECAR_TARGET_OS=darwin[\s\S]*?TUTTI_CLAUDE_SDK_SIDECAR_TARGET_CPUS=x64,arm64/u
  );
});

test("desktop vendored runtimes use immutable npm locks and Windows-safe npm invocation", async () => {
  const [browserLock, claudeLock, browserScript, claudeScript] =
    await Promise.all([
      readJson(browserVendorLockPath),
      readJson(claudeVendorLockPath),
      readFile(browserVendorScriptPath, "utf8"),
      readFile(claudeVendorScriptPath, "utf8")
    ]);

  assert.deepEqual(browserLock.packages[""].dependencies, {
    "chrome-devtools-mcp": "1.2.0"
  });
  assert.deepEqual(claudeLock.packages[""].dependencies, {
    "@anthropic-ai/claude-agent-sdk": "0.3.201",
    zod: "^4.0.0"
  });
  for (const lock of [browserLock, claudeLock]) {
    assert.equal(lock.lockfileVersion, 3);
    assert.doesNotThrow(() =>
      validateVendoredRuntimeLock(
        lock,
        lock.packages[""].dependencies,
        "Vendored runtime"
      )
    );
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!path) {
        continue;
      }
      assert.match(entry.integrity, /^sha512-/u, path);
      assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//u, path);
    }
  }
  for (const script of [browserScript, claudeScript]) {
    assert.match(script, /installLockedVendoredRuntime/u);
    assert.match(script, /copyValidatedVendoredRuntimeLock/u);
    assert.doesNotMatch(script, /execFileSync\(\s*["']npm/u);
    assert.doesNotMatch(script, /["']install["']|--no-save/u);
  }

  assert.deepEqual(resolveNpmInvocation("linux"), {
    argsPrefix: [],
    executable: "npm"
  });
  assert.deepEqual(resolveNpmInvocation("win32", { ComSpec: "C:\\cmd.exe" }), {
    argsPrefix: ["/d", "/s", "/c", "npm.cmd"],
    executable: "C:\\cmd.exe"
  });

  const substitutedLock = structuredClone(claudeLock);
  substitutedLock.packages["node_modules/zod"].resolved =
    "https://registry.npmjs.org/debug/-/debug-4.4.3.tgz";
  assert.throws(
    () =>
      validateVendoredRuntimeLock(
        substitutedLock,
        claudeLock.packages[""].dependencies,
        "Claude SDK sidecar"
      ),
    /package URL does not match node_modules\/zod/u
  );

  const missingDirectEntry = structuredClone(browserLock);
  delete missingDirectEntry.packages["node_modules/chrome-devtools-mcp"];
  assert.throws(
    () =>
      validateVendoredRuntimeLock(
        missingDirectEntry,
        browserLock.packages[""].dependencies,
        "Browser MCP"
      ),
    /missing direct package entry: node_modules\/chrome-devtools-mcp/u
  );

  for (const invalidIntegrity of ["sha512-", "sha512-YQ==", "sha256-YQ=="]) {
    const invalidIntegrityLock = structuredClone(browserLock);
    invalidIntegrityLock.packages[
      "node_modules/chrome-devtools-mcp"
    ].integrity = invalidIntegrity;
    assert.throws(
      () =>
        validateVendoredRuntimeLock(
          invalidIntegrityLock,
          browserLock.packages[""].dependencies,
          "Browser MCP"
        ),
      /unpinned package entry: node_modules\/chrome-devtools-mcp/u
    );
  }

  const traversalEntry = structuredClone(claudeLock);
  traversalEntry.packages["../node_modules/zod"] = structuredClone(
    traversalEntry.packages["node_modules/zod"]
  );
  assert.throws(
    () =>
      validateVendoredRuntimeLock(
        traversalEntry,
        claudeLock.packages[""].dependencies,
        "Claude SDK sidecar"
      ),
    /unsupported package path: \.\.\/node_modules\/zod/u
  );
});

test("vendored runtime install identity includes dependency graph metadata", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tutti-vendor-lock-graph-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const packageDirectory = join(root, "node_modules", "debug");
  await mkdir(packageDirectory, { recursive: true });

  const dependencyGraph = {
    dependencies: { ms: "^2.1.3" },
    optionalDependencies: { "supports-color": "^8.1.1" },
    peerDependencies: { node: ">=18" }
  };
  const installedManifest = {
    ...dependencyGraph,
    name: "debug",
    version: "4.4.3"
  };
  const createLock = () => ({
    lockfileVersion: 3,
    packages: {
      "": { dependencies: { debug: "4.4.3" } },
      "node_modules/debug": {
        ...dependencyGraph,
        integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
        resolved: "https://registry.npmjs.org/debug/-/debug-4.4.3.tgz",
        version: "4.4.3"
      }
    }
  });
  await writeFile(
    join(packageDirectory, "package.json"),
    JSON.stringify(installedManifest)
  );

  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies"
  ]) {
    const lock = createLock();
    delete lock.packages["node_modules/debug"][field];
    await writeFile(join(root, "package-lock.json"), JSON.stringify(lock));
    assert.throws(
      () => verifyVendoredRuntimeInstall(root),
      new RegExp(`package ${field} do not match node_modules/debug`, "u")
    );
  }

  await writeFile(
    join(root, "package-lock.json"),
    JSON.stringify(createLock())
  );
  assert.doesNotThrow(() => verifyVendoredRuntimeInstall(root));
});

test("Claude vendoring prunes npm optional-package placeholders to the exact target", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tutti-claude-platform-prune-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const expected = join(root, "claude-agent-sdk-win32-x64");
  const emptyPlaceholder = join(root, "claude-agent-sdk-darwin-arm64");
  const populatedNonTarget = join(root, "claude-agent-sdk-linux-x64-musl");
  await Promise.all([
    mkdir(expected, { recursive: true }),
    mkdir(join(emptyPlaceholder, "empty"), { recursive: true }),
    mkdir(populatedNonTarget, { recursive: true })
  ]);
  await Promise.all([
    writeFile(join(expected, "package.json"), "{}\n"),
    writeFile(join(expected, "claude.exe"), "PE fixture"),
    writeFile(join(populatedNonTarget, "claude"), "ELF fixture")
  ]);

  assert.deepEqual(
    normalizeClaudeSdkPlatformPackages(root, [
      "@anthropic-ai/claude-agent-sdk-win32-x64"
    ]),
    ["@anthropic-ai/claude-agent-sdk-win32-x64"]
  );
  await assert.rejects(access(emptyPlaceholder));
  await assert.rejects(access(populatedNonTarget));

  await rm(join(expected, "claude.exe"));
  assert.throws(
    () =>
      normalizeClaudeSdkPlatformPackages(root, [
        "@anthropic-ai/claude-agent-sdk-win32-x64"
      ]),
    /did not materialize.*claude\.exe/u
  );
});

test("desktop package hardens the Electron runtime with production fuses", async () => {
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));

  assert.deepEqual(packageJson.build.electronFuses, {
    enableCookieEncryption: true,
    enableEmbeddedAsarIntegrityValidation: true,
    enableNodeCliInspectArguments: false,
    enableNodeOptionsEnvironmentVariable: false,
    onlyLoadAppFromAsar: true,
    runAsNode: false
  });
});

test("desktop package generates updater metadata for every release channel", async () => {
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));
  const workflow = await readFile(workflowPath, "utf8");

  assert.equal(packageJson.build?.generateUpdatesFilesForAllChannels, true);
  assert.match(workflow, /Materialize prerelease updater metadata/);
  assert.match(
    workflow,
    /needs\.resolve\.outputs\.release_channel\s*!=\s*'stable'/
  );
  assert.match(
    workflow,
    /cp apps\/desktop\/dist\/latest-mac\.yml "apps\/desktop\/dist\/\$\{TUTTI_DESKTOP_RELEASE_CHANNEL\}-mac\.yml"/
  );
});

test("desktop package uses a distinct product identity from tsh desktop", async () => {
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));

  assert.equal(packageJson.productName, "Tutti");
  assert.equal(packageJson.build.productName, "Tutti");
  assert.equal(packageJson.build.executableName, "Tutti");
});

test("desktop package ships ws as a runtime dependency for packaged main-process imports", async () => {
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));

  assert.equal(
    packageJson.dependencies.ws,
    "^8.21.0",
    "packaged desktop apps need ws in production dependencies because the main process requires it at runtime"
  );
  assert.equal(
    packageJson.devDependencies.ws,
    undefined,
    "ws should not live only in devDependencies or packaged apps will miss it"
  );
});

test("desktop release docs describe same-architecture macOS updater preference", async () => {
  const releaseDocsPath = new URL(
    "../../docs/conventions/desktop-release.md",
    import.meta.url
  );
  const releaseDocs = await readFile(releaseDocsPath, "utf8");

  assert.match(
    releaseDocs,
    /macOS auto-update metadata must keep x64, arm64, and universal zip entries/
  );
  assert.match(
    releaseDocs,
    /electron-updater should download the same-architecture zip first/
  );
});

test("desktop electron-vite config bundles ws into the packaged main process", async () => {
  const electronViteConfig = await readFile(electronViteConfigPath, "utf8");

  assert.match(
    electronViteConfig,
    /exclude:\s*\[[\s\S]*"ws"[\s\S]*\]/,
    "ws must stay excluded from runtime externalization so packaged apps bundle it into the main-process output"
  );
});

test("desktop electron-vite config disables bundled ws optional native dependencies", async () => {
  const electronViteConfig = await readFile(electronViteConfigPath, "utf8");

  assert.match(
    electronViteConfig,
    /const\s+bundledWsDefines\s*=\s*\{[\s\S]*process\.env\.WS_NO_BUFFER_UTIL[\s\S]*process\.env\.WS_NO_UTF_8_VALIDATE[\s\S]*\}/,
    "bundled ws optional native dependency defines must stay grouped together"
  );
  assert.match(
    electronViteConfig,
    /const\s+mainDefines\s*=\s*\{[\s\S]*\.\.\.bundledWsDefines[\s\S]*__TUTTI_ENTERPRISE_REMOTE_BUILD__[\s\S]*main:\s*\{[\s\S]*define:\s*mainDefines[\s\S]*plugins:\s*\[[\s\S]*externalizeRuntimeDeps[\s\S]*\]/,
    "bundled ws must not emit a startup-time bufferutil resolution stub"
  );
  assert.match(
    electronViteConfig,
    /preload:\s*\{[\s\S]*define:\s*bundledWsDefines[\s\S]*plugins:\s*\[[\s\S]*externalizeRuntimeDeps[\s\S]*\]/,
    "bundled ws must not emit a startup-time utf-8-validate resolution stub"
  );
});

test("browser node guest preload stays self-contained for sandboxed webviews", async () => {
  const preloadEntry = await readFile(browserNodeGuestPreloadPath, "utf8");

  assert.doesNotMatch(
    preloadEntry,
    /shared\/contracts\/ipc/,
    "sandboxed webview guest preload must not import shared IPC contracts because Rollup may emit a required chunk"
  );
  assert.match(preloadEntry, /browser:guestOpenUrl/);
  assert.match(preloadEntry, /browser:guestDiagnostic/);
});

test("browser workbench loopback proxy uses static ws imports for bundleable desktop runtime code", async () => {
  const loopbackPreviewProxy = await readFile(loopbackPreviewProxyPath, "utf8");

  assert.doesNotMatch(
    loopbackPreviewProxy,
    /createRequire\(import\.meta\.url\)/,
    "desktop runtime code should avoid createRequire for ws so ESM main-process imports stay analyzable"
  );
  assert.doesNotMatch(
    loopbackPreviewProxy,
    /require\("ws"\)/,
    'desktop runtime code should avoid require("ws") so electron-vite can bundle the dependency into the packaged main process'
  );
  assert.match(
    loopbackPreviewProxy,
    /import WebSocket(?:,\s*\{\s*WebSocketServer\s*\})? from "ws"|import WebSocket,\s*\{\s*WebSocketServer\s*\} from "ws"/,
    "desktop runtime code should statically import ws entry points"
  );
});

test("workspace root declares package workspaces for electron-builder fallback discovery", async () => {
  const packageJson = JSON.parse(
    await readFile(workspaceRootPackagePath, "utf8")
  );

  assert.deepEqual(packageJson.workspaces, [
    "apps/*",
    "packages/*/*",
    "services/tuttid/builtin-apps/tutti-onboarding",
    "tools/fixtures/*"
  ]);
});

test("desktop packaging provides an application icon resource", async () => {
  await access(desktopBuildIconPath);
});

test("desktop windows packaging cross-builds matching x64 Go binaries from the repo root", async () => {
  const buildScript = await readFile(buildScriptPath, "utf8");

  assert.match(buildScript, /npm_package_json="\$\{ROOT_DIR\}\/package\.json"/);
  assert.match(buildScript, /INIT_CWD="\$\{ROOT_DIR\}"/);
  assert.equal(
    [...buildScript.matchAll(/CGO_ENABLED=0 GOOS=windows GOARCH=amd64/g)]
      .length,
    2
  );
  assert.match(buildScript, /electron-builder --win --x64 --publish never/);
  assert.match(
    buildScript,
    /prepare_desktop_dist\(\)[\s\S]*?rm -rf "\$\{APP_DIR\}\/dist"[\s\S]*?run_timed_phase "prepare_desktop_dist" prepare_desktop_dist/u
  );
  assert.match(
    buildScript,
    /verify-windows-pe\.mjs[\s\S]*DAEMON_BUNDLE_DIR[\s\S]*CLI_BUNDLE_DIR/
  );
});

test("desktop Local Linux packaging rejects non-Linux hosts before preparation", async () => {
  const buildScript = await readFile(buildScriptPath, "utf8");
  const nativeGuard = buildScript.match(
    /require_linux_packaging_host\(\) \{[\s\S]*?\n\}/u
  )?.[0];
  assert.ok(nativeGuard, "Local Linux native-host guard should exist");
  assert.match(nativeGuard, /node -p 'process\.platform'/u);
  assert.match(nativeGuard, /!= "linux"/u);

  const localBranch = buildScript.match(
    /unpack\|mac\|mac-unsigned\|mac-signed\|win\|linux\)[\s\S]*?\n    ;;/u
  )?.[0];
  assert.ok(localBranch, "Local package branch should be extractable");
  assert.match(
    localBranch,
    /if \[\[ "\$\{VARIANT\}" == "linux" \]\]; then\s+require_linux_packaging_host\s+fi[\s\S]*?prepare_builtin_apps/u
  );
});

test("desktop enterprise packaging seam requires product module and skips Local preparation", async () => {
  const buildScript = await readFile(buildScriptPath, "utf8");
  const packageJson = JSON.parse(await readFile(desktopPackagePath, "utf8"));

  const enterpriseScripts = {
    "build:enterprise:unpack": "enterprise-unpack",
    "build:enterprise:linux": "enterprise-linux",
    "build:enterprise:mac:unsigned": "enterprise-mac-unsigned",
    "build:enterprise:mac:signed": "enterprise-mac-signed",
    "build:enterprise:win": "enterprise-win",
    "build:enterprise:win:signed": "enterprise-win-signed"
  };

  for (const [script, variant] of Object.entries(enterpriseScripts)) {
    assert.equal(
      packageJson.scripts[script],
      `bash ../../tools/scripts/build-desktop-package.sh ${variant}`,
      `${script} must invoke the matching enterprise variant`
    );
  }

  assert.match(
    buildScript,
    /enterprise-unpack\|enterprise-linux\|enterprise-mac-unsigned\|enterprise-mac-signed\|enterprise-win\|enterprise-win-signed\)/
  );
  assert.match(buildScript, /require_enterprise_product_module/);
  assert.match(
    buildScript,
    /TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT=1\s+\\\n\s*TUTTI_ENTERPRISE_PRODUCT_MODULE="\$\{TUTTI_ENTERPRISE_PRODUCT_MODULE\}"\s+\\\n\s*pnpm build/
  );
  assert.match(
    buildScript,
    /prepare_desktop_enterprise_outputs\(\)[\s\S]*?rm -rf "\$\{APP_DIR\}\/out-enterprise" "\$\{APP_DIR\}\/dist-enterprise"/u
  );
  assert.match(
    buildScript,
    /prepare_desktop_enterprise_outputs\(\)[\s\S]*?rm -rf "\$\{APP_DIR\}\/out-enterprise" "\$\{APP_DIR\}\/dist-enterprise" \|\| return/u
  );
  assert.match(
    buildScript,
    /prepare_desktop_enterprise_outputs" prepare_desktop_enterprise_outputs[\s\S]*?"pnpm_build" run_pnpm_build_enterprise/u
  );
  assert.equal(
    buildScript.includes('TUTTI_ENTERPRISE_PRODUCT_MODULE}" != /*'),
    false
  );

  const enterpriseBranch = buildScript.match(
    /enterprise-unpack\|enterprise-linux\|enterprise-mac-unsigned\|enterprise-mac-signed\|enterprise-win\|enterprise-win-signed\)[\s\S]*?\n  \*\)/
  )?.[0];
  assert.ok(enterpriseBranch, "enterprise branch should be extractable");
  assert.match(
    enterpriseBranch,
    /acquire_enterprise_package_lock[\s\S]*?trap release_enterprise_package_lock EXIT[\s\S]*?prepare_desktop_enterprise/u
  );
  assert.match(
    buildScript,
    /ENTERPRISE_PACKAGE_LOCK_DIR="\$\{ROOT_DIR\}\/\.tmp\/desktop-enterprise-package\.lock"/u
  );
  for (const phase of [
    "prepare_builtin_apps",
    "prepare_packaged_daemon",
    "prepare_browser_mcp",
    "prepare_claude_sdk_sidecar"
  ]) {
    assert.equal(
      enterpriseBranch.includes(`run_timed_phase "${phase}" ${phase}`),
      false,
      `enterprise branch must not invoke ${phase}`
    );
  }

  assert.match(
    buildScript,
    /run_electron_builder_enterprise_unpack[\s\S]*?electron-builder --dir --publish never -c electron-builder\.enterprise\.yml/u
  );
  assert.match(
    buildScript,
    /run_electron_builder_enterprise_unpack\(\)[\s\S]*?platform_arch="\$\(node -p [^\n]+\)" \|\| return[\s\S]*?case "\$\{platform_arch\}" in/u
  );
  assert.match(
    buildScript,
    /run_electron_builder_enterprise_linux[\s\S]*?electron-builder --linux AppImage --publish never -c electron-builder\.enterprise\.yml/u
  );
  assert.match(
    buildScript,
    /run_electron_builder_enterprise_linux[\s\S]*?verify_enterprise_package_layout linux x64/u
  );
  assert.match(
    buildScript,
    /run_electron_builder_enterprise_win[\s\S]*?electron-builder --win --x64 --publish never -c electron-builder\.enterprise\.yml/u
  );
  assert.match(
    buildScript,
    /run_electron_builder_enterprise_win[\s\S]*?verify_enterprise_package_layout win32 x64/u
  );
  assert.match(
    buildScript,
    /run_electron_builder_enterprise_mac_unsigned[\s\S]*?electron-builder --mac --x64 --arm64 --universal --publish never -c electron-builder\.enterprise\.yml/u
  );
  assert.match(
    buildScript,
    /run_electron_builder_enterprise_mac_signed[\s\S]*?electron-builder --mac --x64 --arm64 --universal --publish never -c electron-builder\.enterprise\.yml/u
  );
  for (const functionName of [
    "run_electron_builder_enterprise_unpack",
    "run_electron_builder_enterprise_linux",
    "run_electron_builder_enterprise_mac_unsigned",
    "run_electron_builder_enterprise_mac_signed",
    "run_electron_builder_enterprise_win"
  ]) {
    const functionBody = buildScript.match(
      new RegExp(`${functionName}\\(\\) \\{[\\s\\S]*?\\n\\}`, "u")
    )?.[0];
    assert.ok(functionBody, `${functionName} should be extractable`);
    assert.match(
      functionBody,
      /pnpm exec electron-builder[^\n]*\|\| return/u,
      `${functionName} must not mask an electron-builder failure`
    );
  }
  assert.match(
    buildScript,
    /enterprise-mac-signed[\s\S]*?require_signed_macos_release_environment/u
  );
  assert.match(
    buildScript,
    /enterprise-linux[\s\S]*?require_enterprise_linux_packaging_host/u
  );
  assert.match(
    buildScript,
    /enterprise-mac-signed[\s\S]*?require_enterprise_signed_macos_policy/u
  );
  assert.match(buildScript, /TUTTI_ENTERPRISE_PRODUCT_MODULE_SHA256/u);
  assert.match(buildScript, /TUTTI_ENTERPRISE_MAC_TEAM_ID/u);
});

test("desktop Enterprise signed Windows packaging is native, isolated, pinned, and fail closed", async () => {
  const [buildScript, packageJson, signedConfig] = await Promise.all([
    readFile(buildScriptPath, "utf8"),
    readJson(desktopPackagePath),
    readFile(enterpriseWindowsSignedBuilderConfigPath, "utf8").then(parseYaml)
  ]);

  assert.equal(
    packageJson.scripts["build:enterprise:win:signed"],
    "bash ../../tools/scripts/build-desktop-package.sh enterprise-win-signed"
  );
  assert.equal(signedConfig.extends, "./electron-builder.enterprise.yml");
  assert.equal(signedConfig.forceCodeSigning, true);
  assert.equal(signedConfig.directories.output, "dist-enterprise-signed");
  assert.deepEqual(signedConfig.win.target, ["nsis"]);
  assert.equal(signedConfig.win.verifyUpdateCodeSignature, true);
  assert.deepEqual(signedConfig.win.signtoolOptions.signingHashAlgorithms, [
    "sha256"
  ]);
  assert.equal(
    signedConfig.win.signtoolOptions.rfc3161TimeStampServer,
    "https://timestamp.digicert.com"
  );
  assert.equal(signedConfig.win.signtoolOptions.timeStampServer, undefined);
  assert.equal(signedConfig.win.signtoolOptions.certificateFile, undefined);
  assert.equal(signedConfig.win.signtoolOptions.certificateSha1, undefined);
  assert.equal(signedConfig.win.signtoolOptions.publisherName, undefined);
  assert.equal(signedConfig.publish, undefined);

  const nativeGuard = buildScript.match(
    /require_native_windows_x64\(\) \{[\s\S]*?\n\}/u
  )?.[0];
  assert.ok(nativeGuard, "signed Windows native guard should exist");
  assert.match(nativeGuard, /process\.platform/u);
  assert.match(nativeGuard, /process\.arch/u);
  assert.match(nativeGuard, /win32:x64/u);

  const environmentPreflight = buildScript.match(
    /require_enterprise_signed_windows_environment\(\) \{[\s\S]*?\n\}/u
  )?.[0];
  assert.ok(environmentPreflight, "signed Windows preflight should exist");
  for (const genericName of ["CSC_LINK", "CSC_KEY_PASSWORD", "CSC_NAME"]) {
    assert.match(
      environmentPreflight,
      new RegExp(`unset[^\\n]*\\b${genericName}\\b`, "u")
    );
  }
  for (const requiredName of [
    "WIN_CSC_LINK",
    "WIN_CSC_KEY_PASSWORD",
    "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SHA1",
    "TUTTI_ENTERPRISE_WINDOWS_SIGNER_SUBJECT"
  ]) {
    assert.match(
      environmentPreflight,
      new RegExp(`\\b${requiredName}\\b`, "u")
    );
  }
  assert.match(
    environmentPreflight,
    /verify-enterprise-windows-authenticode\.mjs[\s\S]*?--validate-environment[\s\S]*?--arch x64/u
  );

  const signedOutputPreparation = buildScript.match(
    /prepare_desktop_enterprise_signed_windows_outputs\(\) \{[\s\S]*?\n\}/u
  )?.[0];
  assert.ok(signedOutputPreparation);
  assert.match(signedOutputPreparation, /out-enterprise/u);
  assert.match(signedOutputPreparation, /dist-enterprise-signed/u);
  assert.doesNotMatch(
    signedOutputPreparation,
    /"\$\{APP_DIR\}\/dist-enterprise"/u
  );

  const signedBuilder = buildScript.match(
    /run_electron_builder_enterprise_win_signed\(\) \{[\s\S]*?\n\}/u
  )?.[0];
  assert.ok(signedBuilder, "signed Windows builder should exist");
  for (const debugName of ["DEBUG", "NODE_DEBUG", "RUST_LOG"]) {
    assert.match(
      signedBuilder,
      new RegExp(`\\n\\s*${debugName}=\\s*\\\\`, "u")
    );
  }
  for (const genericName of ["CSC_LINK", "CSC_KEY_PASSWORD", "CSC_NAME"]) {
    assert.match(
      signedBuilder,
      new RegExp(`\\n\\s*${genericName}=\\s*\\\\`, "u")
    );
  }
  assert.doesNotMatch(signedBuilder, /-u WIN_CSC_(?:LINK|KEY_PASSWORD)/u);
  assert.match(
    signedBuilder,
    /electron-builder --win --x64 --publish never -c electron-builder\.enterprise\.windows-signed\.yml/u
  );
  assert.match(
    signedBuilder,
    /electron-builder[\s\S]*?\|\| builder_status=\$\?[\s\S]*?unset WIN_CSC_LINK WIN_CSC_KEY_PASSWORD[\s\S]*?builder_status[\s\S]*?return "\$\{builder_status\}"[\s\S]*?verify_enterprise_package_layout[\s\S]*?\|\| return[\s\S]*?verify_enterprise_windows_authenticode/u
  );
  assert.match(
    signedBuilder,
    /verify_enterprise_package_layout[\s\S]*?win32[\s\S]*?x64[\s\S]*?dist-enterprise-signed/u
  );
  assert.match(signedBuilder, /verify_enterprise_windows_authenticode/u);

  const authenticodeVerification = buildScript.match(
    /verify_enterprise_windows_authenticode\(\) \{[\s\S]*?\n\}/u
  )?.[0];
  assert.ok(authenticodeVerification);
  assert.match(authenticodeVerification, /--dist "\$\{dist_directory\}"/u);
  assert.match(
    authenticodeVerification,
    /--expected-version "\$\{DESKTOP_BUILD_VERSION\}"/u
  );

  assert.match(
    buildScript,
    /enterprise-win-signed[\s\S]*?require_enterprise_signed_product_module_policy[\s\S]*?require_enterprise_signed_windows_environment/u
  );
  assert.match(
    buildScript,
    /run_pnpm_build_enterprise\(\)[\s\S]*?enterprise-win-signed[\s\S]*?-u WIN_CSC_LINK[\s\S]*?-u WIN_CSC_KEY_PASSWORD[\s\S]*?pnpm build/u
  );
  assert.match(
    buildScript,
    /prepare_desktop_enterprise_signed_windows_outputs" prepare_desktop_enterprise_signed_windows_outputs[\s\S]*?"pnpm_build" run_pnpm_build_enterprise/u
  );
});

test("desktop Enterprise unsigned Windows packaging clears signing inputs and remains structural-only", async () => {
  const buildScript = await readFile(buildScriptPath, "utf8");
  const unsignedBuilder = buildScript.match(
    /run_electron_builder_enterprise_win\(\) \{[\s\S]*?\n\}/u
  )?.[0];
  assert.ok(
    unsignedBuilder,
    "unsigned Enterprise Windows builder should exist"
  );
  for (const name of [
    "WIN_CSC_LINK",
    "WIN_CSC_KEY_PASSWORD",
    "CSC_LINK",
    "CSC_KEY_PASSWORD",
    "CSC_NAME"
  ]) {
    assert.match(unsignedBuilder, new RegExp(`\\n\\s*${name}=\\s*\\\\`, "u"));
  }
  assert.match(
    unsignedBuilder,
    /electron-builder --win --x64 --publish never -c electron-builder\.enterprise\.yml/u
  );
  assert.match(unsignedBuilder, /verify_enterprise_package_layout win32 x64/u);
  assert.doesNotMatch(unsignedBuilder, /authenticode/iu);
  assert.doesNotMatch(unsignedBuilder, /windows-signed/iu);
  assert.match(
    buildScript,
    /enterprise-win"[\s\S]*?clear_windows_signing_environment/u
  );
});

test("public workflows do not expose the private Enterprise Windows signing lane", async () => {
  const workflowsDirectory = new URL(
    "../../.github/workflows/",
    import.meta.url
  );
  const workflowNames = await readdir(workflowsDirectory);
  for (const workflowName of workflowNames) {
    if (!/\.ya?ml$/u.test(workflowName)) {
      continue;
    }
    const workflow = await readFile(
      new URL(workflowName, workflowsDirectory),
      "utf8"
    );
    assert.doesNotMatch(workflow, /build:enterprise:win:signed/u);
    assert.doesNotMatch(workflow, /enterprise\.windows-signed\.yml/u);
    assert.doesNotMatch(workflow, /TUTTI_ENTERPRISE_WINDOWS_SIGNER_/u);
    assert.doesNotMatch(workflow, /WIN_CSC_(?:LINK|KEY_PASSWORD)/u);
  }
});

test("Enterprise macOS after-pack hook replaces permissive Electron transport policy", async (t) => {
  const appOutDir = await mkdtemp(join(tmpdir(), "tutti-enterprise-mac-pack-"));
  t.after(() => rm(appOutDir, { force: true, recursive: true }));
  await mkdir(join(appOutDir, "TuttiEnterprise.app", "Contents"), {
    recursive: true
  });
  await writeFile(
    join(appOutDir, "TuttiEnterprise.app", "Contents", "Info.plist"),
    "fixture"
  );
  const calls = [];
  assert.equal(
    await hardenEnterpriseMacBundleAfterPack(
      { appOutDir, electronPlatformName: "darwin" },
      async (...args) => {
        calls.push(args);
      }
    ),
    true
  );
  assert.deepEqual(calls, [
    [
      "plutil",
      [
        "-replace",
        "NSAppTransportSecurity",
        "-json",
        JSON.stringify(enterpriseMacAppTransportSecurity),
        join(appOutDir, "TuttiEnterprise.app", "Contents", "Info.plist")
      ],
      { maxBuffer: 1024 * 1024, timeout: 10_000 }
    ]
  ]);
  assert.equal(
    await hardenEnterpriseMacBundleAfterPack(
      { appOutDir, electronPlatformName: "win32" },
      async () => assert.fail("non-macOS packaging must not invoke plutil")
    ),
    false
  );
});

test("desktop enterprise package has a distinct Remote-only product identity", async () => {
  const config = parseYaml(await readFile(enterpriseBuilderConfigPath, "utf8"));

  assert.equal(config.appId, "sh.tutti.enterprise");
  assert.equal(config.productName, "Tutti Enterprise");
  assert.equal(config.executableName, "TuttiEnterprise");
  assert.equal(
    config.afterPack,
    "scripts/harden-enterprise-mac-bundle-after-pack.mjs"
  );
  assert.equal(config.directories.output, "dist-enterprise");
  assert.deepEqual(config.extraMetadata, {
    description: "Tutti Enterprise Remote desktop shell.",
    main: "./out-enterprise/main/index.js",
    name: "tutti-enterprise-desktop",
    productName: "Tutti Enterprise"
  });
  assert.deepEqual(config.files, [
    "out-enterprise/**/*",
    "package.json",
    "!**/*.map",
    "!**/.env*"
  ]);
  assert.deepEqual(config.protocols, [
    {
      name: "Tutti Enterprise OIDC",
      schemes: ["tutti-enterprise"]
    }
  ]);
  assert.equal(config.extraResources, undefined);
  assert.equal(config.publish, undefined);
  assert.equal(config.generateUpdatesFilesForAllChannels, false);
  assert.equal(
    config.mac.entitlements,
    "build/entitlements.enterprise.mac.plist"
  );
  assert.equal(
    config.mac.entitlementsInherit,
    "build/entitlements.enterprise.mac.inherit.plist"
  );
  assert.deepEqual(config.mac.extendInfo, {
    NSAppTransportSecurity: {
      NSAllowsArbitraryLoads: false,
      NSAllowsLocalNetworking: false
    }
  });
  assert.deepEqual(config.electronFuses, {
    enableCookieEncryption: true,
    enableEmbeddedAsarIntegrityValidation: true,
    enableNodeCliInspectArguments: false,
    enableNodeOptionsEnvironmentVariable: false,
    onlyLoadAppFromAsar: true,
    runAsNode: false
  });
});

test("desktop enterprise product build fixes its main and Remote preload entry", async () => {
  const config = await readFile(electronViteConfigPath, "utf8");
  const productEntrypoint = await readFile(
    enterpriseProductEntrypointPath,
    "utf8"
  );
  const productMain = await readFile(enterpriseProductMainPath, "utf8");
  const entitlements = await readFile(enterpriseEntitlementsPath, "utf8");
  const gitignore = await readFile(gitignorePath, "utf8");
  const builder = parseYaml(
    await readFile(enterpriseBuilderConfigPath, "utf8")
  );

  assert.match(config, /TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT/u);
  assert.match(config, /TUTTI_ENTERPRISE_PRODUCT_MODULE/u);
  assert.match(config, /src\/main\/enterprise\/productMain\.ts/u);
  assert.match(config, /enterpriseRemoteClientProductOutputRoot/u);
  for (const output of ["main", "preload", "renderer"]) {
    assert.match(
      config,
      new RegExp(
        `enterpriseRemoteClientProductOutputRoot,[\\s\\S]{0,80}"${output}"`,
        "u"
      )
    );
  }
  assert.match(
    config,
    /enterpriseRemoteClientProductBuild[\s\S]*?input:\s*\{[\s\S]*?remote:\s*resolve\("src\/preload\/remote\.ts"\)/u
  );
  assert.match(
    config,
    /Enterprise Remote main must not bundle Local privileged module/u
  );
  assert.match(config, /desktopDaemonRuntime\.ts/u);
  assert.match(config, /cli\/cliInstaller\.ts/u);
  assert.match(config, /update\/appUpdateService\.ts/u);
  assert.match(config, /ipc\/computerUse\.ts/u);
  assert.match(config, /developerLogsDesktop\.ts/u);
  assert.match(config, /node:child_process/u);
  assert.match(config, /"child_process"/u);
  assert.match(config, /item\.dynamicImports/u);
  assert.match(config, /dynamicallyImportedIds/u);
  assert.match(
    productMain,
    /loadProductModule:\s*\(\)\s*=>\s*import\("@tutti-os\/enterprise-desktop-product"\)/u
  );
  assert.match(
    productMain,
    /registerTuttiAssetProtocolScheme\(\);[\s\S]*?startEnterpriseDesktopProductFromModule/u
  );
  const runtimeScheme = productEntrypoint.match(
    /enterpriseDesktopProductProtocolScheme\s*=\s*"([^"]+)"/u
  )?.[1];
  assert.equal(runtimeScheme, builder.protocols[0].schemes[0]);
  assert.doesNotMatch(entitlements, /disable-library-validation/u);
  assert.doesNotMatch(entitlements, /get-task-allow/u);
  assert.match(gitignore, /^apps\/desktop\/dist-enterprise\/$/mu);
  assert.match(gitignore, /^apps\/desktop\/out-enterprise\/$/mu);
});

test("desktop Local packaging branch remains unchanged after enterprise seam addition", async () => {
  const buildScript = await readFile(buildScriptPath, "utf8");

  assert.match(
    buildScript,
    /unpack\|mac\|mac-unsigned\|mac-signed\|win\|linux\)/
  );
  assert.match(
    buildScript,
    /run_timed_phase "prepare_builtin_apps" prepare_builtin_apps/
  );
  assert.match(
    buildScript,
    /run_timed_phase "prepare_packaged_daemon" prepare_packaged_daemon/
  );
  assert.match(
    buildScript,
    /run_timed_phase "prepare_browser_mcp" prepare_browser_mcp/
  );
  assert.match(
    buildScript,
    /run_timed_phase "prepare_claude_sdk_sidecar" prepare_claude_sdk_sidecar/
  );
  assert.match(buildScript, /run_timed_phase "pnpm_build" run_pnpm_build/);
  assert.match(
    buildScript,
    /run_timed_phase "prepare_desktop_dist" prepare_desktop_dist/
  );
  assert.match(
    buildScript,
    /prepare_desktop_dist\(\)[\s\S]*?rm -rf "\$\{APP_DIR\}\/dist"/u
  );
});

test("desktop Windows binary verification parses AMD64 PE32+ headers", () => {
  const executable = Buffer.alloc(512);
  executable.write("MZ", 0, "ascii");
  executable.writeUInt32LE(0x80, 0x3c);
  executable.write("PE\0\0", 0x80, "binary");
  executable.writeUInt16LE(0x8664, 0x84);
  executable.writeUInt16LE(0xf0, 0x94);
  executable.writeUInt16LE(0x20b, 0x98);

  assert.deepEqual(inspectWindowsAmd64PE(executable), {
    architecture: "amd64",
    format: "PE32+"
  });

  const wrongArchitecture = Buffer.from(executable);
  wrongArchitecture.writeUInt16LE(0x014c, 0x84);
  assert.throws(
    () => inspectWindowsAmd64PE(wrongArchitecture),
    /not an AMD64 image/u
  );
  const wrongFormat = Buffer.from(executable);
  wrongFormat.writeUInt16LE(0x10b, 0x98);
  assert.throws(
    () => inspectWindowsAmd64PE(wrongFormat),
    /not a PE32\+ image/u
  );
});

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}
