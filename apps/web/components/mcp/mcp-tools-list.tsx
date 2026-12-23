"use client";

import type { McpServerTool } from "@ocw/contracts";
import { Eye, PencilLine } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { useOrgToolApprovalModes } from "@/lib/approval-policy-queries";
import { ToolDisclosure, useToolSearch } from "./tool-disclosure";

/**
 * Whether a tool can change data, from the API's view of it: only a tool the server explicitly marks read-only
 * (and not destructive) is "Read-only"; anything else may change data (the taint rule treats it the same way).
 */
export function changesData(tool: McpServerTool) {
  return !tool.readOnly || tool.destructive;
}

export function SideEffectBadge({ sideEffecting }: { sideEffecting: boolean }) {
  return sideEffecting ? (
    <Badge variant="warning" data-testid="tool-effect" data-effect="writes">
      <PencilLine aria-hidden /> Changes data
    </Badge>
  ) : (
    <Badge variant="outline" data-testid="tool-effect" data-effect="read-only">
      <Eye aria-hidden /> Read-only
    </Badge>
  );
}

/**
 * Tools discovered on one MCP server. Names and descriptions come from the server: plain text only. A tool the
 * organization's approval policy asks about (07.5, UI-SPEC Surface 4) carries a status chip after its effect: "Needs
 * approval" (Always ask) or "Asks after outside content"; only for people who manage those rules.
 */
export function McpToolsList({ tools }: { tools: McpServerTool[] }) {
  const approvalMode = useOrgToolApprovalModes();
  const writes = tools.filter(changesData).length;
  return (
    <ToolDisclosure label={writes ? `Review tools · ${writes} can change data` : "Review read-only tools"}>
      <McpToolRows source="server" tools={tools} approvalMode={approvalMode} />
    </ToolDisclosure>
  );
}

export function McpToolRows({
  source,
  tools,
  approvalMode,
}: {
  source: string;
  tools: McpServerTool[];
  approvalMode: ReturnType<typeof useOrgToolApprovalModes>;
}) {
  const { results, search } = useToolSearch(tools, source, (t) => [t.name, t.title, t.description].join(" "));
  return (
    <div className="min-w-0 rounded-lg border bg-background" data-testid="mcp-tools">
      {search}
      <ul className="divide-y">
        {results.map((t) => (
          <li
            key={t.openclawName}
            className="flex flex-wrap items-start gap-x-3 gap-y-1.5 px-3 py-2.5"
            data-testid="mcp-tool"
            data-tool={t.name}
          >
            <div className="min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium font-mono text-[13px]">{t.name}</span>
                {t.title && t.title !== t.name ? (
                  <span className="truncate text-muted-foreground text-xs">{t.title}</span>
                ) : null}
              </div>
              {t.description ? (
                <p className="line-clamp-2 text-muted-foreground text-xs leading-snug">{t.description}</p>
              ) : null}
            </div>
            {approvalMode(t.openclawName) === "never" ? (
              <SideEffectBadge sideEffecting={changesData(t)} />
            ) : (
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                <SideEffectBadge sideEffecting={changesData(t)} />
                <Badge variant="warning" data-testid="tool-needs-approval">
                  {approvalMode(t.openclawName) === "always"
                    ? "Needs approval"
                    : "Asks after outside content"}
                </Badge>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** No tools yet, with why (a per-member connector learns its tools from the first member's connection, R6). */
export function McpToolsEmpty({ children }: { children: ReactNode }) {
  return (
    <p
      className="rounded-lg border border-dashed px-3 py-6 text-center text-muted-foreground text-xs"
      data-testid="mcp-tools-empty"
    >
      {children}
    </p>
  );
}
