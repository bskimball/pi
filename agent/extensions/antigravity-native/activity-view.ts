import type { Theme } from "@earendil-works/pi-coding-agent";
import { DURATION_COLUMN, TREE, WidthText, cleanInline, fitLine, formatDuration } from "@pi/ui-kit/internal/presentation/ui-common.ts";
import { resultHeader } from "@pi/ui-kit/internal/presentation/tool-receipt.ts";
import { padStartToWidth, safeTruncateToWidth, wrapPlainText } from "@pi/ui-kit/internal/presentation/safe-text-layout.ts";
import { uiChromeEnabled } from "@pi/ui-kit/internal/presentation/presentation.ts";
import { inlineError, type AcpActivity } from "./activity.ts";

const labels = { running: "running", completed: "done", failed: "failed", interrupted: "interrupted" } as const;

function rightColumn(row: AcpActivity, theme: Theme): string {
  if (row.status === "failed" || row.status === "interrupted") return theme.fg("error", labels[row.status]);
  if (row.status === "running") {
    return theme.fg("dim", row.startedAt !== undefined
      ? padStartToWidth(formatDuration(Math.max(0, Date.now() - row.startedAt)), DURATION_COLUMN)
      : labels.running);
  }
  if (row.startedAt !== undefined && row.endedAt !== undefined) {
    return theme.fg("dim", padStartToWidth(formatDuration(Math.max(0, row.endedAt - row.startedAt)), DURATION_COLUMN));
  }
  return theme.fg("dim", labels.completed);
}

export function activityView(rows: readonly AcpActivity[], text: string, expanded: boolean, theme: Theme) {
  const visible = rows.slice(expanded ? -64 : -8);
  const preview = text ? text.slice(-4_000).split(/\r?\n/).slice(expanded ? -32 : -8) : [];
  return new WidthText(width => {
    const chrome = uiChromeEnabled();
    const rail = (line: string, tone: "dim" | "toolOutput" | "error" = "toolOutput") =>
      safeTruncateToWidth(`  ${theme.fg("dim", TREE.rail)} ${theme.fg(tone, line)}`, width);
    const lines: string[] = [];
    if (visible.length < rows.length) {
      const hidden = `${rows.length - visible.length} earlier actions`;
      lines.push(chrome ? rail(hidden, "dim") : safeTruncateToWidth(hidden, width));
    }
    for (let i = 0; i < visible.length; i++) {
      const row = visible[i]!;
      const status = labels[row.status];
      const name = cleanInline(row.name, 80);
      const title = cleanInline(row.title, 200);
      const arg = title !== name ? title : "";
      if (chrome && lines.length > 0) lines.push("");
      if (!chrome) {
        lines.push(fitLine(`- ${name}${arg ? `  ${arg}` : ""}`, status, width));
      } else {
        lines.push(resultHeader(theme, width, row.status === "interrupted" ? "failed" : row.status, name, () => arg, "", rightColumn(row, theme)));
      }
      const error = expanded && row.status === "failed" ? inlineError(row.error) : "";
      if (error) lines.push(chrome ? rail(error, "error") : safeTruncateToWidth(`  ${error}`, width));
    }
    const maxLines = expanded ? 32 : 8;
    const innerWidth = chrome ? Math.max(8, width - 4) : width;
    const wrapped = preview.flatMap(line => wrapPlainText(line, innerWidth)).slice(-maxLines);
    if (wrapped.length) {
      if (lines.length > 0) lines.push("");
      lines.push(...wrapped.map(line => chrome ? rail(line) : line));
    }
    return lines;
  });
}
