import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createAbortError, raceAbort } from "../abort.ts";
import { LspManager } from "../manager.ts";

describe("manager lifecycle", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-lsp-mgr-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("dispose leaves manager shut down until rearm", async () => {
    const manager = new LspManager();
    manager.setCwd(process.cwd());
    await manager.dispose();
    assert.equal(manager.isDisposed, true);
    const result = await manager.execute({
      operation: "workspace_symbols",
      query: "Nope",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /shut down/i);

    manager.rearm(process.cwd());
    assert.equal(manager.isDisposed, false);
  });

  it("caches missing servers across paths and calls until cwd changes or rearm", async () => {
    const workspace = join(dir, "availability");
    const configDir = join(workspace, ".pi");
    mkdirSync(configDir, { recursive: true });
    const bin = join(configDir, "server");
    writeFileSync(join(configDir, "lsp.json"), JSON.stringify({
      servers: {
        typescript: { command: "./server" },
        go: { command: process.execPath },
      },
    }));

    const manager = new LspManager();
    manager.setCwd(workspace);
    try {
      assert.equal(manager.hasServerForPath("main.ts"), false);
      assert.equal(manager.hasServerForPath("main.go"), true);
      writeFileSync(bin, "");
      manager.setCwd(workspace);
      assert.equal(manager.hasServerForPath("main.js"), false);
      const result = await manager.execute({ operation: "diagnostics", path: "main.ts" });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /No language server found for typescript/);

      manager.rearm();
      assert.equal(manager.hasServerForPath("main.ts"), true);
      rmSync(bin);
      manager.setCwd(dir);
      manager.setCwd(workspace);
      assert.equal(manager.hasServerForPath("main.ts"), false);
    } finally {
      await manager.dispose();
    }
    assert.equal(manager.hasServerForPath("main.go"), false);
  });

  it("shared startup: one caller's abort does not reject the shared promise for others", async () => {
    // Unit-level raceAbort contract used by clientFor for shared starts.
    let settle!: (value: string) => void;
    const shared = new Promise<string>((resolve) => {
      settle = resolve;
    });

    const a = new AbortController();
    const waitA = raceAbort(shared, a.signal);
    const waitB = raceAbort(shared, undefined);

    a.abort();
    await assert.rejects(waitA, (err: Error) => err.name === "AbortError");

    settle("ready");
    assert.equal(await waitB, "ready");
  });

  it("failed shared startup is handled without unhandledRejection", async () => {
    const workspace = join(dir, "failed-start");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "main.go"), "package main\n");
    // Resolve successfully but exit during initialization to exercise startup cleanup.
    mkdirSync(join(workspace, ".pi"), { recursive: true });
    writeFileSync(
      join(workspace, ".pi", "lsp.json"),
      JSON.stringify({
        servers: {
          go: { command: process.execPath, args: ["-e", "process.exit(1)"] },
        },
      }),
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const manager = new LspManager();
    manager.setCwd(workspace);
    try {
      const result = await manager.execute({
        operation: "document_symbols",
        path: join(workspace, "main.go"),
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Failed to initialize go language server/i);

      // Allow any stray microtasks from map cleanup to run.
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${String(unhandled[0])}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await manager.dispose();
    }
  });

  it("createAbortError is recognized as abort", () => {
    const err = createAbortError("LSP manager shut down during server start.");
    assert.equal(err.name, "AbortError");
  });
});
