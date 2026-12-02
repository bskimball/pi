// Environment isolation for child Pi processes (sync `task` and RPC workers).
//
// Child Pi processes are noninteractive on every OS: their callsites pipe or
// ignore all stdio, keep them supervised (not detached), and disable Apex plus
// the terminal watchdog. On Windows, `windowsHide` additionally prevents a
// child console association with the interactive ConPTY.
//
// Supervised children stay attached to the parent so close/kill still work.

const BROWSER_TOOLS = [
  "browser_tabs", "browser_read_page", "browser_screenshot", "browser_click",
  "browser_type", "browser_press_key", "browser_scroll", "browser_evaluate",
  "browser_navigate", "terminal_read",
];

/** Child tool policy shared by sync tasks and RPC workers. */
export function childToolArgs(
  def: { name?: string; apexBrowser?: boolean; tools?: string },
  excludedTools: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args: string[] = [];
  const tools = def.tools?.split(",").map((tool) => tool.trim()).filter(Boolean) ?? [];
  // An agy-acp worker hands its whole work order to Antigravity through this
  // model-only transport, which is inert for every other model. Plain allowlists
  // must name it; `+`/`-` modifier lists and `*` already keep it registered.
  const plainAllowlist = !tools.some((tool) => tool.startsWith("+") || tool.startsWith("-") || tool === "*");
  const injectedTools: string[] = plainAllowlist ? ["antigravity_acp_turn"] : [];
  // Pi's --tools keeps every MCP tool unless the list names MCP explicitly.
  // Fixed-role workers should not inherit unrelated service schemas. Discovery
  // roles retain MCP access; explicit MCP lists are already enforced by Pi.
  if (tools.length && !tools.some(tool => tool.startsWith("mcp__") || tool.startsWith("+") ||
      tool === "tool_search" || tool === "codemode" || tool.includes("*"))) {
    excludedTools += ",mcp__*";
  }
  // Apex publishes APEX_BROWSER_*; PRIME_WORK_BROWSER_* is the pre-rename host.
  const browserUrl = env.APEX_BROWSER_URL?.trim() || env.PRIME_WORK_BROWSER_URL?.trim();
  const browserToken = env.APEX_BROWSER_TOKEN?.trim() || env.PRIME_WORK_BROWSER_TOKEN?.trim();
  const browserExtension = env.APEX_BROWSER_EXTENSION_PATH?.trim() || env.PRIME_WORK_BROWSER_EXTENSION_PATH?.trim();
  if (def.apexBrowser && browserUrl && browserToken && browserExtension) {
    args.push("--extension", browserExtension);
    injectedTools.push(...BROWSER_TOOLS);
    if (env.APEX_BROWSER_AGENT_EXTENSION_PATH?.trim()) {
      args.push("--extension", env.APEX_BROWSER_AGENT_EXTENSION_PATH);
      injectedTools.push("browser_run");
    }
    excludedTools += ",browser_task";
  }
  args.push("--exclude-tools", excludedTools);
  if (def.tools) {
    if (tools.length) args.push("--tools", [...new Set([...tools, ...injectedTools])].join(","));
  }
  return args;
}

/** Environment for a child Pi. Always disables Apex UI in the child. */
export function isolatedChildEnv(
  overrides?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...overrides,
    PI_UI_CHROME: "0",
    PI_APEX_UI: "0",
    PI_TERMINAL_WATCHDOG: "0",
  };
}
