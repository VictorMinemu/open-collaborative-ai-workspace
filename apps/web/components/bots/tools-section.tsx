"use client";

import {
  type BotCapabilityView,
  type CatalogTool,
  MINI_APP_TOOL_NAMES,
  type ToolGrant,
  TURN_CATALOG_TOOLS_MAX,
} from "@ocw/contracts";
import { ArrowUpRight, ChevronRight, Lock, Plug, Puzzle, Settings2, Wrench } from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import { toast } from "sonner";
import { ConnectorSetupSheet } from "@/components/connectors/connector-setup-sheet";
import { SideEffectBadge } from "@/components/mcp/mcp-tools-list";
import { ToolDisclosure, useToolSearch } from "@/components/mcp/tool-disclosure";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { errorMessage } from "@/lib/api";
import { useUpdateBotCapabilities } from "@/lib/capability-queries";
import { useCan } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { reasonText } from "./capability-reason";

const grantOf = (t: Pick<CatalogTool, "sourceKind" | "sourceId" | "tool">): ToolGrant => ({
  sourceKind: t.sourceKind,
  sourceId: t.sourceId,
  tool: t.tool,
});
const keyOf = (t: ToolGrant) => `${t.sourceKind}:${t.sourceId}:${t.tool}`;

/** MCP tools are `<safeServerName>__<tool>`; people know them by the server's own name. */
export function shortToolName(t: Pick<CatalogTool, "sourceKind" | "tool">): string {
  if (t.sourceKind !== "mcp") return t.tool;
  const i = t.tool.indexOf("__");
  return i === -1 ? t.tool : t.tool.slice(i + 2);
}

export type BulkMode = "read" | "all" | "none";

/**
 * The bot's full grant set after one per-source bulk action: `read` turns on the source's read-only tools and off the
 * ones that change data, `all` turns every available tool on, `none` turns them all off. A blocked tool (a reason and
 * not granted) is never turned on; other sources keep their grants.
 */
export function bulkGrants(all: CatalogTool[], sourceTools: CatalogTool[], mode: BulkMode): ToolGrant[] {
  const inSource = new Set(sourceTools.map(keyOf));
  const others = all.filter((t) => t.granted && !inSource.has(keyOf(t))).map(grantOf);
  const on = sourceTools.filter((t) => {
    if (mode === "none") return false;
    if (t.reason !== null && !t.granted) return false;
    return mode === "all" || !t.sideEffecting;
  });
  return [...others, ...on.map(grantOf)];
}

/** A quiet text button for the per-source bulk actions: a 44 px target below `lg` (07.26 UI-SPEC § 8 Phone). */
function BulkButton({
  onClick,
  testId,
  children,
}: {
  onClick: () => void;
  testId: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      className="inline-flex items-center rounded px-1.5 py-0.5 font-medium text-primary hover:bg-primary/8 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 max-lg:min-h-11 max-lg:px-2.5"
    >
      {children}
    </button>
  );
}

/** One source's tools in the bot's Tools (an MCP server or a marketplace plugin). */
export interface ToolSourceGroup {
  key: string;
  kind: CatalogTool["sourceKind"];
  sourceId: string;
  name: string;
  tools: CatalogTool[];
}

/** The bot's tools grouped by source, in the order the API lists them. */
export function toolGroupsOf(view: Pick<BotCapabilityView, "tools">): ToolSourceGroup[] {
  const groups: ToolSourceGroup[] = [];
  for (const t of view.tools) {
    const key = `${t.sourceKind}:${t.sourceId}`;
    let g = groups.find((x) => x.key === key);
    if (!g) {
      g = { key, kind: t.sourceKind, sourceId: t.sourceId, name: t.sourceName, tools: [] };
      groups.push(g);
    }
    g.tools.push(t);
  }
  return groups;
}

const describeTool = (t: CatalogTool) => [shortToolName(t), t.title, t.description].join(" ");

// Keep the full source for counts, identities and grants. A filtered list is presentation only.
export function matchingSources(groups: ToolSourceGroup[], value: string) {
  const query = value.trim().toLowerCase();
  return groups.flatMap((group) => {
    const matches =
      !query || group.name.toLowerCase().includes(query)
        ? group.tools
        : group.tools.filter((t) => describeTool(t).toLowerCase().includes(query));
    return matches.length ? [{ group, matches }] : [];
  });
}

/**
 * One collapsible block per source, with Details (MCP
 * sources, 07.26 CD-8) and Manage, the bulk row, the source's reason and one switch per tool. It saves the bot's full
 * grant set through the same capabilities PATCH; the G3 sheet renders it for its one server, with `toolExtras` for the
 * destructive and approval chips and its own failure toast.
 */
export function ToolSourceBlock({
  view,
  group: g,
  catalog,
  readOnly,
  onDetails,
  toolExtras,
  onSaveError,
}: {
  view: BotCapabilityView;
  group: ToolSourceGroup;
  catalog?: { matches: CatalogTool[]; filtering: boolean } | undefined;
  readOnly: boolean;
  /** Opens the G3 sheet for this MCP server; no Details button without it. */
  onDetails?: ((serverId: string) => void) | undefined;
  /** More badges after a tool's effect badge. */
  toolExtras?: ((tool: CatalogTool) => React.ReactNode) | undefined;
  /** A failed save; the default toast names the bot's tools. */
  onSaveError?: ((err: unknown) => void) | undefined;
}) {
  const update = useUpdateBotCapabilities(view.agentId);
  const canMcp = useCan("mcp.manage");
  const canPlugins = useCan("plugin.manage");

  function save(tools: ToolGrant[]) {
    update.mutate(
      { tools },
      {
        onError: (err) =>
          onSaveError
            ? onSaveError(err)
            : toast.error("Could not change the bot's tools", { description: errorMessage(err) }),
      },
    );
  }

  function toggle(tool: CatalogTool, on: boolean) {
    const others = view.tools.filter((t) => t.granted && keyOf(t) !== keyOf(tool)).map(grantOf);
    save(on ? [...others, grantOf(tool)] : others);
  }

  function setSource(sourceTools: CatalogTool[], mode: BulkMode) {
    save(bulkGrants(view.tools, sourceTools, mode));
  }

  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const local = useToolSearch(g.tools, g.name, describeTool);
  const results = catalog?.matches ?? local.results;
  const filtering = catalog?.filtering ?? local.filtering;
  const enabled = g.tools.filter((t) => t.effective).length;
  const writes = g.tools.filter((t) => t.sideEffecting).length;
  const unavailable = g.tools.filter((t) => t.granted && !t.effective).length;
  const Icon = g.kind === "mcp" ? Plug : Puzzle;
  // One reason for the whole source (e.g. off for personal bots) reads once, above its tools.
  const first = g.tools[0]?.reason ?? null;
  const sourceReason =
    first && first !== "dangerous" && g.tools.every((t) => t.reason === first && !t.granted) ? first : null;
  const manageHref =
    g.kind === "mcp"
      ? canMcp
        ? "/settings/mcp-servers"
        : null
      : canPlugins
        ? "/settings/marketplace"
        : null;
  return (
    <div className="min-w-0 rounded-lg border bg-card" data-testid="tool-source" data-source={g.name}>
      <div className="flex flex-wrap items-center gap-x-1 px-2 py-1">
        <button
          type="button"
          data-testid="tool-source-toggle"
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(!expanded)}
          className="flex min-h-11 min-w-0 flex-1 basis-44 items-center gap-2 rounded-md px-1 py-1.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight
            className={cn(
              "size-4 shrink-0 text-muted-foreground motion-safe:transition-transform",
              expanded && "rotate-90",
            )}
            aria-hidden
          />
          <span className="grid min-w-0 gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-[13px] wrap-anywhere">
              <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              {g.name}
              <span className="sr-only">{g.kind === "mcp" ? "MCP server" : "Plugin"}</span>
            </span>
            <span className="flex flex-wrap gap-x-2 text-muted-foreground text-xs tabular-nums">
              <span>
                {enabled} of {g.tools.length} on
              </span>
              {catalog?.filtering ? (
                <span className="font-medium text-foreground">
                  {results.length === 1 ? "1 match" : `${results.length} matches`}
                </span>
              ) : writes > 0 ? (
                <span>{writes} can change data</span>
              ) : null}
              {unavailable > 0 ? (
                <span className="text-foreground">{unavailable} enabled but unavailable</span>
              ) : null}
            </span>
          </span>
        </button>
        {g.kind === "mcp" && onDetails ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onDetails(g.sourceId)}
            aria-label={`Details for ${g.name}`}
            data-testid="tool-source-details"
            className="ml-auto h-8 shrink-0 gap-1 px-2 text-xs max-lg:h-11"
          >
            <Settings2 aria-hidden />
            Details
          </Button>
        ) : null}
        {manageHref ? (
          <Link
            href={manageHref}
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 px-1 text-xs text-primary hover:underline max-lg:h-11 max-lg:px-2"
          >
            Manage <ArrowUpRight className="size-3" aria-hidden />
          </Link>
        ) : null}
      </div>
      {sourceReason ? (
        <p
          className="flex items-start gap-1.5 border-t bg-warning/8 px-3 py-2 text-foreground/85 text-xs leading-snug"
          data-testid="tool-source-reason"
        >
          <Lock className="mt-px size-3 shrink-0 text-warning" aria-hidden />
          {reasonText(sourceReason)}
        </p>
      ) : null}
      <div id={listId} data-testid="tool-source-list" hidden={!expanded} className="border-t">
        {catalog ? null : local.search}
        {!filtering && !readOnly && !sourceReason && g.tools.length > 1 ? (
          <fieldset
            className="flex flex-wrap items-center gap-x-1 gap-y-1 border-b px-3 py-1.5 text-xs"
            data-testid="tool-source-bulk"
            disabled={update.isPending}
          >
            <legend className="sr-only">Turn on several {g.name} tools at once</legend>
            <span className="mr-1 text-muted-foreground">Turn on:</span>
            <BulkButton onClick={() => setSource(g.tools, "read")} testId="tools-bulk-read">
              Read-only tools
            </BulkButton>
            <BulkButton onClick={() => setSource(g.tools, "all")} testId="tools-bulk-all">
              All, including changes
            </BulkButton>
            <span className="mx-1 text-muted-foreground max-lg:hidden" aria-hidden>
              ·
            </span>
            <BulkButton onClick={() => setSource(g.tools, "none")} testId="tools-bulk-none">
              Turn all off
            </BulkButton>
          </fieldset>
        ) : null}
        <ul className="divide-y">
          {results.map((t) => {
            const name = shortToolName(t);
            const blocked = t.reason !== null && !t.granted;
            const id = `${listId}-${t.tool}`;
            return (
              <li
                key={t.tool}
                className="flex items-start gap-3 px-3 py-2.5"
                data-testid="tool-row"
                data-tool={t.tool}
              >
                {/* A blocked tool reads quieter through its name only: dimming the whole row put its badge and
                  description under AA contrast (axe, 07.5-15 full gate). The lock line and the disabled switch
                  say why. */}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <label
                      htmlFor={id}
                      className={cn(
                        "font-medium font-mono text-[13px] wrap-anywhere",
                        blocked && "text-muted-foreground",
                      )}
                    >
                      {name}
                    </label>
                    <SideEffectBadge sideEffecting={t.sideEffecting} />
                    {toolExtras?.(t)}
                  </div>
                  {t.title || t.description ? (
                    <p className="mt-0.5 line-clamp-2 text-muted-foreground text-xs leading-snug">
                      {t.description ?? t.title}
                    </p>
                  ) : null}
                  {t.reason && !sourceReason ? (
                    <span
                      className="mt-1.5 inline-flex max-w-full items-start gap-1.5 rounded-md bg-warning/12 px-2 py-1 text-foreground/85 text-xs leading-snug"
                      data-testid="tool-reason"
                    >
                      <Lock className="mt-px size-3 shrink-0 text-warning" aria-hidden />
                      <span>
                        {t.granted ? "On, but unavailable: " : ""}
                        {reasonText(t.reason)}
                      </span>
                    </span>
                  ) : null}
                </div>
                <Switch
                  id={id}
                  checked={t.granted}
                  onCheckedChange={(v) => toggle(t, v)}
                  disabled={readOnly || blocked || update.isPending}
                  aria-label={`Enable ${name}`}
                  data-testid="tool-switch"
                  className="mt-0.5"
                />
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

/**
 * Per-bot tools from MCP servers and marketplace plugins (BOT-10, D-06): one switch per tool, grouped by
 * source. The API decides availability: a tool with a `reason` is disabled and explained (never hidden), and a
 * granted tool that lost its source stays visible so it can be switched off. Saving sends the full grant set.
 * `readOnly` forces every switch off for everyone (the agent page, 07.2-14); `title` names the section there.
 * Details on an MCP source opens the G3 sheet (07.26 D-32, CD-8) stacked above the bot's settings (U-21).
 */
const appToolLabels = {
  ocw_app_draft: "Private draft or reviewed app link",
  ocw_app_query: "Read approved fields for everyone in the conversation",
  ocw_app_change: "Change one entry",
} as const;
function MiniAppTools({ policy }: { policy: NonNullable<BotCapabilityView["miniApps"]> }) {
  const approval =
    policy.approval === "always"
      ? "Approval required"
      : policy.approval === "when_tainted"
        ? "Approval after outside content"
        : null;
  return (
    <ToolDisclosure label={policy.available ? "Mini apps" : "Mini apps · Unavailable"}>
      <div className="grid min-w-0 gap-2 px-3 pb-3 text-sm">
        {!policy.available ? (
          <p>Separate viewer and object storage required.</p>
        ) : (
          <>
            <ul className="grid divide-y">
              {MINI_APP_TOOL_NAMES.map((name) => (
                <li key={name} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="grid gap-1">
                    <span>{appToolLabels[name]}</span>
                    <code className="text-muted-foreground text-xs">{name}</code>
                  </div>
                  <span className="text-muted-foreground text-xs">
                    {!policy.tools.includes(name)
                      ? "Unavailable"
                      : name === "ocw_app_change" && approval
                        ? approval
                        : "Eligible"}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-muted-foreground text-xs">
              Your access and the bot’s rules apply on every turn. App links never grant access. Personal
              entries stay in a private chat with the bot.
            </p>
          </>
        )}
      </div>
    </ToolDisclosure>
  );
}

export function ToolsSection({
  view,
  readOnly: forceReadOnly = false,
  title = "Tools",
  headingLevel = 4,
}: {
  view: BotCapabilityView;
  readOnly?: boolean;
  title?: string;
  /** The title's HTML level (the look never changes): 4 in the bot sheet, 2 on the agent page. */
  headingLevel?: 2 | 3 | 4;
}) {
  const Heading = `h${headingLevel}` as const;
  const readOnly = forceReadOnly || !view.viewerCan.includes("bot.configure");
  const [details, setDetails] = useState<string | null>(null);
  const groups = toolGroupsOf(view);
  const [search, setSearch] = useState("");
  const searchable = groups.length > 1 && view.tools.length >= 8;
  const query = searchable ? search.trim() : "";
  const visible = matchingSources(groups, query);
  const count = visible.reduce((total, { matches }) => total + matches.length, 0);

  return (
    <section
      className="grid min-w-0 grid-cols-1 gap-2"
      data-testid="tools-section"
      aria-labelledby={`tools-${view.agentId}`}
    >
      <div className="flex items-baseline justify-between gap-2">
        <Heading id={`tools-${view.agentId}`} className="font-medium text-sm">
          {title}
        </Heading>
        {groups.length > 0 ? (
          <span className="text-muted-foreground text-xs tabular-nums">
            {view.tools.filter((t) => t.effective).length} of {view.tools.length} on
          </span>
        ) : null}
      </div>

      {view.miniApps && <MiniAppTools policy={view.miniApps} />}
      {(view.toolsOverLimit ?? 0) > 0 ? (
        <p
          className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/8 px-3 py-2 text-foreground/85 text-xs leading-snug"
          data-testid="tools-over-limit"
          role="status"
        >
          <Lock className="mt-px size-3.5 shrink-0 text-warning" aria-hidden />
          <span>
            {view.toolsOverLimit === 1
              ? "1 tool that is on does not fit in a bot turn, so the bot cannot use it."
              : `${view.toolsOverLimit} tools that are on do not fit in a bot turn, so the bot cannot use them.`}{" "}
            A turn carries at most {TURN_CATALOG_TOOLS_MAX} tools from MCP servers and plugins, so the
            platform's own tools always fit; tools of connectors that use a member's or the organization's
            account never count. Turn off the ones this bot does not need.
          </span>
        </p>
      ) : null}

      {searchable ? (
        <div>
          <Input
            type="search"
            aria-label="Search sources and tools"
            placeholder="Search sources and tools"
            className="placeholder:text-muted-foreground max-lg:h-11 max-lg:text-base"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
          <p role="status" className="mt-2 text-muted-foreground text-xs empty:mt-0">
            {query
              ? count
                ? `${count} of ${view.tools.length} tools`
                : "No matches. Try another name."
              : null}
          </p>
        </div>
      ) : null}
      {groups.length === 0 ? (
        <p
          className="flex items-start gap-2.5 rounded-lg border border-dashed px-3 py-3 text-muted-foreground text-xs leading-snug"
          data-testid="tools-empty"
        >
          <Wrench className="mt-px size-3.5 shrink-0" aria-hidden />
          No tools yet — an admin can add MCP servers or marketplace plugins.
        </p>
      ) : (
        visible.map(({ group, matches }) => (
          <ToolSourceBlock
            key={group.key}
            view={view}
            group={group}
            catalog={searchable ? { matches, filtering: !!query } : undefined}
            readOnly={readOnly}
            onDetails={setDetails}
          />
        ))
      )}
      <ConnectorSetupSheet
        agentId={view.agentId}
        serverId={details}
        serverName={groups.find((g) => g.kind === "mcp" && g.sourceId === details)?.name ?? ""}
        onOpenChange={(open) => {
          if (!open) setDetails(null);
        }}
      />
    </section>
  );
}
