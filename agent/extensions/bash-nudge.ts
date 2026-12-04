// Advise on simple shell calls with typed equivalents, without changing execution.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Category = "read" | "search" | "find" | "list";

const SUGGESTIONS: Record<Category, string> = {
  read: "read",
  search: "ffgrep / grep",
  find: "fffind / find",
  list: "ls / fffind",
};

const COMPLEX_COMMAND = /[|<>;&\r\n`]|\$\(/;
const RUNNER = /^(?:git|npm|pnpm|node|python|pytest|cargo|go|docker|curl|ssh)(?:\s|$)/i;

export function classifySimpleCommand(command: string): { command: string; category: Category } | undefined {
  if (COMPLEX_COMMAND.test(command)) return;
  const trimmed = command.trim();
  if (RUNNER.test(trimmed)) return;
  const name = /^([\w-]+)(?=\s|$)/.exec(trimmed)?.[1];
  if (!name) return;

  switch (name.toLowerCase()) {
    case "cat": case "head": case "tail": case "nl": case "get-content": case "gc": case "type":
      return { command: name, category: "read" };
    case "grep": case "egrep": case "fgrep": case "rg": case "select-string": case "sls":
      return { command: name, category: "search" };
    case "find": case "fd":
      // Actions are not file discovery, even in a single shell command.
      if (/(?:^|\s)(?:-delete|-ok(?:dir)?|-exec(?:dir)?|-f(?:ls|print|print0|printf)|--exec(?:-batch)?|-x|-X)(?=\s|=|$)/.test(trimmed)) return;
      return { command: name, category: "find" };
    case "ls": case "dir": case "tree": case "get-childitem": case "gci":
      return { command: name, category: "list" };
    case "sed":
      if (/^sed\s+-n\s+(['"]?)\d+(?:,\d+)?p\1\s+(?:--\s+)?(?:'[^']+'|"[^"]+"|[^\s'"-][^\s'"]*)$/i.test(trimmed)) {
        return { command: name, category: "read" };
      }
  }
}

export default function (pi: ExtensionAPI): void {
  const seen = new Set<Category>();
  pi.on("agent_start", () => { seen.clear(); });
  pi.on("session_start", () => { seen.clear(); });

  pi.on("tool_result", (event) => {
    if (process.env.PI_BEHAVIOR_MODE === "pi") return;
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    if (typeof event.input.command !== "string") return;

    const match = classifySimpleCommand(event.input.command);
    if (!match || seen.has(match.category)) return;
    seen.add(match.category);
    const text = `[nudge] Simple ${match.command} in ${event.toolName} — prefer the typed ${SUGGESTIONS[match.category]} tool for faster, structured, parallelizable results.`;
    return { content: [...event.content, { type: "text" as const, text }] };
  });
}
