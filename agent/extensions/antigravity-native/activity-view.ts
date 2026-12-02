import type { Theme } from "@earendil-works/pi-coding-agent";
import { WidthText, cleanInline, fitLine } from "@pi/ui-kit/internal/presentation/ui-common.ts";
import { skinGlyphs } from "@pi/ui-kit/internal/presentation/skin.ts";
import { wrapPlainText } from "@pi/ui-kit/internal/presentation/safe-text-layout.ts";
import { uiChromeEnabled } from "@pi/ui-kit/internal/presentation/presentation.ts";
import type { AcpActivity } from "./activity.ts";

const labels = { running: "running", completed: "done", failed: "failed", interrupted: "interrupted" } as const;

export function activityView(rows: readonly AcpActivity[], text: string, expanded: boolean, theme: Theme) {
  const visible = rows.slice(expanded ? -64 : -8);
  const chrome = uiChromeEnabled();
  const glyph = chrome ? skinGlyphs().header : "-";
  const preview = text ? text.slice(-4_000).split(/\r?\n/).slice(expanded ? -32 : -8) : [];
  return new WidthText(width => {
    const lines = visible.map(row => {
      const status = labels[row.status];
      const name = cleanInline(row.name, 80);
      const title = cleanInline(row.title, 200);
      const left = `${glyph} ${name}${title && title !== name ? `  ${title}` : ""}`;
      if (!chrome) return fitLine(left, status, width);
      const color = row.status === "failed" || row.status === "interrupted" ? "error" : row.status === "running" ? "accent" : "success";
      return fitLine(theme.fg("toolTitle", left), theme.fg(color, status), width);
    });
    if (visible.length < rows.length) lines.unshift(`${rows.length - visible.length} earlier actions`);
    const maxLines = expanded ? 32 : 8;
    lines.push(...preview.flatMap(line => wrapPlainText(line, width)).slice(-maxLines));
    return lines;
  });
}
