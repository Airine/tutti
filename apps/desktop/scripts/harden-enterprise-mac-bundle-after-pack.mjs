import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const enterpriseMacAppTransportSecurity = Object.freeze({
  NSAllowsArbitraryLoads: false,
  NSAllowsLocalNetworking: false
});

export async function hardenEnterpriseMacBundleAfterPack(
  context,
  runCommand = execFileAsync
) {
  if (context?.electronPlatformName !== "darwin") {
    return false;
  }
  const appEntries = (
    await readdir(context.appOutDir, { withFileTypes: true })
  ).filter(
    (entry) =>
      entry.isDirectory() &&
      !entry.isSymbolicLink() &&
      entry.name === "TuttiEnterprise.app"
  );
  if (appEntries.length !== 1) {
    throw new Error(
      `Expected one TuttiEnterprise.app after pack, found ${appEntries.length}.`
    );
  }
  const plistPath = join(
    context.appOutDir,
    appEntries[0].name,
    "Contents",
    "Info.plist"
  );
  await runCommand(
    "plutil",
    [
      "-replace",
      "NSAppTransportSecurity",
      "-json",
      JSON.stringify(enterpriseMacAppTransportSecurity),
      plistPath
    ],
    { maxBuffer: 1024 * 1024, timeout: 10_000 }
  );
  return true;
}

export default hardenEnterpriseMacBundleAfterPack;
