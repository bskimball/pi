import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import readGuard, {
  isWildcardOnlyGrepPattern,
  MAX_LIVE_IMAGES,
  PRUNED_IMAGE_NOTE,
  pruneStaleImages,
} from "../read-guard.ts";

const BLOCKED = [
  ".*",
  ".+",
  "^.*$",
  "^.+$",
  "(?s).*",
  "[\\s\\S]*",
  "[\\S\\s]+",
];

const ALLOWED = [
  "foo.*bar",
  ".*foo",
  "foo.*",
  ".{1,}",
  "a+",
  "\\w+",
  ".",
  "",
  "  ",
  "  .*  ",
  "(?:.*)",
  "[.]*",
];

describe("isWildcardOnlyGrepPattern", () => {
  for (const pattern of BLOCKED) {
    it(`blocks ${JSON.stringify(pattern)}`, () => {
      assert.equal(isWildcardOnlyGrepPattern(pattern), true);
    });
  }

  for (const pattern of ALLOWED) {
    it(`allows ${JSON.stringify(pattern)}`, () => {
      assert.equal(isWildcardOnlyGrepPattern(pattern), false);
    });
  }
});

function collectToolCall(register: typeof readGuard) {
  const hooks: Array<(event: unknown, ctx: { cwd: string }) => unknown> = [];
  register({
    on(name: string, fn: (event: unknown, ctx: { cwd: string }) => unknown) {
      if (name === "tool_call") hooks.push(fn);
    },
  } as never);
  assert.ok(hooks.length >= 1);
  return (event: unknown) => {
    const prior = process.env.PI_BEHAVIOR_MODE;
    delete process.env.PI_BEHAVIOR_MODE;
    try {
      return hooks[0](event, { cwd: process.cwd() });
    } finally {
      if (prior === undefined) delete process.env.PI_BEHAVIOR_MODE;
      else process.env.PI_BEHAVIOR_MODE = prior;
    }
  };
}

describe("tool_call grep wildcard guard", () => {
  const call = collectToolCall(readGuard);

  it("blocks non-literal wildcard-only grep", () => {
    const result = call({
      type: "tool_call",
      toolName: "grep",
      input: { pattern: ".*" },
    });
    assert.equal((result as { block?: boolean })?.block, true);
    assert.match(
      String((result as { reason?: string })?.reason),
      /read with offset\/limit/i,
    );
    assert.match(String((result as { reason?: string })?.reason), /discriminat/i);
  });

  it("allows literal search for .*", () => {
    const result = call({
      type: "tool_call",
      toolName: "grep",
      input: { pattern: ".*", literal: true },
    });
    assert.equal(result, undefined);
  });

  it("allows discriminating regex", () => {
    assert.equal(
      call({
        type: "tool_call",
        toolName: "grep",
        input: { pattern: "foo.*bar" },
      }),
      undefined,
    );
    assert.equal(
      call({
        type: "tool_call",
        toolName: "grep",
        input: { pattern: ".*foo" },
      }),
      undefined,
    );
    assert.equal(
      call({
        type: "tool_call",
        toolName: "grep",
        input: { pattern: "  .*  " },
      }),
      undefined,
    );
  });

  it("ignores unrelated tools", () => {
    assert.equal(
      call({
        type: "tool_call",
        toolName: "find",
        input: { pattern: ".*" },
      }),
      undefined,
    );
  });

  it("does not block read without a prior image record", () => {
    assert.equal(
      call({
        type: "tool_call",
        toolName: "read",
        input: { path: "no-such-file-for-read-guard.png" },
      }),
      undefined,
    );
  });
});

describe("text re-read guard", () => {
  it("blocks the third unchanged read of the same region and allows a different region or an edit", async () => {
    const prior = process.env.PI_BEHAVIOR_MODE;
    delete process.env.PI_BEHAVIOR_MODE;
    const dir = mkdtempSync(path.join(tmpdir(), "read-guard-"));
    const file = path.join(dir, "notes.txt");
    writeFileSync(file, "unchanged\n");
    const calls: Array<(event: unknown, ctx: { cwd: string }) => unknown> = [];
    const results: Array<(event: unknown, ctx: { cwd: string }) => unknown> = [];
    const compacts: Array<() => void> = [];
    const trees: Array<() => void> = [];
    readGuard({
      on(name: string, fn: (...args: unknown[]) => unknown) {
        if (name === "tool_call") calls.push(fn as (event: unknown, ctx: { cwd: string }) => unknown);
        if (name === "tool_result") results.push(fn as (event: unknown, ctx: { cwd: string }) => unknown);
        if (name === "session_compact") compacts.push(fn as () => void);
        if (name === "session_tree") trees.push(fn as () => void);
      },
    } as never);
    const ctx = { cwd: dir };
    const readCall = (offset?: number) => calls[0]({
      type: "tool_call",
      toolName: "read",
      input: offset === undefined ? { path: file } : { path: file, offset },
    }, ctx);
    const readResult = () => results[0]({
      type: "tool_result",
      toolName: "read",
      isError: false,
      input: { path: file },
      content: [{ type: "text", text: "unchanged" }],
    }, ctx);
    try {
      assert.equal(readCall(), undefined, "first read");
      await readResult();
      assert.equal(readCall(), undefined, "confirmation re-read stays allowed");
      await readResult();
      const blocked = readCall() as { block?: boolean; reason?: string } | undefined;
      assert.equal(blocked?.block, true);
      assert.match(String(blocked?.reason), /already in context/);
      assert.equal(readCall(40), undefined, "a different region is a different read");
      calls[0]({ type: "tool_call", toolName: "edit", input: { path: file, edits: [] } }, ctx);
      assert.equal(readCall(), undefined, "an edit clears the region");
      await readResult();
      await readResult();
      assert.equal((readCall() as { block?: boolean } | undefined)?.block, true, "blocks again after two post-edit reads");
      compacts[0]();
      assert.equal(readCall(), undefined, "compaction drops the copy, so the next read is allowed");
      await readResult();
      await readResult();
      assert.equal((readCall() as { block?: boolean } | undefined)?.block, true);
      for (const onTree of trees) onTree();
      assert.equal(readCall(), undefined, "tree navigation can remove the copy, so the next read is allowed");
    } finally {
      if (prior === undefined) delete process.env.PI_BEHAVIOR_MODE;
      else process.env.PI_BEHAVIOR_MODE = prior;
    }
  });
});

describe("pruneStaleImages", () => {
  const img = (id: string) => ({ type: "image", data: id, mimeType: "image/png" });
  const txt = (text: string) => ({ type: "text", text });

  it("leaves messages untouched when image count is within the live limit", () => {
    const messages = [
      { role: "toolResult", content: [txt("a"), img("img-1"), img("img-2")] },
      { role: "toolResult", content: [img("img-3"), img("img-4")] },
    ];
    const result = pruneStaleImages(messages, MAX_LIVE_IMAGES);
    assert.equal(result.pruned, 0);
    assert.strictEqual(result.messages, messages);
  });

  it("prunes only the oldest images beyond maxLiveImages while keeping newest intact", () => {
    const messages = [
      { role: "toolResult", content: [txt("first"), img("img-1"), img("img-2")] },
      { role: "assistant", content: [txt("looks good")] },
      { role: "toolResult", content: [img("img-3"), img("img-4")] },
      { role: "toolResult", content: [img("img-5"), img("img-6")] },
    ];
    const result = pruneStaleImages(messages, 4);
    assert.equal(result.pruned, 2);
    assert.deepEqual(result.messages[0]?.content, [
      txt("first"),
      txt(PRUNED_IMAGE_NOTE),
      txt(PRUNED_IMAGE_NOTE),
    ]);
    assert.strictEqual(result.messages[1], messages[1]);
    assert.strictEqual(result.messages[2], messages[2]);
    assert.strictEqual(result.messages[3], messages[3]);
  });

  it("never truncates images in the final message even when it exceeds maxLiveImages", () => {
    const messages = [
      { role: "toolResult", content: [img("old-1")] },
      { role: "toolResult", content: [img("new-1"), img("new-2"), img("new-3"), img("new-4"), img("new-5")] },
    ];
    const result = pruneStaleImages(messages, 4);
    assert.equal(result.pruned, 1);
    assert.deepEqual(result.messages[0]?.content, [txt(PRUNED_IMAGE_NOTE)]);
    assert.strictEqual(result.messages[1], messages[1]);
  });

  it("clears the duplicate-image read guard when context pruning drops an earlier image", async () => {
    const prior = process.env.PI_BEHAVIOR_MODE;
    delete process.env.PI_BEHAVIOR_MODE;
    const dir = mkdtempSync(path.join(tmpdir(), "read-guard-img-"));
    const file = path.join(dir, "shot.png");
    writeFileSync(file, "png-bytes");
    let onToolCall: ((event: unknown, ctx: { cwd: string }) => unknown) | undefined;
    let onToolResult: ((event: unknown, ctx: { cwd: string }) => unknown) | undefined;
    let onContext: ((event: unknown) => unknown) | undefined;
    readGuard({
      on(name: string, fn: (...args: unknown[]) => unknown) {
        if (name === "tool_call") onToolCall = fn as typeof onToolCall;
        if (name === "tool_result") onToolResult = fn as typeof onToolResult;
        if (name === "context") onContext = fn as typeof onContext;
      },
    } as never);
    assert.ok(onToolCall && onToolResult && onContext);
    const ctx = { cwd: dir };
    try {
      await onToolResult({
        type: "tool_result",
        toolName: "read",
        isError: false,
        input: { path: file },
        content: [img("shot-data")],
      }, ctx);
      const blocked = onToolCall({ type: "tool_call", toolName: "read", input: { path: file } }, ctx) as { block?: boolean } | undefined;
      assert.equal(blocked?.block, true, "re-read is blocked while image is still live");

      const ctxOut = onContext({
        type: "context",
        messages: [
          { role: "toolResult", content: [img("shot-data")] },
          { role: "toolResult", content: [img("a"), img("b"), img("c"), img("d")] },
        ],
      }) as { messages?: Array<{ content?: unknown[] }> } | undefined;
      assert.ok(ctxOut?.messages);
      assert.deepEqual(ctxOut?.messages?.[0]?.content, [txt(PRUNED_IMAGE_NOTE)]);

      const afterPrune = onToolCall({ type: "tool_call", toolName: "read", input: { path: file } }, ctx);
      assert.equal(afterPrune, undefined, "re-read is allowed once pruning removed the earlier image");
    } finally {
      if (prior === undefined) delete process.env.PI_BEHAVIOR_MODE;
      else process.env.PI_BEHAVIOR_MODE = prior;
    }
  });
});
