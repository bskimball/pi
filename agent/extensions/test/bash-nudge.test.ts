import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bashNudge, { classifySimpleCommand } from "../bash-nudge.ts";

const content = [{ type: "text", text: "original" }, { type: "image", data: "abc", mimeType: "image/png" }];

type ResultHandler = (event: {
  toolName: string;
  input: { command?: unknown };
  content: typeof content;
}) => { content: typeof content } | undefined;

function setup(t: TestContext) {
  const mode = process.env.PI_BEHAVIOR_MODE;
  delete process.env.PI_BEHAVIOR_MODE;
  t.after(() => {
    if (mode === undefined) delete process.env.PI_BEHAVIOR_MODE;
    else process.env.PI_BEHAVIOR_MODE = mode;
  });

  const handlers: { tool_result?: ResultHandler; agent_start?: () => void; session_start?: () => void } = {};
  bashNudge({ on: (name: keyof typeof handlers, handler: never) => { handlers[name] = handler; } } as unknown as ExtensionAPI);
  return {
    result: (command: unknown, toolName = "bash") => handlers.tool_result!({ toolName, input: { command }, content }),
    start: () => handlers.agent_start!(),
    sessionStart: () => handlers.session_start!(),
  };
}

test("classifies simple reads, searches, finds, and listings", () => {
  const cases = [
    ["cat file", "cat", "read"],
    ["head -n 10 file", "head", "read"],
    ["tail -n 10 file", "tail", "read"],
    ["nl file", "nl", "read"],
    ["Get-Content -Path file", "Get-Content", "read"],
    ["gc file", "gc", "read"],
    ["type file", "type", "read"],
    ["sed -n '2,8p' 'my file'", "sed", "read"],
    ["grep pattern file", "grep", "search"],
    ["rg pattern src", "rg", "search"],
    ["Select-String -Path file -Pattern pattern", "Select-String", "search"],
    ["find . -name '*.ts'", "find", "find"],
    ["fd '\\.ts$'", "fd", "find"],
    ["ls -la", "ls", "list"],
    ["Get-ChildItem -Path src", "Get-ChildItem", "list"],
  ];
  for (const [input, command, category] of cases) {
    assert.deepEqual(classifySimpleCommand(input), { command, category }, input);
  }
});

test("ignores compound or non-equivalent shell commands", () => {
  for (const command of [
    "cat file | head", "cat file && ls", "cat file || ls", "cat file; ls", "cat file &",
    "cat file > out", "grep word < file", "cat file\nls", "cat file\r\nls", "cat $(echo file)", "cat `echo file`",
    "git grep pattern", "npm test", "find . -delete", "fd file -x cat", "sed -n 's/a/b/p' file",
    "sed -n '1,2p' file -i", "sed -n '1p' -i file", "cat.exe file", "",
  ]) {
    assert.equal(classifySimpleCommand(command), undefined, command);
  }
});

test("appends without rewriting and deduplicates by category until either reset", (t) => {
  const h = setup(t);
  const response = h.result("Get-Content file", "powershell");
  assert.deepEqual(response?.content, [
    ...content,
    { type: "text", text: "[nudge] Simple Get-Content in powershell — prefer the typed read tool for faster, structured, parallelizable results." },
  ]);
  assert.equal(response?.content[0], content[0]);
  assert.equal(response?.content[1], content[1]);
  assert.equal(content.length, 2);
  assert.equal(h.result("head another-file"), undefined);
  assert.match(h.result("grep pattern file")?.content.at(-1)?.text ?? "", /typed ffgrep \/ grep tool/);
  assert.equal(h.result("rg pattern file"), undefined);
  assert.match(h.result("find .")?.content.at(-1)?.text ?? "", /typed fffind \/ find tool/);
  assert.match(h.result("ls")?.content.at(-1)?.text ?? "", /typed ls \/ fffind tool/);
  h.start();
  assert.ok(h.result("cat file"));
  h.sessionStart();
  assert.ok(h.result("head file"));
});

test("does not nudge in Pi mode or on non-shell/malformed input", (t) => {
  const h = setup(t);
  assert.equal(h.result("cat file", "read"), undefined);
  assert.equal(h.result(undefined), undefined);
  assert.equal(h.result(42), undefined);
  process.env.PI_BEHAVIOR_MODE = "pi";
  assert.equal(h.result("cat file"), undefined);
  assert.equal(h.result("gc file", "powershell"), undefined);
  delete process.env.PI_BEHAVIOR_MODE;
  assert.ok(h.result("cat file"));
});
