"use client";

import {
  isApiConnector,
  isOrgCredentialMode,
  isPerMemberMode,
  type McpServer,
  type McpServerList,
  usesConnectorProxy,
} from "@ocw/contracts";
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  KeyRound,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  UsersRound,
  X,
} from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ConversationBadge } from "@/components/chat/conversation-badge";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { errorMessage, isApiError } from "@/lib/api";
import { useOrgToolApprovalModes } from "@/lib/approval-policy-queries";
import { reprobeRefusal } from "@/lib/connections-format";
import { isNotConnected, useProbeConnector } from "@/lib/connector-queries";
import {
  connectionsExistCount,
  useDeleteMcpServer,
  useMcpServers,
  useProbeMcpServer,
  useUpdateMcpServer,
} from "@/lib/mcp-queries";
import {
  type ArrivalBanner as ArrivalCopy,
  arrivalBanner,
  orgDeleteSentence,
} from "@/lib/org-connection-format";
import { useReprobeConnector } from "@/lib/org-connection-queries";
import { useCan, usePermissions } from "@/lib/permissions";
import { useConnectorProposals } from "@/lib/proposal-queries";
import { cn, relativeTime } from "@/lib/utils";
import { AudienceChip } from "./audience-picker";
import { McpServerDialog, TRANSPORTS } from "./mcp-server-dialog";
import { changesData, McpToolRows, McpToolsEmpty } from "./mcp-tools-list";
import { OrgConnectionRow } from "./org-connection-row";
import { PrivateHostsCard } from "./private-hosts-card";
import { ProposalReviewSheet } from "./proposal-review-sheet";
import { ProposalsTab } from "./proposals-tab";

type Flag = "orgEnabled" | "personalAllowed" | "trustedChaining";

const FLAGS: Array<{ key: Flag; label: string; hint: string }> = [
  {
    key: "orgEnabled",
    label: "Enable for agents",
    hint: "Turning this off removes the tools from all agents.",
  },
  {
    key: "personalAllowed",
    label: "Allow personal agents",
    hint: "Works in each person's own agent, for the people who may use the service.",
  },
  {
    key: "trustedChaining",
    label: "Trust tool results",
    hint: "Results can trigger changes to data in the same reply.",
  },
];

const STATUS: Record<
  McpServer["status"],
  { label: string; variant: "success" | "warning" | "destructive" | "outline"; busy: boolean }
> = {
  pending: { label: "Waiting for the runtime", variant: "outline", busy: true },
  probing: { label: "Probing", variant: "warning", busy: true },
  ready: { label: "Ready", variant: "success", busy: false },
  error: { label: "Error", variant: "destructive", busy: false },
};

const EMPTY_SANDBOX: McpServerList["sandbox"] = { available: false, servers: [] };

/** A per-member connector the cell never probes: pending means no member has connected yet (UI-SPEC R6). */
const MEMBER_PENDING = { label: "Waiting for a member to connect", variant: "outline", busy: false } as const;
/** An organization-account server the cell never probes: pending means no admin has connected it yet (07.14 PD-12). */
const ORG_PENDING = { label: "Waiting for an admin to connect", variant: "outline", busy: false } as const;

/** Query parameters of an organization sign-in's return (07.14 PD-06), read once and removed from the URL. */
const ARRIVAL_PARAMS = ["connected", "error", "connector", "probe"] as const;
type Arrival = {
  connected: string | null;
  error: string | null;
  connector: string | null;
  /** `failed`: connected, but listing its tools right after failed (IN-05). */
  probe: string | null;
};

const MODE_BADGE: Record<McpServer["authMode"], string | null> = {
  provider_hosted: "Advanced connection (Composio)",
  org_secret: null,
  per_member_oauth: "Member sign-in",
  per_member_secret: "Member key",
  org_oauth: "Organization sign-in",
  org_client_credentials: "Client credentials",
  inventory_public: "Public inventory",
};

/**
 * The Agent Card pill colours (AA in light and dark, UI-SPEC § Color): the Badge `warning` variant's amber text on its
 * own tint is under 4.5:1 in light mode, so these badges carry explicit amber / red classes.
 */
const AMBER = "border-transparent bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300";
const RED = "border-transparent bg-red-100 text-red-800 dark:bg-red-400/15 dark:text-red-300";
const OAUTH_BADGE: Partial<
  Record<NonNullable<McpServer["oauthStatus"]>, { label: string; className: string }>
> = {
  needs_client: { label: "Needs an OAuth client", className: AMBER },
  https_required: { label: "Needs HTTPS", className: AMBER },
  error: { label: "Sign-in error", className: RED },
};

export function memberCountLabel(n: number): string {
  if (n === 0) return "No members connected yet";
  return n === 1 ? "1 member connected" : `${n} members connected`;
}

/** The issuer's host for "Client: pre-registered (auth.acme.com)". */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 44 px touch targets below `md` (UI-SPEC: every control at 390). */
const TOUCH = "max-md:h-11";

/** The page's two tabs (07.26 U-20, UI-SPEC § 7.3): `?tab=servers|proposals`, Servers by default. */
export type McpTab = "servers" | "proposals";

/** The tab a URL asks for: `proposals` only for `tab=proposals`, anything else (none, unknown) is Servers. */
export function mcpTabOf(params: { get(name: string): string | null }): McpTab {
  return params.get("tab") === "proposals" ? "proposals" : "servers";
}

/** A move between the tabs, or opening (`proposal: id`) or closing (`proposal: null`) a proposal's review. */
export type McpSearchChange = { tab: McpTab } | { proposal: string | null };

/**
 * The next query string (with its `?`, or "" when none is left), every other parameter kept: a tab change drops
 * `proposal` (Servers is the default, so it leaves no `tab`), opening a review sets `tab=proposals&proposal=<id>`,
 * closing one drops `proposal` only.
 */
export function mcpSearchWith(current: string, change: McpSearchChange): string {
  const next = new URLSearchParams(current);
  if ("tab" in change) {
    next.delete("proposal");
    if (change.tab === "proposals") next.set("tab", "proposals");
    else next.delete("tab");
  } else if (change.proposal === null) {
    next.delete("proposal");
  } else {
    next.set("tab", "proposals");
    next.set("proposal", change.proposal);
  }
  const qs = next.toString();
  return qs ? `?${qs}` : "";
}

/** The Proposals tab's test id, also where focus lands after the last pending proposal is decided. */
const PROPOSALS_TAB = "mcp-tab-proposals";

/** The two skeletons the server list shows while it loads (also the tabs' Suspense fallback). */
function ListSkeleton() {
  return (
    <div className="grid gap-3">
      <Skeleton className="h-44 rounded-2xl" />
      <Skeleton className="h-44 rounded-2xl" />
    </div>
  );
}

/**
 * Settings › MCP servers (D-13, SC6, BOT-08): register remote MCP servers (or vetted sandboxed ones) with
 * write-only header credentials, see what the cell discovered and govern each server for the organization,
 * for personal bots and for chained calls. Organization Admins only (`mcp.manage`).
 */
export function McpServersSettings() {
  const permissions = usePermissions();
  const canManage = useCan("mcp.manage");
  // The organization's private network hosts are a bot policy (`bot.manage`, UI-SPEC R5); the API gate is authoritative.
  const canManageBots = useCan("bot.manage");
  const q = useMcpServers(canManage);
  const [editing, setEditing] = useState<McpServer | "new" | null>(null);
  const router = useRouter();
  const pathname = usePathname();
  const [arrival, setArrival] = useState<Arrival | null>(null);

  // One-time arrival of an organization sign-in (`?connected=<id>` / `?error=<code>&connector=<id>`): read once per page
  // load, then the parameters leave the URL so a reload repeats nothing (the 07.4 Connections pattern).
  const arrivalRead = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once per page load by design
  useEffect(() => {
    if (arrivalRead.current) return;
    arrivalRead.current = true;
    const params = new URLSearchParams(window.location.search);
    if (!ARRIVAL_PARAMS.some((p) => params.has(p))) return;
    setArrival({
      connected: params.get("connected"),
      probe: params.get("probe"),
      error: params.get("error"),
      connector: params.get("connector"),
    });
    for (const p of ARRIVAL_PARAMS) params.delete(p);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, []);

  if (!canManage) {
    return (
      <Shell>
        {permissions.isPending ? (
          <Skeleton className="h-40 rounded-2xl" />
        ) : (
          <div
            className="rounded-xl border border-dashed px-4 py-10 text-center text-muted-foreground text-sm"
            data-testid="mcp-admin-only"
          >
            Only workspace admins can connect MCP servers. Ask an admin if your bots need one.
          </div>
        )}
      </Shell>
    );
  }

  const servers = q.data?.servers ?? [];
  const sandbox = q.data?.sandbox ?? EMPTY_SANDBOX;
  // Only a server of the loaded list, in an organization mode, and a closed code render (T-07.14-11-01).
  const arrivalServer = arrival
    ? servers.find(
        (s) => s.id === (arrival.connected ?? arrival.connector) && isOrgCredentialMode(s.authMode),
      )
    : undefined;
  const banner = arrival && arrivalServer ? arrivalBanner(arrival, arrivalServer.name) : null;

  // The Servers tab: the list states, the private hosts and the note, as before the tabs.
  const serversPanel = (
    <>
      {q.isPending ? (
        <ListSkeleton />
      ) : q.isError ? (
        <div className="rounded-xl border bg-card">
          <ServerUnreachable onRetry={() => q.refetch()} retrying={q.isFetching} />
        </div>
      ) : servers.length === 0 ? (
        <div
          className="flex flex-col items-center gap-3 rounded-2xl border border-dashed px-6 py-12 text-center"
          data-testid="mcp-empty"
        >
          <span className="flex size-11 items-center justify-center rounded-xl border bg-muted/50">
            <Plug className="size-5 text-muted-foreground" aria-hidden />
          </span>
          <div>
            <p className="font-medium text-sm">No MCP servers yet</p>
            <p className="mt-0.5 text-muted-foreground text-sm">
              Connect a service to share its tools with agents.
            </p>
          </div>
          <Button onClick={() => setEditing("new")} data-testid="mcp-add" className={TOUCH}>
            <Plus /> Add server
          </Button>
        </div>
      ) : (
        <ul className="grid min-w-0 grid-cols-1 gap-3" aria-label="MCP servers" data-testid="mcp-server-list">
          {servers.map((s) => (
            <li key={s.id}>
              <ServerCard
                server={s}
                oauthAvailable={q.data?.oauth?.oauthAvailable ?? false}
                onEdit={() => setEditing(s)}
              />
            </li>
          ))}
        </ul>
      )}

      {canManageBots ? <PrivateHostsCard /> : null}

      <p className="flex items-start gap-1.5 text-muted-foreground text-xs">
        <ShieldCheck className="mt-px size-3.5 shrink-0" aria-hidden />
        Tandem encrypts headers and sends them only to your agents’ runtime. You can’t view saved values.
        Every tool call is checked and audited.
      </p>
    </>
  );

  return (
    <Shell>
      {banner ? <ArrivalBannerView banner={banner} onDismiss={() => setArrival(null)} /> : null}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-semibold text-[15px] tracking-tight">Agent connections</h2>
          <p className="mt-0.5 max-w-xl text-muted-foreground text-sm">
            Enable tools for each agent after you connect a server.
          </p>
        </div>
        {servers.length > 0 ? (
          <Button
            onClick={() => setEditing("new")}
            data-testid="mcp-add"
            className={cn("w-full sm:w-auto", TOUCH)}
          >
            <Plus /> Add server
          </Button>
        ) : null}
      </div>

      <Suspense fallback={<ListSkeleton />}>
        <McpServersTabs serversReady={q.isSuccess}>{serversPanel}</McpServersTabs>
      </Suspense>

      <McpServerDialog
        open={editing !== null}
        server={editing === "new" ? null : editing}
        sandbox={sandbox}
        oauth={q.data?.oauth}
        onOpenChange={(o) => !o && setEditing(null)}
      />
    </Shell>
  );
}

/**
 * The Servers / Proposals tabs (07.26 D-28, U-20, R16; UI-SPEC § 7.3) under the page intro. The tab and the open review
 * are URL state (`?tab=proposals&proposal=<id>`), read here behind the page's own Suspense; the review sheet opens only
 * over the Proposals tab, and closing or deciding drops `proposal` but keeps the tab. `?server=<id>` (an approved
 * proposal's link) brings that server's card into view on the Servers tab.
 */
function McpServersTabs({ serversReady, children }: { serversReady: boolean; children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const tab = mcpTabOf(params);
  const proposalId = tab === "proposals" ? params.get("proposal") : null;
  const pending = useConnectorProposals("pending").data?.proposals.length ?? 0;
  const go = (change: McpSearchChange) =>
    router.replace(`${pathname}${mcpSearchWith(params.toString(), change)}`, { scroll: false });

  const serverParam = tab === "servers" ? params.get("server") : null;
  const shownServer = useRef<string | null>(null);
  useEffect(() => {
    if (!serverParam || !serversReady || shownServer.current === serverParam) return;
    const card = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="mcp-server"]')).find(
      (el) => el.dataset.server === serverParam,
    );
    if (!card) return;
    shownServer.current = serverParam;
    card.scrollIntoView({ block: "center", behavior: "auto" });
  }, [serverParam, serversReady]);

  return (
    <>
      <Tabs
        value={tab}
        onValueChange={(v) => go({ tab: v === "proposals" ? "proposals" : "servers" })}
        className="gap-5"
      >
        <TabsList aria-label="MCP servers">
          <TabsTrigger value="servers" className="max-lg:h-11" data-testid="mcp-tab-servers">
            Servers
          </TabsTrigger>
          <TabsTrigger
            value="proposals"
            className="max-lg:h-11"
            data-testid={PROPOSALS_TAB}
            aria-label={pending > 0 ? `Proposals, ${pending} waiting for review` : undefined}
          >
            Proposals
            <ConversationBadge level="all" muted={false} unreadCount={pending} mentionCount={0} />
          </TabsTrigger>
        </TabsList>
        <TabsContent value="servers" className="grid min-w-0 grid-cols-1 gap-5">
          {tab === "servers" ? children : null}
        </TabsContent>
        <TabsContent value="proposals">
          {tab === "proposals" ? <ProposalsTab onReview={(id) => go({ proposal: id })} /> : null}
        </TabsContent>
      </Tabs>
      {tab === "proposals" ? (
        <ProposalReviewSheet
          proposalId={proposalId}
          onOpenChange={(open) => {
            if (!open) go({ proposal: null });
          }}
          onDecided={() => {
            if (proposalId) focusAfterDecision(proposalId);
            go({ proposal: null });
          }}
        />
      ) : null}
    </>
  );
}

/**
 * After an approval or a rejection the decided row leaves the pending list: focus moves to the Review of the row that
 * followed it, else to the Proposals tab. Waits (at most 2 s) for the sheet to close and the row to leave, so the
 * sheet's own focus return does not win.
 */
function focusAfterDecision(decidedId: string) {
  const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-testid="proposal-row"]'));
  const before = rows();
  const at = before.findIndex((r) => r.dataset.proposal === decidedId);
  const nextId = at >= 0 ? (before[at + 1]?.dataset.proposal ?? null) : null;
  const started = performance.now();
  const step = () => {
    const settled =
      document.querySelector('[data-testid="proposal-sheet"]') === null &&
      !rows().some((r) => r.dataset.proposal === decidedId);
    if (!settled && performance.now() - started < 2000) {
      requestAnimationFrame(step);
      return;
    }
    const next = nextId ? rows().find((r) => r.dataset.proposal === nextId) : undefined;
    const target =
      next?.querySelector<HTMLElement>('[data-testid="proposal-review"]') ??
      document.querySelector<HTMLElement>(`[data-testid="${PROPOSALS_TAB}"]`);
    target?.focus();
  };
  requestAnimationFrame(step);
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto grid w-full min-w-0 max-w-4xl grid-cols-1 gap-5 px-4 py-6 sm:px-6 sm:py-8">
      {children}
    </div>
  );
}

/**
 * The return banner of an organization sign-in (07.4-UI-SPEC § 2 pattern, 07.14 PD-12): inline above the list so it is
 * read on arrival (focused), success `role="status"`, error `role="alert"`; fixed copy only, never provider text.
 */
function ArrivalBannerView({ banner, onDismiss }: { banner: ArrivalCopy; onDismiss: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const ok = banner.kind === "success";
  const Icon = ok ? CircleCheck : CircleAlert;
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role={ok ? "status" : "alert"}
      data-testid="mcp-arrival-banner"
      data-kind={banner.kind}
      className={cn(
        "flex items-start gap-3 rounded-xl border px-4 py-3 outline-none",
        ok ? "border-success/30 bg-success/8" : "border-destructive/30 bg-destructive/8",
      )}
    >
      <Icon className={cn("mt-0.5 size-4 shrink-0", ok ? "text-success" : "text-destructive")} aria-hidden />
      <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
        <p className="font-medium" data-testid="mcp-arrival-banner-title">
          {banner.title}
        </p>
        {banner.body ? (
          <p className="text-muted-foreground" data-testid="mcp-arrival-banner-body">
            {banner.body}
          </p>
        ) : null}
      </div>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="-my-1 -mr-1 shrink-0 max-md:-my-2.5 max-md:-mr-2.5 max-md:size-11"
      >
        <X />
      </Button>
    </div>
  );
}

function ServerCard({
  server,
  oauthAvailable,
  onEdit,
}: {
  server: McpServer;
  oauthAvailable: boolean;
  onEdit: () => void;
}) {
  const update = useUpdateMcpServer(server.id);
  const probe = useProbeMcpServer(server.id);
  const memberProbe = useProbeConnector(server.id);
  const orgProbe = useReprobeConnector(server.id);
  const router = useRouter();
  const remove = useDeleteMcpServer(server.id);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Members a delete disconnects: the DTO's count, or the 409's when members connected since the list loaded. */
  const [deleteCount, setDeleteCount] = useState<number | null>(null);
  const members = deleteCount ?? server.memberConnections;
  /**
   * The organization's connection a delete also removes (PD-11): from the DTO, or from a 409 `org_connection_exists`
   * when an admin connected it since the list loaded (the same in-place update as the member count).
   */
  const [orgConnectedOnDelete, setOrgConnectedOnDelete] = useState(false);
  const orgConnected = orgConnectedOnDelete || server.orgConnection !== null;
  const confirmsConnections = members > 0 || orgConnected;
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  // D-16: member lists, counts and copy follow `isPerMemberMode`; who probes (the API or the cell) follows
  // `usesConnectorProxy` (07.14-01).
  const perMember = isPerMemberMode(server.authMode);
  const orgAccount = isOrgCredentialMode(server.authMode);
  const proxied = usesConnectorProxy(server.authMode);
  const status =
    server.status === "pending" && perMember
      ? MEMBER_PENDING
      : server.status === "pending" && orgAccount
        ? ORG_PENDING
        : STATUS[server.status];
  const apiConnector = isApiConnector(server.transport);
  const transport = apiConnector
    ? "API"
    : (TRANSPORTS.find((t) => t.value === server.transport)?.label ?? server.transport);
  const modeBadge = MODE_BADGE[server.authMode];
  const oauthBadge = server.oauthStatus ? OAUTH_BADGE[server.oauthStatus] : undefined;
  const preRegistered = server.oauthClients.find((c) => c.method === "pre_registered");

  const [showDetails, setExpanded] = useState(false);
  const approvalMode = useOrgToolApprovalModes();
  const approvals = server.tools.filter((tool) => approvalMode(tool.openclawName) !== "never").length;
  const writes = server.tools.filter(changesData).length;

  async function setFlag(key: Flag, value: boolean) {
    try {
      await update.mutateAsync({ [key]: value });
    } catch (err) {
      toast.error("Could not change the server", { description: errorMessage(err) });
    }
  }

  async function reprobe() {
    try {
      // A per-member connector is probed with the admin's OWN connection (UI-SPEC R6), an organization-account one with
      // the organization's (07.14); never by the cell.
      if (orgAccount) await orgProbe.mutateAsync();
      else if (proxied) await memberProbe.mutateAsync();
      else await probe.mutateAsync();
    } catch (err) {
      if (orgAccount && isNotConnected(err)) {
        toast(
          err.code === "needs_reconnect"
            ? `Reconnect ${server.name} for the organization first`
            : `Connect ${server.name} for the organization first`,
        );
        return;
      }
      if (perMember && isNotConnected(err)) {
        toast(reprobeRefusal(err.code, server.name), {
          action: {
            label: "Open Connections",
            onClick: () => router.push(`/settings/connections?connector=${server.id}`),
          },
        });
        return;
      }
      toast.error("Could not check the server", { description: errorMessage(err) });
    }
  }
  const probing = probe.isPending || memberProbe.isPending || orgProbe.isPending;

  async function onDelete() {
    try {
      await remove.mutateAsync({ clearConnections: confirmsConnections });
      setConfirmDelete(false);
      toast.success(`${server.name} removed`, { description: "Its tools were taken off every bot." });
    } catch (err) {
      // Fallback (R4): the same dialog updates in place with the server's count; the next click confirms it.
      const count = connectionsExistCount(err);
      if (count !== null) setDeleteCount(count);
      else if (isApiError(err, 409) && err.code === "org_connection_exists") setOrgConnectedOnDelete(true);
      else toast.error("Could not remove the server", { description: errorMessage(err) });
    }
  }

  return (
    <article
      className={cn(
        "@container/server min-w-0 rounded-xl border bg-card",
        server.status === "error" && "border-destructive/30",
      )}
      data-testid="mcp-server"
      data-server={server.id}
      data-name={server.name}
      data-status={server.status}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1 px-4 py-3">
        <div className="grid min-w-0 flex-1 gap-1.5 @max-[26rem]/server:basis-full">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="min-w-0 font-semibold text-[15px] tracking-tight [overflow-wrap:anywhere]">
              {server.name}
            </h3>
            <Badge
              variant={status.variant}
              className={cn(
                "max-w-full whitespace-normal leading-snug",
                orgAccount && server.status === "pending" && "sr-only",
              )}
              data-testid="mcp-status"
              data-status={server.status}
            >
              {status.busy ? <Spinner className="size-3" /> : null}
              {status.label}
            </Badge>
            {oauthBadge ? (
              <Badge
                className={oauthBadge.className}
                data-testid="mcp-oauth-status"
                data-status={server.oauthStatus}
              >
                {oauthBadge.label}
              </Badge>
            ) : null}
            {!server.orgEnabled ? <Badge variant="outline">Off for agents</Badge> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
            <span className="inline-flex flex-wrap items-center gap-x-1.5">
              {modeBadge ? (
                <span
                  className="font-medium text-foreground"
                  data-testid="mcp-auth-badge"
                  data-mode={server.authMode}
                >
                  {modeBadge}
                </span>
              ) : (
                <span>{server.headers.length ? "Shared headers" : "No headers"}</span>
              )}
              {perMember ? (
                <span data-testid="mcp-member-count">{memberCountLabel(server.memberConnections)}</span>
              ) : null}
            </span>
            <span className="inline-flex min-w-0 items-center gap-1">
              <span className="sr-only">Access</span>
              {server.audience && server.audience.kind !== "everyone" ? (
                <AudienceChip audience={server.audience} />
              ) : (
                <>
                  <UsersRound className="size-3.5 shrink-0" aria-hidden />
                  Everyone in the organization
                </>
              )}
            </span>
          </div>
        </div>
        <div className="-mx-2 flex flex-wrap items-center gap-1">
          {!apiConnector ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={reprobe}
              disabled={probing || status.busy || (!proxied && !server.orgEnabled)}
              data-testid="mcp-reprobe"
              className={TOUCH}
              aria-label={`Check ${server.name}`}
              title={
                proxied || server.orgEnabled
                  ? "Check connection and refresh tools"
                  : "Turn it on for agents first"
              }
            >
              <RefreshCw className={cn(probing && "motion-safe:animate-spin")} /> Check
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            onClick={onEdit}
            data-testid="mcp-edit"
            aria-label={`Edit ${server.name}`}
            className={TOUCH}
          >
            <Pencil /> Edit
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setConfirmDelete(true)}
            data-testid="mcp-delete"
            aria-label={`Delete ${server.name}`}
            title={`Delete ${server.name}`}
            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive max-md:size-11"
          >
            <Trash2 />
          </Button>
        </div>
      </div>

      {!apiConnector && orgAccount ? (
        <OrgConnectionRow server={server} oauthAvailable={oauthAvailable} onEdit={onEdit} />
      ) : null}

      {server.oauthStatus === "needs_client" && !(orgAccount && server.authFailure) ? (
        <p
          role="note"
          className="mx-4 -mt-1 mb-3 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-[13px] leading-snug"
          data-testid="mcp-needs-client-detail"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
          <span>
            {server.name} doesn't allow automatic registration. Register Tandem at the provider with the
            redirect URI and enter its client ID in Edit.
          </span>
        </p>
      ) : null}

      {server.oauthStatus === "error" && !orgAccount ? (
        <p
          role="note"
          className="mx-4 -mt-1 mb-3 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-[13px] leading-snug"
          data-testid="mcp-signin-error-detail"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden />
          <span>
            Members can't sign in to {server.name}: its sign-in doesn't follow the MCP authorization spec
            Tandem needs (protected resource metadata and PKCE). Switch it to "Each member's own key" in Edit,
            or ask the provider.
          </span>
        </p>
      ) : null}

      {server.status === "error" && server.statusDetail ? (
        <p
          role="status"
          className="mx-4 -mt-1 mb-3 rounded-lg bg-destructive/8 px-3 py-2 text-[13px] leading-snug [overflow-wrap:anywhere]"
          data-testid="mcp-status-detail"
        >
          {server.statusDetail}
        </p>
      ) : null}

      <div className="grid grid-cols-1 gap-x-5 border-t border-border/70 px-4 py-1 @min-[28rem]/server:grid-cols-2 @min-[44rem]/server:grid-cols-3 @min-[44rem]/server:py-2">
        {FLAGS.map((f) => (
          // biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders the control inside the label
          <label
            key={f.key}
            className="flex min-w-0 cursor-pointer items-center justify-between gap-2 py-1 max-lg:min-h-11 @min-[28rem]/server:last:col-span-full @min-[44rem]/server:last:col-auto"
            title={f.hint}
          >
            <span className="min-w-0">
              <span className="block font-medium text-[13px]">{f.label}</span>
              <span
                id={`mcp-hint-${server.id}-${f.key}`}
                className={f.key === "trustedChaining" ? "block text-muted-foreground text-xs" : "sr-only"}
              >
                {f.hint}
              </span>
            </span>
            <Switch
              checked={server[f.key]}
              onCheckedChange={(v) => void setFlag(f.key, v)}
              disabled={update.isPending}
              aria-label={`${f.label}: ${server.name}`}
              aria-describedby={`mcp-hint-${server.id}-${f.key}`}
              data-testid={`mcp-flag-${f.key}`}
            />
          </label>
        ))}
      </div>
      <button
        type="button"
        className="flex min-h-10 w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-b-xl border-t px-4 py-2 text-left text-[13px] outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
        aria-controls={`mcp-details-${server.id}`}
        aria-expanded={showDetails}
        data-testid="mcp-details"
        onClick={() => setExpanded(!showDetails)}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground motion-safe:transition-transform",
            showDetails && "rotate-90",
          )}
        />
        <span className="font-medium">
          {server.tools.length === 0
            ? "Connection details"
            : `${server.tools.length} ${server.tools.length === 1 ? "tool" : "tools"}`}
        </span>
        {writes > 0 ? <span className="text-muted-foreground">{writes} can change data</span> : null}
        {approvals > 0 ? (
          <span className="text-muted-foreground">{approvals} with approval rules</span>
        ) : null}
        {server.probedAt ? (
          <span className="ml-auto text-muted-foreground text-xs">
            Checked {relativeTime(server.probedAt)}
          </span>
        ) : null}
        <span className="sr-only"> for {server.name}</span>
      </button>
      <div id={`mcp-details-${server.id}`} hidden={!showDetails}>
        <div className="grid min-w-0 grid-cols-1 gap-2 px-4 pb-4">
          <p className="flex min-w-0 flex-wrap items-baseline gap-1.5 text-muted-foreground text-xs">
            <span className="shrink-0">{transport}</span>
            {server.url || server.sandboxServer ? (
              <>
                <span aria-hidden>·</span>
                <span
                  className="min-w-0 font-mono [overflow-wrap:anywhere]"
                  title={server.url ?? server.sandboxServer ?? undefined}
                >
                  {server.url ?? server.sandboxServer}
                </span>
              </>
            ) : null}
          </p>
          {perMember && preRegistered ? (
            <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">
              Client: pre-registered ({hostOf(preRegistered.issuer)})
            </p>
          ) : null}
          {server.authMode === "per_member_secret" && server.memberHeaderName ? (
            <ul className="flex flex-wrap gap-1.5" aria-label="Member key header">
              <li
                className="inline-flex max-w-full flex-wrap items-center gap-1.5 text-xs [overflow-wrap:anywhere]"
                data-testid="mcp-member-header-chip"
              >
                <KeyRound className="size-3 text-muted-foreground" aria-hidden />
                <span className="font-mono">{server.memberHeaderName}</span>
                <span className="text-muted-foreground">· each member's key</span>
              </li>
            </ul>
          ) : null}
          {!proxied && server.headers.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5" aria-label="Headers">
              {server.headers.map((h) => (
                <li
                  key={h.name}
                  className="inline-flex max-w-full flex-wrap items-center gap-1.5 text-xs [overflow-wrap:anywhere]"
                  data-testid="mcp-header"
                >
                  <KeyRound className="size-3 text-muted-foreground" aria-hidden />
                  <span className="font-mono">{h.name}</span>
                  <span className="text-muted-foreground">• set</span>
                </li>
              ))}
            </ul>
          ) : null}
          {server.tools.length > 0 ? (
            showDetails ? (
              <McpToolRows source={server.name} tools={server.tools} approvalMode={approvalMode} />
            ) : null
          ) : perMember ? (
            <McpToolsEmpty>Tools appear after the first member connects.</McpToolsEmpty>
          ) : null}
        </div>
      </div>

      <Dialog
        open={confirmDelete}
        onOpenChange={(o) => {
          setConfirmDelete(o);
          if (!o) {
            setDeleteCount(null);
            setOrgConnectedOnDelete(false);
          }
        }}
      >
        <DialogContent
          data-testid="mcp-delete-dialog"
          data-members={members}
          data-org-connection={orgConnected || undefined}
          initialFocus={confirmsConnections ? cancelDeleteRef : undefined}
        >
          <DialogHeader>
            <DialogTitle>Delete {server.name}?</DialogTitle>
            <DialogDescription>
              Its tools are removed from every bot and its stored credentials are deleted.{" "}
              {members > 0
                ? `${members === 1 ? "1 member is" : `${members} members are`} connected; their sign-ins and keys are deleted too. `
                : ""}
              {orgConnected ? `${orgDeleteSentence(server.name)} ` : ""}
              This can't be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              ref={cancelDeleteRef}
              variant="outline"
              onClick={() => setConfirmDelete(false)}
              className={TOUCH}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={onDelete}
              disabled={remove.isPending}
              className={TOUCH}
              data-testid="mcp-delete-confirm"
            >
              {remove.isPending ? <Spinner /> : <Trash2 />}
              {members > 0
                ? `Delete and disconnect ${members}`
                : orgConnected
                  ? "Delete and disconnect"
                  : "Delete server"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </article>
  );
}
