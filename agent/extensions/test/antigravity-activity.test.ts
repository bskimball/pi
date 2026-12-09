import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { safeVisibleWidth, stripTerminalSequences } from "@pi/ui-kit/internal/presentation/safe-text-layout.ts";
import { TurnActivity } from "../antigravity-native/activity.ts";
import { activityView } from "../antigravity-native/activity-view.ts";

const noisyError = "\x1b[31mPermission\x1b[0m\r\n\x00\u202edenied\u200f\t" + "x".repeat(500);
const expectedError = ("Permission denied " + "x".repeat(140)).slice(0, 140);

test("Pi activity stores a bounded, plain error only while failed", () => {
  const activity = new TurnActivity();
  activity.pi(1, "read", {}, "failed", 20, noisyError);
  assert.equal(activity.snapshot()[0]!.error, expectedError);
  activity.pi(1, "read", {}, "completed", 20, noisyError);
  assert.ok(!Object.hasOwn(activity.snapshot()[0]!, "error"));
  activity.pi(2, "read", {}, "failed", 20, "\n\u061c\x00");
  assert.ok(!Object.hasOwn(activity.snapshot()[1]!, "error"));
});

test("native activity extracts error strings, object messages, and text blocks", () => {
  const tools = new Set<string>();
  const activity = new TurnActivity();
  const outputs = [
    noisyError,
    { error: "wrong path", message: "fallback" },
    { error: false, message: "bad\nargument" },
    [null, { type: "image", text: "ignore" }, { type: "text", text: "\n" }, { type: "text", text: noisyError }],
    { error: { message: "do not stringify objects" } },
  ];
  for (const [i, rawOutput] of outputs.entries()) {
    const toolCallId = String(i);
    activity.native({ sessionUpdate: "tool_call", toolCallId, title: "Read file" }, tools);
    activity.native({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", rawOutput }, tools);
  }
  activity.native({ sessionUpdate: "tool_call_update", toolCallId: "0" }, tools);
  assert.deepEqual(activity.snapshot().map(row => row.error), [expectedError, "wrong path", "bad argument", expectedError, undefined]);
  activity.native({ sessionUpdate: "tool_call_update", toolCallId: "0", status: "completed", rawOutput: noisyError }, tools);
  assert.ok(!Object.hasOwn(activity.snapshot()[0]!, "error"));
});

test("receipt history restores explicit errors or failed receipt text only", () => {
  const receipt = { name: "read", args: {}, isError: true };
  const rows = TurnActivity.fromReceipts([
    { ...receipt, error: "explicit", text: "fallback" },
    { ...receipt, text: noisyError },
    { ...receipt, isError: false, error: "not for completed rows", text: noisyError },
  ]);
  assert.deepEqual(rows.map(row => row.error), ["explicit", expectedError, undefined]);
});

test("activity view shows a single bounded error line only when expanded", () => {
  const theme = { fg: (_color: string, text: string) => `\x1b[31m${text}\x1b[0m` } as unknown as Theme;
  const rows = [{ id: "pi-1", source: "pi", name: "read", title: "file", status: "failed", error: noisyError }] as const;
  const originalChrome = process.env.PI_UI_CHROME;
  try {
    for (const chrome of ["0", "1"]) {
      process.env.PI_UI_CHROME = chrome;
      const collapsed = activityView(rows, "", false, theme).render(300);
      assert.equal(collapsed.length, 1);
      assert.doesNotMatch(collapsed[0]!, /Permission/);
      const expanded = activityView(rows, "", true, theme);
      const wide = expanded.render(300);
      assert.equal(wide.length, 2);
      assert.ok(stripTerminalSequences(wide[1]!).endsWith(expectedError));
      const narrow = expanded.render(28);
      assert.equal(narrow.length, 2);
      assert.match(stripTerminalSequences(narrow[1]!), /Permission denied/);
      assert.ok(narrow.every(line => safeVisibleWidth(line) <= 28));
      if (chrome === "1") assert.ok(narrow[1]!.endsWith("\x1b[0m"));
    }
  } finally {
    if (originalChrome === undefined) delete process.env.PI_UI_CHROME;
    else process.env.PI_UI_CHROME = originalChrome;
  }
});
