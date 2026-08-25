import assert from "node:assert/strict";
import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { flushDesktopLogger, setupDesktopLogger } from "./logging.ts";

test("remote desktop logger never creates or writes the Local log sink", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tutti-remote-logger-"));
  const logPath = join(directory, "remote-content.log");
  const previousOutput = process.env.TUTTI_DESKTOP_LOG_OUTPUT;
  const previousPath = process.env.TUTTI_DESKTOP_LOG_PATH;
  process.env.TUTTI_DESKTOP_LOG_OUTPUT = "file";
  process.env.TUTTI_DESKTOP_LOG_PATH = logPath;

  try {
    const logger = await setupDesktopLogger({ runtimeMode: "remote" });
    logger.error("server-controlled error", {
      assignment_id: "assignment-secret",
      error: "remote-content-secret"
    });
    await flushDesktopLogger();
    await assert.rejects(access(logPath), { code: "ENOENT" });
    await logger.close();
  } finally {
    restoreEnvironment("TUTTI_DESKTOP_LOG_OUTPUT", previousOutput);
    restoreEnvironment("TUTTI_DESKTOP_LOG_PATH", previousPath);
  }
});

function restoreEnvironment(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}
