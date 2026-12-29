"use client";
import { type ConnectorSheet, Id, isPerMemberMode } from "@ocw/contracts";
import { ArrowUpRight, Bot, ChevronLeft, Lock, Plug, Settings2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { type BulkMode, bulkToolNames } from "@/components/bots/tools-section";
import { ToolDisclosure, useToolSearch } from "@/components/mcp/tool-disclosure";
import { PageHeader } from "@/components/shell/page-header";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { useBotCapabilities, useUpdateBotCapabilities } from "@/lib/capability-queries";
import { dateTimeText } from "@/lib/clock";
import { useConnectorSheet, useRefreshSheet } from "@/lib/connector-sheet-queries";
import { useCan } from "@/lib/permissions";
import { AccountsSection } from "./accounts-section";
import { AgentNotesSection, ApprovalModesSection } from "./connector-rules";
import { ConnectorSetupSheet } from "./connector-setup-sheet";

/** A healthy server may be outside the viewer's audience even if their old account is still saved. */
export function connectorStatus(
  usable: boolean,
  server: Pick<ConnectorSheet["server"], "enabled" | "status">,
  accounts: ReadonlyArray<Pick<ConnectorSheet["accounts"][number], "status">>,
) {
  if (!usable) return "Not available";
  if (!server.enabled) return "Turned off";
  if (accounts.some((account) => account.status === "needs_reconnect")) return "Needs reconnecting";
  switch (server.status) {
    case "error":
      return "Unavailable";
    case "probing":
      return "Checking";
    case "ready":
      return "Working";
    case "pending":
      return "Not checked yet";
  }
}

type SheetBot = ConnectorSheet["bots"][number];
// The tool editor also knows about owner-only reads enabled by this assistant's chat.
export function botToolLevel(
  tools: ReadonlyArray<{ granted: boolean; sideEffecting: boolean }>,
): Pick<SheetBot, "level" | "on" | "total"> {
  const on = tools.filter((t) => t.granted).length;
  const read = tools.every((t) => t.granted === !t.sideEffecting);
  return {
    on,
    total: tools.length,
    level: on === 0 ? "off" : read ? "read" : on === tools.length ? "all" : "custom",
  };
}
function BotRow({ bot, sheet }: { bot: SheetBot; sheet: ConnectorSheet }) {
  const view = useBotCapabilities(bot.agentId);
  const update = useUpdateBotCapabilities(bot.agentId);
  const refresh = useRefreshSheet();
  const [open, setOpen] = useState(false);
  const current = view.data?.tools.filter((t) => t.sourceKind === "mcp" && t.sourceId === sheet.server.id);
  const { level, on, total } = current ? botToolLevel(current) : bot;
  const options = [
    { value: "off", label: "Off" },
    { value: "read", label: "Read-only tools" },
    { value: "all", label: "All, including changes" },
  ];
  if (level === "custom") options.push({ value: "custom", label: on + " of " + total + " tools" });
  const allowed = bot.canEdit && view.data?.viewerCan.includes("bot.configure");
  async function choose(level: string) {
    if (!view.data || !allowed || level === "custom") return;
    const tools = view.data.tools;
    const source = tools.filter((t) => t.sourceKind === "mcp" && t.sourceId === sheet.server.id);
    const mode: BulkMode = level === "off" ? "none" : level === "read" ? "read" : "all";
    try {
      await update.mutateAsync({
        toolSelection: {
          sourceKind: "mcp",
          sourceId: sheet.server.id,
          names: bulkToolNames(source, mode),
        },
      });
      await refresh();
      toast.success("Updated " + bot.name + "’s tools.");
    } catch {
      toast.error("Couldn't change the tools. Try again.");
    }
  }
  return (
    <li className="flex min-h-14 flex-wrap items-center gap-3 px-4 py-3">
      <Bot className="size-5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-sm">{bot.name}</p>
        <p className="text-muted-foreground text-xs">
          {!bot.canEdit
            ? "Unavailable for personal agents"
            : level === "all"
              ? "All tools"
              : options.find((o) => o.value === level)?.label}
        </p>
      </div>
      {!sheet.server.api ? (
        <Button variant="link" className="max-lg:h-11" size="sm" onClick={() => setOpen(true)}>
          Choose tools <ArrowUpRight />
        </Button>
      ) : null}
      <Select
        items={options}
        disabled={!allowed || update.isPending || total === 0}
        value={level}
        onValueChange={(v) => {
          if (v) void choose(v);
        }}
      >
        <SelectTrigger
          aria-label={"Tools for " + bot.name}
          className="w-full max-lg:h-11 sm:w-56"
          data-testid="bot-tool-level"
        />
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value} disabled={o.value === "custom"}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {open ? (
        <ConnectorSetupSheet
          agentId={bot.agentId}
          serverId={sheet.server.id}
          serverName={sheet.server.name}
          onOpenChange={(v) => {
            setOpen(v);
            if (!v) void refresh();
          }}
        />
      ) : null}
    </li>
  );
}
function ToolList({ sheet }: { sheet: ConnectorSheet }) {
  const scopes = [...new Set(sheet.accounts.flatMap((a) => a.scopes))];
  const { search, results } = useToolSearch(sheet.tools, sheet.server.name, (t) =>
    [t.name, t.description].join(" "),
  );
  const writes = sheet.tools.filter((t) => t.destructive || !t.readOnly).length;
  return (
    <section
      id="can-see"
      className="grid scroll-mt-4 gap-2"
      aria-labelledby="can-see-title"
      data-testid="connector-tools"
    >
      <h2 tabIndex={-1} id="can-see-title" className="font-semibold text-[15px]">
        What it can see
      </h2>
      {scopes.length ? (
        <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
          Granted scopes
          {scopes.map((s) => (
            <Badge key={s} variant="outline" className="max-w-full truncate font-mono">
              {s}
            </Badge>
          ))}
        </div>
      ) : null}
      {!sheet.tools.length ? (
        <p className="text-[13px] text-muted-foreground">
          No tools found yet. They appear after the first connection.
        </p>
      ) : (
        <ToolDisclosure
          label={`${sheet.tools.length} ${sheet.tools.length === 1 ? "tool" : "tools"} · ${writes ? `${writes} can change data` : "Read-only"}`}
        >
          {search}
          <ul className="divide-y">
            {results.map((t) => (
              <li key={t.tool} className="grid gap-1 px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="break-all font-mono text-[13px]">{t.name}</span>
                  <Badge variant={t.destructive ? "destructive" : "outline"}>
                    {t.destructive ? "Deletes data" : t.readOnly ? "Read-only" : "Changes data"}
                  </Badge>
                </div>
                {t.description ? (
                  <p className="break-words text-[13px] text-muted-foreground">{t.description}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </ToolDisclosure>
      )}
    </section>
  );
}
const back = (
  <Link
    href="/settings/connections"
    className="inline-flex min-h-10 max-lg:min-h-11 w-fit items-center gap-1 text-muted-foreground text-sm hover:text-foreground"
    data-testid="connector-back"
  >
    <ChevronLeft className="size-4" />
    Connections
  </Link>
);
export function ConnectorPage({ id }: { id: string }) {
  const query = useConnectorSheet(id);
  const sheet = query.data;
  const server = sheet?.server;
  const admin = useCan("mcp.manage");
  const handled = useRef(false);
  useEffect(() => {
    if (!sheet || handled.current) return;
    handled.current = true;
    const url = new URL(window.location.href);
    const connected = url.searchParams.get("connected");
    if (connected && Id.safeParse(connected).success) {
      const row = sheet.accounts.find((a) => a.id === connected);
      if (row) {
        toast.success("Connected «" + row.label + "».");
        document.querySelector<HTMLElement>('[data-account-id="' + connected + '"]')?.focus();
      }
      url.searchParams.delete("connected");
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
      if (row) return;
    }
    const section = url.hash.slice(1);
    if (["accounts", "can-see", "asks", "bots", "notes"].includes(section)) {
      document.getElementById(section)?.scrollIntoView();
      document.getElementById(section + "-title")?.focus({ preventScroll: true });
    }
  }, [sheet]);
  if (!Id.safeParse(id).success || isApiError(query.error, 404))
    return (
      <div
        className="m-auto grid justify-items-center gap-3 p-5 text-center"
        data-testid="connector-unavailable"
      >
        <Plug className="size-6 text-muted-foreground" />
        <h1 className="font-semibold">This connector isn't available</h1>
        <p className="text-muted-foreground text-sm">It may have been removed, or it isn't open to you.</p>
        <Link
          href="/settings/connections"
          className={buttonVariants({ variant: "outline", className: "max-lg:h-11" })}
        >
          Back to Connections
        </Link>
      </div>
    );
  if (query.isError)
    return (
      <div className="m-auto grid gap-3" role="alert">
        Couldn't load this connector.
        <Button variant="outline" onClick={() => void query.refetch()}>
          Try again
        </Button>
      </div>
    );
  if (!sheet || !server)
    return (
      <div className="mx-auto grid w-full max-w-4xl gap-5 p-6" aria-busy data-testid="connector-page-loading">
        {back}
        {["status", "accounts", "tools", "rules"].map((k) => (
          <Skeleton key={k} className="h-24 rounded-xl" />
        ))}
      </div>
    );
  const member = isPerMemberMode(server.mode);
  const key = server.mode === "per_member_secret";
  const status = connectorStatus(sheet.usable, server, sheet.accounts);
  const good = status === "Working";
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="connector-page"
      data-server-id={id}
      data-mode={member ? (key ? "key" : "member") : "org"}
    >
      <PageHeader
        title={server.name}
        icon={<Plug />}
        description={
          <>
            <span className="font-mono">{server.host}</span>
            {server.host ? " · " : ""}
            {member
              ? key
                ? "Each person's own key"
                : "Each person's own account"
              : "The organization's account"}
          </>
        }
        actions={<Badge variant={good ? "outline" : "warning"}>{status}</Badge>}
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid w-full max-w-4xl grid-cols-[minmax(0,1fr)] gap-7 px-4 pt-3 pb-16 sm:px-6">
          {back}
          {sheet.usable ? (
            <section
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card px-4 py-3 text-[13px]"
              data-testid="connector-status"
              aria-label="Connection status"
            >
              <div className="grid gap-1">
                <p className="font-medium">
                  {status}
                  {server.checkedAt ? " · checked " + dateTimeText(new Date(server.checkedAt)) : ""}
                </p>
                <p className="text-muted-foreground">
                  {member
                    ? "Each person connects their own " + server.name + " account."
                    : server.name + " uses the organization's account. You don't connect your own."}
                </p>
                {!server.enabled || server.lastError ? (
                  <p className="text-amber-800 dark:text-amber-300">
                    {!server.enabled ? "An admin turned this connector off." : server.lastError}
                  </p>
                ) : null}
              </div>
              {admin ? (
                <Link
                  className={buttonVariants({ size: "sm", variant: "ghost", className: "max-lg:h-11" })}
                  href={"/settings/mcp-servers?server=" + id}
                >
                  <Settings2 />
                  Server settings
                </Link>
              ) : null}
            </section>
          ) : (
            <section
              aria-label="Not available"
              className="flex gap-2 rounded-lg border border-amber-400/40 bg-amber-400/10 p-4 text-sm"
              data-testid="connector-not-available"
            >
              <Lock className="size-4 shrink-0" />
              Not available to you any more. An admin changed who can use {server.name}. Your accounts are
              kept, but your agents can't use them.
            </section>
          )}
          {member ? <AccountsSection sheet={sheet} /> : null}
          {sheet.usable ? (
            <>
              <ToolList sheet={sheet} />
              <ApprovalModesSection sheet={sheet} />
              <section
                id="bots"
                aria-labelledby="bots-title"
                className="grid scroll-mt-4 gap-2"
                data-testid="connector-bots"
              >
                <h2 id="bots-title" tabIndex={-1} className="font-semibold text-[15px]">
                  Your bots
                </h2>
                {sheet.bots.length ? (
                  <ul className="divide-y rounded-xl border bg-card">
                    {sheet.bots.map((bot) => (
                      <BotRow key={bot.agentId} bot={bot} sheet={sheet} />
                    ))}
                  </ul>
                ) : (
                  <p className="text-[13px] text-muted-foreground">You don't have a personal agent yet.</p>
                )}
              </section>
              <AgentNotesSection sheet={sheet} reload={async () => (await query.refetch()).data} />
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
