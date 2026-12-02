// Inject optional private user context from the global Pi agent directory.
// The profile file is intentionally local-only and ignored by the shared config.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

export const USER_PROFILE_FILE = "USER_PROFILE.local.md";
export const MAX_USER_PROFILE_CHARS = 8_000;

export function loadUserProfile(agentDir: string): string | undefined {
  try {
    const profile = readFileSync(join(agentDir, USER_PROFILE_FILE), "utf8").trim();
    return profile ? profile.slice(0, MAX_USER_PROFILE_CHARS) : undefined;
  } catch {
    return undefined;
  }
}

export function applyUserProfileToSystemPrompt(
  appendSystemPrompt: string | undefined,
  profile: string | undefined,
  isSubagent = process.env.PI_SUBAGENT === "1",
): string | undefined {
  if (isSubagent || !profile) return undefined;
  return [appendSystemPrompt, `# Private user context\n\n${profile}`].filter(part => part?.trim()).join("\n\n");
}

export default function (pi: ExtensionAPI): void {
  pi.on("before_agent_start", async (event, ctx) => {
    const isAgy = ctx?.model?.provider === "agy-acp";
    if (process.env.PI_BEHAVIOR_MODE === "pi") {
      if (isAgy) pi.events.emit("pi:antigravity:context", { key: "profile", text: "" });
      return undefined;
    }
    const profile = loadUserProfile(getAgentDir());
    const section = process.env.PI_SUBAGENT !== "1" && profile ? `# Private user context\n\n${profile}` : "";
    if (isAgy) pi.events.emit("pi:antigravity:context", { key: "profile", text: section });
    const append = applyUserProfileToSystemPrompt(event.systemPromptOptions.appendSystemPrompt, profile);
    if (append) event.systemPromptOptions.appendSystemPrompt = append;
  });
}
