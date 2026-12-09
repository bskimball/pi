import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MAX_LOG_BYTES, rotateIfNeeded } from "../crash-logger/internal/log-rotate.ts";

it("recognizes model probes by their cwd basename on Windows and POSIX", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-probe-test-"));
  const previousStateDir = process.env.PI_TERMINAL_WATCHDOG_STATE_DIR;
  // Importing the logger writes a startup breadcrumb; keep it out of the live state directory.
  process.env.PI_TERMINAL_WATCHDOG_STATE_DIR = directory;
  try {
    const { isModelProbeCwd } = await import("../crash-logger.ts");
    for (const cwd of [
      String.raw`C:\Users\bskim\AppData\Local\Temp\apex-pi-model-probe-inJIT0`,
      "/tmp/apex-pi-model-probe-inJIT0",
      "/tmp/APEX-PI-MODEL-PROBE-inJIT0/",
    ]) {
      assert.equal(isModelProbeCwd(cwd), true, cwd);
    }
    for (const cwd of [
      String.raw`C:\Users\bskim\.pi`,
      String.raw`C:\Users\bskim\Work`,
      "/tmp/apex-pi-model-probe-inJIT0/workspace",
      "/tmp/not-apex-pi-model-probe-inJIT0",
    ]) {
      assert.equal(isModelProbeCwd(cwd), false, cwd);
    }
  } finally {
    if (previousStateDir === undefined) delete process.env.PI_TERMINAL_WATCHDOG_STATE_DIR;
    else process.env.PI_TERMINAL_WATCHDOG_STATE_DIR = previousStateDir;
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("crash log rotation", () => {
  it("renames the complete active log instead of rewriting it in place", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-crash-"));
    const logPath = join(directory, "pi-crash.log");
    const original = `=== first event ===\n${"x".repeat(MAX_LOG_BYTES)}\n`;
    writeFileSync(logPath, original, "utf8");

    rotateIfNeeded(logPath);

    assert.throws(() => statSync(logPath));
    const archives = readdirSync(directory).filter((name) =>
      name.startsWith("pi-crash.rotated."),
    );
    assert.equal(archives.length, 1);
    assert.equal(readFileSync(join(directory, archives[0]), "utf8"), original);
  });

  it("rotates different log names into independent archive namespaces", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-crash-"));
    const crashPath = join(directory, "pi-crash.log");
    const lifecyclePath = join(directory, "pi-lifecycle.log");

    writeFileSync(crashPath, "c".repeat(MAX_LOG_BYTES), "utf8");
    writeFileSync(lifecyclePath, "l".repeat(MAX_LOG_BYTES), "utf8");
    rotateIfNeeded(crashPath);
    rotateIfNeeded(lifecyclePath);

    const archives = readdirSync(directory);
    assert.equal(
      archives.filter((name) => name.startsWith("pi-crash.rotated.")).length,
      1,
    );
    assert.equal(
      archives.filter((name) => name.startsWith("pi-lifecycle.rotated.")).length,
      1,
    );
  });

  it("retains only the newest complete rotated generation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-crash-"));
    const logPath = join(directory, "pi-crash.log");

    writeFileSync(logPath, "a".repeat(MAX_LOG_BYTES), "utf8");
    rotateIfNeeded(logPath);
    await new Promise((resolve) => setTimeout(resolve, 5));
    writeFileSync(logPath, "b".repeat(MAX_LOG_BYTES), "utf8");
    rotateIfNeeded(logPath);

    const archives = readdirSync(directory).filter((name) =>
      name.startsWith("pi-crash.rotated."),
    );
    assert.equal(archives.length, 1);
    assert.equal(readFileSync(join(directory, archives[0]), "utf8"), "b".repeat(MAX_LOG_BYTES));
  });
});
