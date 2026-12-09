import assert from "node:assert/strict";
import { it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerWebSearch from "../web-search.ts";

type FetchTool = {
  name: string;
  parameters: { properties: Record<string, unknown> };
  execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{
    isError: boolean;
    content: Array<{ text: string }>;
  }>;
};

it("fetch_content advertises only URL inputs and rejects raw extraction modes", async () => {
  let tool: FetchTool | undefined;
  registerWebSearch({
    registerTool(definition: FetchTool) {
      if (definition.name === "fetch_content") tool = definition;
    },
  } as unknown as ExtensionAPI);

  assert.ok(tool, "fetch_content should be registered");
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["url", "urls"]);

  for (const [key, value] of Object.entries({
    forceClone: true,
    prompt: "summarize",
    timestamp: "00:00",
    frames: true,
    model: "example-model",
  })) {
    // A loopback URL keeps the test offline even if the extraction guard regresses.
    const result = await tool.execute("call-1", { url: "http://127.0.0.1", [key]: value });
    assert.equal(result.isError, true, key);
    assert.match(result.content[0].text, /extraction modes are unsupported/, key);
  }
});
