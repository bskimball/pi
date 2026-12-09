import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import registerLsp from "../index.ts";
import { LspManager } from "../manager.ts";
import { collectEditPaths, shouldDiagnosePostEdit } from "../post-edit.ts";

describe("post-edit diagnostics", () => {
  it("collects scalar, array, and unified-edit paths without duplicates", () => {
    const cwd = process.cwd();
    const paths = collectEditPaths({
      path: "src/a.rs",
      paths: ["src/b.zig", "src/a.rs"],
      text: "[package.json]\n@REPLACE\n[ src/not-a-header ]\n",
    }, cwd);
    assert.deepEqual(paths, [
      resolve(cwd, "src/a.rs"),
      resolve(cwd, "src/b.zig"),
      resolve(cwd, "package.json"),
      resolve(cwd, "src/not-a-header"),
    ]);
  });

  it("skips failed results and non-edit tools", () => {
    const expected = process.env.PI_SUBAGENT === "1" ? false : true;
    assert.equal(shouldDiagnosePostEdit({ toolName: "edit" }), expected);
    assert.equal(shouldDiagnosePostEdit({ toolName: "WRITE" }), expected);
    assert.equal(shouldDiagnosePostEdit({ toolName: "bash" }), false);
    assert.equal(shouldDiagnosePostEdit({ toolName: "edit", isError: true }), false);
  });

  it("does not run diagnostics or re-probe PATH on subsequent edits without a server", async (t) => {
    const cwd = fs.mkdtempSync(join(tmpdir(), "pi-lsp-edit-"));
    const previousPath = process.env.PATH;
    const previousSubagent = process.env.PI_SUBAGENT;
    process.env.PATH = cwd;
    delete process.env.PI_SUBAGENT;
    t.after(() => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousSubagent !== undefined) process.env.PI_SUBAGENT = previousSubagent;
      fs.rmSync(cwd, { recursive: true, force: true });
    });

    const command = "pi-lsp-test-server";
    const bin = join(cwd, command);
    fs.mkdirSync(join(cwd, ".pi"));
    fs.writeFileSync(join(cwd, ".pi", "lsp.json"), JSON.stringify({
      servers: { typescript: { command } },
    }));
    fs.writeFileSync(join(cwd, "main.ts"), "export {};\n");

    let probes = 0;
    const existsSync = fs.existsSync;
    const exists = t.mock.method(fs, "existsSync", (path: Parameters<typeof existsSync>[0]) => {
      if (path === bin) probes++;
      return existsSync(path);
    });
    syncBuiltinESMExports();
    t.after(() => {
      exists.mock.restore();
      syncBuiltinESMExports();
    });
    const execute = t.mock.method(LspManager.prototype, "execute", async () => ({ content: [], details: {} }));
    type Handler = (event: object, ctx: { cwd: string }) => Promise<unknown>;
    const handlers = new Map<string, Handler>();
    registerLsp({
      on(name: string, handler: Handler) {
        handlers.set(name, handler);
      },
      registerTool() {},
    } as unknown as ExtensionAPI);
    const edit = handlers.get("tool_result")!;
    const sessionStart = handlers.get("session_start")!;
    const event = { toolName: "edit", input: { path: "main.ts" } };
    await sessionStart({}, { cwd });

    assert.equal(await edit(event, { cwd }), undefined);
    fs.writeFileSync(bin, "");
    assert.equal(await edit(event, { cwd }), undefined);
    assert.equal(probes, 1);
    assert.equal(execute.mock.callCount(), 0);

    await sessionStart({}, { cwd });
    await edit(event, { cwd });
    assert.equal(probes, 2);
    assert.equal(execute.mock.callCount(), 1);
  });
});
