"use client";

import {
  ConnectorSheet,
  isAgentCardRoute,
  type MemberAccountShare,
  type MemberConnector,
  type MemberHostedAccount,
} from "@ocw/contracts";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  ExternalLink,
  Info,
  Lock,
  MoreHorizontal,
  Plug,
  Plus,
  ShieldCheck,
  TriangleAlert,
  Unplug,
  Users,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useIsDesktop } from "@/hooks/use-media-query";
import { api, errorMessage, isApiError } from "@/lib/api";
import { useDms } from "@/lib/chat-queries";
import { getRuntimeConfig } from "@/lib/config";
import {
  type ConnectorDisplayStatus,
  type ConnectorView,
  connectionDate,
  connectorErrorSentence,
  connectorView,
  conversationLabel,
  withdrawalView,
} from "@/lib/connections-format";
import { useInstalledConnectorSignIn } from "@/lib/connector-installed-signin";
import {
  type PendingShare,
  rememberConnectReturn,
  rememberPendingShare,
  selectedShareAccount,
  takeConnectReturn,
  takePendingShare,
  useConnect,
  useConnectors,
  useCreateShare,
  useDisconnect,
  useRetryHostedTools,
  useRevokeShare,
  useSharePreview,
  useShares,
} from "@/lib/connector-queries";
import { useConnectorSheet } from "@/lib/connector-sheet-queries";
import { useDesktop } from "@/lib/desktop";
import { useVaultItem } from "@/lib/keychain-queries";
import { useCan } from "@/lib/permissions";
import { useMyProposals } from "@/lib/proposal-queries";
import { cn } from "@/lib/utils";
import { ConnectSecretDialog } from "./connect-secret-dialog";
import { MyProposals } from "./my-proposals";
import { ProposeConnectorDialog } from "./propose-connector-dialog";
import { SharedUseDialog, type ShareRequest } from "./shared-use-dialog";

/** 44 px touch targets below `md` (UI-SPEC: every control at 390). */
const TOUCH = "max-md:h-11";

const PILL: Record<ConnectorDisplayStatus, { icon: typeof CircleCheck; className: string }> = {
  not_connected: { icon: CircleDashed, className: "text-muted-foreground" },
  unavailable: { icon: CircleDashed, className: "text-muted-foreground" },
  connected: {
    icon: CircleCheck,
    className: "text-emerald-800 dark:text-emerald-300",
  },
  needs_reconnect: {
    icon: CircleAlert,
    className: "text-amber-800 dark:text-amber-300",
  },
  revoked: { icon: CircleX, className: "text-red-800 dark:text-red-300" },
};

/** What the page shows after coming back from a provider, a failed start or a share link: inline, read on arrival. */
type Banner =
  | { kind: "success"; serverId: string; back: string | null }
  | { kind: "error"; code: string; serverId: string | null }
  | { kind: "notice"; tone: "info" | "error"; text: string };

/** Query parameters that describe a one-time arrival, removed from the URL once read. */
const ARRIVAL_PARAMS = ["connected", "error", "connect", "proposals"] as const;
const SHARE_PARAMS = ["share", "key", "connector", "account"] as const;

/**
 * Where an arrival points (07.26 R17): `?connector=<id>` highlights that row unless it came back from a sign-in
 * (`?connected=` / `?error=`) or with a share link (`?share=`), as before; `?proposals=1` (a proposal notice's link)
 * scrolls to My proposals.
 */
export function connectionsArrivalTargets(params: { get(name: string): string | null }): {
  highlight: string | null;
  proposals: boolean;
} {
  const connector = params.get("connector");
  const highlight =
    connector && !params.get("connected") && !params.get("error") && !params.get("share") ? connector : null;
  return { highlight, proposals: params.get("proposals") === "1" };
}

const sameConnector = (c: MemberConnector, ref: string) => c.serverId === ref || c.safeName === ref;

type DisconnectTarget = (MemberConnector | MemberHostedAccount) & { accountIds: string[] };

function RetryHostedTools({ account }: { account: MemberHostedAccount }) {
  const retry = useRetryHostedTools(account.serverId, account.id);
  return (
    <div className="mt-2 grid justify-items-start gap-1">
      <p role={retry.isError ? "alert" : "status"} className="text-muted-foreground text-xs">
        {retry.isSuccess
          ? "Tools loaded."
          : retry.isError
            ? "Tools still couldn't load. Try again later."
            : "Your account is connected, but its tools couldn't load."}
      </p>
      {!retry.isSuccess ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto max-w-full whitespace-normal px-0 text-left max-lg:min-h-11"
          data-testid={`connector-retry-tools-${account.id}`}
          aria-label={`Retry loading tools for ${account.name} (${account.label})`}
          disabled={retry.isPending}
          onClick={() => retry.mutate()}
        >
          {retry.isPending ? "Loading tools…" : "Retry loading tools"}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Settings › Connections (07.4-13; D-01, D-03, CONN-01, CONN-03; UI-SPEC § 2, R1, R2, R7, R8, R10). Every per-member
 * connector the member may connect, one row each in exactly one state of the spec's table; connecting goes through the
 * provider's own sign-in (a full-page redirect, never a popup; in the desktop app, the system browser) and comes back
 * with `?connected=` or `?error=`. `?connector=` highlights a row, `?share=` asks before allowing an account or a key
 * in one conversation, and the allowed conversations are listed with an immediate Revoke.
 */
export function ConnectionsSettings() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const q = useConnectors();
  const shares = useShares();
  const dms = useDms();
  const connect = useConnect();
  const disconnect = useDisconnect();
  const createShare = useCreateShare();
  const revokeShare = useRevokeShare();
  const wide = useIsDesktop();
  const desktopApp = useDesktop();
  // ADR-0116: the installed workspace finishes the sign-in itself (the system browser, then the API's completion),
  // so it never needs the browser hand-off of a plain desktop window.
  const installedApp = !!getRuntimeConfig().workspace;
  const canManageServers = useCan("mcp.manage");
  const [banner, setBanner] = useState<Banner | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [keyDialog, setKeyDialog] = useState<{ connector: MemberConnector; mode: "add" | "replace" } | null>(
    null,
  );
  const [toDisconnect, setToDisconnect] = useState<DisconnectTarget | null>(null);
  const [highlightRef, setHighlightRef] = useState<string | null>(null);
  const [highlightShare, setHighlightShare] = useState<string | null>(null);
  const [share, setShare] = useState<PendingShare | null>(null);
  const [autoConnect, setAutoConnect] = useState<string | null>(null);
  const [search = "", setSearch] = useState<string>();
  const [toProposals, setToProposals] = useState(false);
  // The installed sign-in's end shows the same banners a browser return shows.
  const signIn = useInstalledConnectorSignIn((end) => {
    if (end.kind === "connected") {
      setBanner({ kind: "success", serverId: end.serverId, back: takeConnectReturn(end.serverId) });
      const pending = takePendingShare();
      if (pending) setShare(pending);
    } else {
      setBanner({ kind: "error", code: end.code, serverId: end.subject ?? null });
      takePendingShare();
    }
  });
  const waitingFor = signIn.state.kind === "waiting" ? (signIn.state.subject ?? null) : null;
  /** A chat route to come back to (`?return=`), only when it is an internal app route (T-07.4-13-04). */
  const returnParam = params.get("return");
  const returnRoute = returnParam && isAgentCardRoute(returnParam) ? returnParam : null;

  const replaceParams = (drop: readonly string[]) => {
    const rest = new URLSearchParams(window.location.search);
    for (const p of drop) rest.delete(p);
    const qs = rest.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };

  // One-time arrival. `?connected=<id>` / `?error=<code>[&connector=<id>]` become the banner (a share link that waited
  // for the connect reopens), `?connect=<id>` starts the flow once (desktop hand-off), `?connector=` highlights a row
  // and `?share=` asks before allowing. The one-time parameters then leave the URL, so a reload repeats none of them.
  const arrival = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once per page load by design
  useEffect(() => {
    if (arrival.current) return;
    arrival.current = true;
    const connected = params.get("connected");
    const error = params.get("error");
    const targets = connectionsArrivalTargets(params);
    const drop: string[] = [];
    if (connected) {
      setBanner({ kind: "success", serverId: connected, back: takeConnectReturn(connected) });
      const pending = takePendingShare();
      if (pending) setShare(pending);
    } else if (error) {
      setBanner({ kind: "error", code: error, serverId: params.get("connector") });
      takePendingShare();
      drop.push("connector");
    } else if (targets.highlight) {
      setHighlightRef(targets.highlight);
    }
    if (targets.proposals) setToProposals(true);
    if (params.get("connect")) setAutoConnect(params.get("connect"));
    const shareParam = params.get("share");
    if (shareParam && !connected) {
      const account = params.get("account");
      setShare({
        share: shareParam,
        connector: params.get("connector"),
        key: params.get("key"),
        ...(account === null ? {} : { account }),
      });
    }
    for (const p of ARRIVAL_PARAMS) if (params.get(p) !== null) drop.push(p);
    if (drop.length > 0) replaceParams(drop);
  }, []);

  // A link inside this page (My proposals' Connect on an approved proposal) changes `?connector=` without a new page
  // load: the row it names is highlighted the same way.
  const connectorParam = params.get("connector");
  const lastConnectorParam = useRef(connectorParam);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of ?connector= after the arrival counts
  useEffect(() => {
    if (connectorParam === lastConnectorParam.current) return;
    lastConnectorParam.current = connectorParam;
    const { highlight } = connectionsArrivalTargets(params);
    if (highlight) {
      setSearch("");
      setHighlightRef(highlight);
    }
  }, [connectorParam]);

  const connectors = [...(q.data?.connectors ?? [])].sort(
    (a, b) => Number(a.usable === false) - Number(b.usable === false),
  );
  const oauth = q.data?.oauth ?? { oauthAvailable: false };
  const hostedAccounts = q.data?.hostedAccounts ?? [];
  /**
   * Connecting is denied (Bots off, or a `connector.connect` deny rule; WINDOWS #196): the API lists only the member's
   * own connections, and each row offers Disconnect only, as the API always allows withdrawal.
   */
  const withdrawOnly = q.data?.canConnect === false;
  const viewOf = (c: MemberConnector) => {
    const view = connectorView(c, oauth);
    if (withdrawOnly || c.api) {
      const management = withdrawalView(view);
      if (c.api && c.status !== "connected" && !withdrawOnly && view.status !== "unavailable")
        management.meta = `Ask your agent to connect ${c.name} in chat.`;
      return management;
    }
    return view;
  };
  const activeShares = shares.data?.shares ?? [];
  const nameOf = (serverId: string | null) =>
    connectors.find((c) => c.serverId === serverId)?.name ??
    hostedAccounts.find((a) => a.serverId === serverId)?.name ??
    "the connector";
  const labelOf = (conversationId: string, apiName: string | null) =>
    conversationLabel(conversationId, apiName, dms.data?.dms);

  async function startConnect(c: MemberConnector) {
    if (c.api) return;
    setOpening(c.serverId);
    rememberConnectReturn(c.serverId, returnRoute);
    try {
      // The installed app sends main's loopback with the start and waits for the release; elsewhere the page goes
      // to the provider.
      const how = await signIn.start(
        (loopback) => connect.mutateAsync({ serverId: c.serverId, loopback }),
        c.serverId,
      );
      if (how === "installed") {
        setOpening(null);
        setBanner(null);
      }
    } catch (err) {
      setOpening(null);
      setBanner({ kind: "error", code: isApiError(err) ? err.code : "unknown", serverId: c.serverId });
    }
  }

  // `?connect=<id>` (the desktop app's hand-off target): starts the flow once per page load, never in the desktop app.
  const autoStarted = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: startConnect is stable for this purpose
  useEffect(() => {
    if (!autoConnect || autoStarted.current || !q.data || desktopApp || withdrawOnly) return;
    autoStarted.current = true;
    const c = connectors.find((x) => sameConnector(x, autoConnect));
    if (c?.authMode !== "per_member_oauth") return;
    if (connectorView(c, oauth).primary?.disabled) return;
    void startConnect(c);
  }, [autoConnect, q.data, desktopApp]);

  // `?connector=`: the row scrolls into view and its primary action takes the focus; the ring stays until the first
  // pointer or key interaction (no pulse: reduced motion is respected by construction).
  const highlighted = highlightRef
    ? connectors.find((c) => sameConnector(c, highlightRef))?.serverId
    : undefined;
  useEffect(() => {
    if (!highlighted) return;
    const row = document.querySelector<HTMLElement>(`[data-testid="connector-row-${highlighted}"]`);
    row?.scrollIntoView({ block: "center", behavior: "auto" });
    // The details link comes first in the DOM. Prefer an enabled action on arrival.
    const action =
      row?.querySelector<HTMLElement>("[data-primary]:not(:disabled)") ??
      row?.querySelector<HTMLButtonElement>("button:enabled") ??
      row?.querySelector<HTMLAnchorElement>("a[href]");
    action?.focus({ preventScroll: true });
    const clear = () => setHighlightRef(null);
    const t = window.setTimeout(() => {
      window.addEventListener("pointerdown", clear, { once: true });
      window.addEventListener("keydown", clear, { once: true });
    }, 0);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("pointerdown", clear);
      window.removeEventListener("keydown", clear);
    };
  }, [highlighted]);

  // ---- the share link (R7): resolve the resource, then the readers, then ask
  const shareConnector = share?.connector
    ? connectors.find((c) => sameConnector(c, share.connector ?? ""))
    : null;
  const accountId = share?.account;
  const sheet = useConnectorSheet(
    accountId !== undefined && !share?.key && shareConnector ? shareConnector.serverId : "",
  );
  const account =
    accountId !== undefined && shareConnector
      ? selectedShareAccount(shareConnector.serverId, accountId, sheet.data)
      : undefined;
  const vaultItem = useVaultItem(share?.key ?? null);
  const preview = useSharePreview(share && !share.key && !share.connector ? null : (share?.share ?? null));
  const closeShare = () => {
    setShare(null);
    replaceParams(SHARE_PARAMS);
  };
  let request: ShareRequest | null = null;
  if (share && q.data && shares.data) {
    if (accountId === undefined && share.key && vaultItem.data && vaultItem.data.scope === "personal") {
      request = {
        conversationId: share.share,
        resourceKind: "vault_item",
        resourceId: vaultItem.data.id,
        resourceName: vaultItem.data.name,
        connected: true,
      };
    } else if (
      !share.key &&
      shareConnector &&
      (accountId === undefined || (account?.status === "connected" && !sheet.isError))
    ) {
      request = {
        conversationId: share.share,
        resourceKind: "connector",
        resourceId: account?.id ?? shareConnector.defaultAccountId ?? shareConnector.serverId,
        resourceName: account
          ? `${shareConnector.name} (${account.label})`
          : shareConnector.accountCount && shareConnector.accountCount > 1
            ? shareConnector.name + " (default account)"
            : shareConnector.name,
        connected: (account?.status ?? shareConnector.status) === "connected",
      };
    }
  }
  const shareConversation = request
    ? labelOf(request.conversationId, preview.data?.conversationName ?? null)
    : "";
  const existing = request
    ? activeShares.find(
        (s) => s.conversationId === request?.conversationId && s.resourceId === request.resourceId,
      )
    : undefined;
  // Unknown ids are ignored silently; an unreadable conversation and an existing share are said once, without a dialog.
  const shareSettled = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: closeShare and labelOf read current state
  useEffect(() => {
    if (!share || !q.data || !shares.data) return;
    const id = JSON.stringify([share.share, share.connector, share.key, share.account]);
    if (shareSettled.current === id) return;
    if (withdrawOnly) {
      shareSettled.current = id;
      setBanner({
        kind: "notice",
        tone: "info",
        text: "Connecting accounts is turned off for you, so nothing can be allowed in a conversation.",
      });
      closeShare();
      return;
    }
    if (share.account !== undefined && shareConnector && !share.key && sheet.isPending) return;
    const unknownResource =
      share.account !== undefined
        ? !!share.key || sheet.isError || account?.status !== "connected"
        : share.key
          ? vaultItem.isError
          : !shareConnector;
    if (unknownResource || (!share.key && !share.connector)) {
      shareSettled.current = id;
      closeShare();
      return;
    }
    if (shareConnector?.api && !share.key && !account && shareConnector.status !== "connected") {
      shareSettled.current = id;
      setBanner({
        kind: "notice",
        tone: "info",
        text: `Ask your agent to connect ${shareConnector.name} in chat before sharing it.`,
      });
      closeShare();
      return;
    }
    if (preview.isError) {
      shareSettled.current = id;
      setBanner({ kind: "notice", tone: "error", text: "That conversation isn't available to you." });
      closeShare();
      return;
    }
    if (existing && preview.data) {
      shareSettled.current = id;
      setBanner({
        kind: "notice",
        tone: "info",
        text: `${existing.resourceName} is already allowed in ${labelOf(existing.conversationId, existing.conversationName)}.`,
      });
      setHighlightShare(existing.id);
      closeShare();
    }
  }, [
    share,
    q.data,
    shares.data,
    vaultItem.isError,
    account?.status,
    sheet.isPending,
    sheet.isError,
    shareConnector,
    preview.isError,
    preview.data,
    existing,
    withdrawOnly,
  ]);
  const dialogRequest =
    request && (request.connected || !shareConnector?.api) && !existing && !preview.isError && !withdrawOnly
      ? request
      : null;

  async function confirmShare() {
    if (!dialogRequest) return;
    const conversation = shareConversation;
    try {
      const created = await createShare.mutateAsync({
        conversationId: dialogRequest.conversationId,
        resourceKind: dialogRequest.resourceKind,
        resourceId: dialogRequest.resourceId,
      });
      toast.success(`${dialogRequest.resourceName} allowed in ${conversation}`);
      setHighlightShare(created.id);
      closeShare();
    } catch (err) {
      if (isApiError(err, 409)) {
        setBanner({
          kind: "notice",
          tone: "info",
          text: `${dialogRequest.resourceName} is already allowed in ${conversation}.`,
        });
        closeShare();
      } else if (isApiError(err, 404)) {
        setBanner({ kind: "notice", tone: "error", text: "That conversation isn't available to you." });
        closeShare();
      } else {
        toast.error(errorMessage(err));
      }
    }
  }

  function connectThenShare() {
    if (!share || !shareConnector || shareConnector.api) return;
    rememberPendingShare(share);
    setShare(null);
    if (shareConnector.authMode === "per_member_secret") {
      setKeyDialog({ connector: shareConnector, mode: "add" });
      return;
    }
    void startConnect(shareConnector);
  }

  async function askToDisconnect(c: MemberConnector) {
    // Only the unavailable row offers to remove every account. Resolve the ids before asking.
    if (c.usable !== false && c.defaultAccountId) {
      setToDisconnect({ ...c, accountIds: [c.defaultAccountId] });
      return;
    }
    try {
      const sheet = await api.get("/api/v1/connectors/" + c.serverId, { schema: ConnectorSheet });
      if (sheet.usable !== (c.usable !== false) || !sheet.accounts.length) {
        await q.refetch();
        return;
      }
      const accountIds = sheet.accounts.filter((a) => !sheet.usable || a.isDefault).map((a) => a.id);
      if (accountIds.length) setToDisconnect({ ...c, accountIds, accountCount: sheet.accounts.length });
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function confirmDisconnect() {
    if (!toDisconnect) return;
    try {
      await disconnect.mutateAsync(toDisconnect);
      toast.success(
        `${toDisconnect.name}${"label" in toDisconnect ? ` (${toDisconnect.label})` : ""} disconnected`,
      );
      setToDisconnect(null);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function revoke(s: MemberAccountShare) {
    const conversation = labelOf(s.conversationId, s.conversationName);
    try {
      await revokeShare.mutateAsync(s.id);
      toast.success(`${s.resourceName} is no longer used in ${conversation}.`);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  const httpsNotice =
    q.data && !oauth.oauthAvailable && connectors.some((c) => c.authMode === "per_member_oauth");

  const total = connectors.length + hostedAccounts.length;
  const showSearch = total >= 8 || !!search;
  const query = search.trim().toLowerCase();
  const accounts = hostedAccounts.filter((account) =>
    [account.name, account.label].some((name) => name.toLowerCase().includes(query)),
  );
  const services = connectors.filter((c) =>
    [c.name, c.accountLabel].some((name) => name?.toLowerCase().includes(query)),
  );
  const count = accounts.length + services.length;
  let list: ReactNode;
  if (q.isPending) {
    list = (
      <div className="divide-y divide-border/70" aria-busy>
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex h-[72px] items-center gap-3 px-4 sm:px-5">
            <Skeleton className="size-9 rounded-lg motion-reduce:animate-none" />
            <div className="grid flex-1 gap-2">
              <Skeleton className="h-3.5 w-40 motion-reduce:animate-none" />
              <Skeleton className="h-3 w-64 max-w-full motion-reduce:animate-none" />
            </div>
          </div>
        ))}
      </div>
    );
  } else if (q.isError) {
    list = (
      <div className="rounded-xl border bg-card">
        {isApiError(q.error) && !q.error.isNetwork ? (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center text-sm" role="alert">
            <p>Couldn't load your connections.</p>
            <Button variant="outline" size="sm" onClick={() => q.refetch()} className={TOUCH}>
              Try again
            </Button>
          </div>
        ) : (
          <ServerUnreachable onRetry={() => q.refetch()} retrying={q.isFetching} />
        )}
      </div>
    );
  } else if (connectors.length === 0 && hostedAccounts.length === 0) {
    list = (
      <div
        className="flex flex-col items-center gap-3 rounded-2xl border border-dashed px-6 py-12 text-center"
        data-testid="connections-empty"
      >
        <span className="flex size-11 items-center justify-center rounded-xl border bg-muted/50">
          <Plug className="size-5 text-muted-foreground" aria-hidden />
        </span>
        {withdrawOnly ? (
          <p className="font-medium text-sm">No connected accounts</p>
        ) : (
          <div>
            <p className="font-medium text-sm">No accounts to connect yet</p>
            <p className="mt-0.5 text-muted-foreground text-sm">
              When an admin adds a connector that uses your own account, it shows up here.
            </p>
          </div>
        )}
        {canManageServers && !withdrawOnly ? (
          <Link
            href="/settings/mcp-servers"
            className="inline-flex min-h-11 items-center font-medium text-primary text-sm hover:underline md:min-h-0"
          >
            Add one in MCP servers
          </Link>
        ) : null}
      </div>
    );
  } else {
    list = (
      <ul aria-label="Your accounts" className="divide-y divide-border/70" data-testid="connections-list">
        {accounts.map((account) => (
          <li key={account.id} className="flex min-w-0 items-center gap-3 px-4 py-3 sm:px-5">
            <span
              aria-hidden
              className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted/60 text-muted-foreground"
            >
              <Plug className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="wrap-anywhere font-semibold text-sm">{account.name}</div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                <ConnectorPill
                  serverId={account.id}
                  view={{
                    status: account.status,
                    pill: account.status === "connected" ? "Connected" : "Needs reconnect",
                  }}
                />
                <span className="wrap-anywhere text-muted-foreground text-xs">{account.label}</span>
              </div>
              {!withdrawOnly && account.status === "connected" && account.retryProbe ? (
                <RetryHostedTools account={account} />
              ) : null}
            </div>
            <Button
              variant="ghost"
              size="sm"
              className={TOUCH}
              aria-label={`Disconnect ${account.name} (${account.label})`}
              data-testid={`connector-disconnect-${account.id}`}
              onClick={() => setToDisconnect({ ...account, accountIds: [account.id] })}
            >
              Disconnect
            </Button>
          </li>
        ))}
        {services.map((c) => (
          <ConnectorRow
            key={c.serverId}
            connector={c}
            view={viewOf(c)}
            wide={wide}
            desktopApp={desktopApp !== null && !installedApp}
            opening={opening === c.serverId}
            waiting={waitingFor === c.serverId}
            onCancel={() => signIn.cancel()}
            highlighted={highlighted === c.serverId}
            onPrimary={() => {
              const v = viewOf(c);
              if (v.primary?.kind === "key") setKeyDialog({ connector: c, mode: "add" });
              else void startConnect(c);
            }}
            onReplace={() => setKeyDialog({ connector: c, mode: "replace" })}
            onDisconnect={() => void askToDisconnect(c)}
          />
        ))}
      </ul>
    );
  }

  const disconnectShares = toDisconnect
    ? activeShares.filter(
        (s) => s.resourceKind === "connector" && toDisconnect.accountIds.includes(s.resourceId),
      )
    : [];

  return (
    <div className="mx-auto grid w-full max-w-3xl gap-10 px-4 py-6 sm:px-6 sm:py-8">
      {banner ? (
        <ReturnBanner
          banner={
            banner.kind === "error" && connectors.some((c) => c.api && c.serverId === banner.serverId)
              ? {
                  kind: "notice",
                  tone: "error",
                  text: `Couldn't connect ${nameOf(banner.serverId)}. Ask your agent to reconnect it in chat.`,
                }
              : banner
          }
          name={banner.kind === "notice" ? "" : nameOf(banner.serverId)}
          onDismiss={() => setBanner(null)}
          onRetry={() => {
            const c = banner.kind === "error" ? connectors.find((x) => x.serverId === banner.serverId) : null;
            setBanner(null);
            if (c) void startConnect(c);
          }}
          onBack={(route) => router.push(route)}
        />
      ) : null}

      <section className="grid gap-3" aria-labelledby="connections-accounts-heading">
        <div>
          <h2 id="connections-accounts-heading" className="font-semibold text-[15px] tracking-tight">
            Your accounts
          </h2>
          <p className="mt-0.5 text-muted-foreground text-sm">
            Bots use these accounts in your private chats. You choose which other conversations can use them.
          </p>
        </div>
        {withdrawOnly ? (
          <p
            role="note"
            className="flex items-start gap-2.5 rounded-xl border bg-muted/40 px-4 py-3 text-sm"
            data-testid="connections-withdraw-only"
          >
            <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>
              Connecting accounts is turned off for you. You can still disconnect the accounts you connected
              and revoke where you allowed them.
            </span>
          </p>
        ) : null}
        {httpsNotice && !withdrawOnly ? (
          <p
            role="note"
            className="flex items-start gap-2.5 rounded-xl border border-warning/30 bg-warning/8 px-4 py-3 text-sm"
            data-testid="connections-https-required"
          >
            <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
            <span>
              Signing in to connectors needs HTTPS on this workspace. Ask an admin to set it up. Key
              connectors still work.
            </span>
          </p>
        ) : null}
        {showSearch && q.isSuccess ? (
          <div>
            <Input
              type="search"
              aria-label="Search connections"
              placeholder="Search by service or account"
              className="placeholder:text-muted-foreground max-lg:h-11 max-lg:text-base"
              value={search}
              onChange={(event) => setSearch(event.currentTarget.value)}
            />
            <p role="status" className="mt-2 text-muted-foreground text-xs empty:mt-0">
              {query
                ? count
                  ? `${count} of ${total} connections`
                  : "No matching connections. Try another name."
                : null}
            </p>
          </div>
        ) : null}
        {query && q.isSuccess && !count ? null : list}
      </section>

      {activeShares.length > 0 ? (
        <section className="grid gap-3" aria-labelledby="connections-shares-heading">
          <div>
            <h2 id="connections-shares-heading" className="font-semibold text-[15px] tracking-tight">
              Allowed in shared conversations
            </h2>
            <p className="mt-0.5 text-muted-foreground text-sm">
              Bots there can act with your account when you ask. Revoke any time.
            </p>
          </div>
          <ul
            aria-label="Allowed in shared conversations"
            className="divide-y divide-border/70"
            data-testid="shares-list"
          >
            {activeShares.map((s) => (
              <ShareRow
                key={s.id}
                share={s}
                conversation={labelOf(s.conversationId, s.conversationName)}
                highlighted={highlightShare === s.id}
                pending={revokeShare.isPending && revokeShare.variables === s.id}
                onRevoke={() => void revoke(s)}
              />
            ))}
          </ul>
        </section>
      ) : null}

      <p className="-mt-7 flex items-start gap-1.5 text-muted-foreground text-xs">
        <ShieldCheck className="mt-px size-3.5 shrink-0" aria-hidden />
        Sign-ins and keys are encrypted on the server, never shown again and never given to bots. Every use is
        audited.
      </p>

      {q.data && !withdrawOnly ? <MissingService scrollOnArrival={toProposals} /> : null}

      <ConnectSecretDialog
        connector={keyDialog?.connector ?? null}
        mode={keyDialog?.mode ?? "add"}
        onOpenChange={(o) => {
          if (o) return;
          setKeyDialog(null);
          // A share link that waited for this key reopens once the key is saved.
          const pending = takePendingShare();
          if (pending) setShare(pending);
        }}
      />

      <SharedUseDialog
        request={dialogRequest}
        conversation={shareConversation}
        preview={preview.data}
        pending={createShare.isPending || (dialogRequest !== null && opening === dialogRequest.resourceId)}
        onCancel={closeShare}
        onConfirm={() => void confirmShare()}
        onConnect={connectThenShare}
      />

      <DisconnectDialog
        connector={toDisconnect}
        shares={disconnectShares.map((s) => labelOf(s.conversationId, s.conversationName))}
        pending={disconnect.isPending}
        onCancel={() => setToDisconnect(null)}
        onConfirm={() => void confirmDisconnect()}
      />
    </div>
  );
}

/**
 * The block that asks whether a service is missing (07.26 D-27; UI-SPEC § 7.1, § 7.2): a member who may connect proposes an MCP server by its
 * address (the Propose dialog in URL mode) and follows it in My proposals below. The proposal just sent gets the focus
 * once its row exists; `?proposals=1` scrolls My proposals (or, with none, this block) into view once they have loaded.
 */
function MissingService({ scrollOnArrival }: { scrollOnArrival: boolean }) {
  const [propose, setPropose] = useState<"closed" | "open">("closed");
  // "" = no proposal to focus.
  const [focusId, setFocusId] = useState("");
  const mine = useMyProposals();

  const focused = useRef("");
  useEffect(() => {
    if (!focusId || focused.current === focusId || !mine.data) return;
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="my-proposal"]')).find(
      (el) => el.dataset.focus === "true" && el.dataset.proposal === focusId,
    );
    if (!row) return;
    focused.current = focusId;
    row.tabIndex = -1;
    row.scrollIntoView({ block: "nearest", behavior: "auto" });
    row.focus({ preventScroll: true });
  }, [focusId, mine.data]);

  const scrolled = useRef(false);
  useEffect(() => {
    if (!scrollOnArrival || scrolled.current || mine.isPending) return;
    scrolled.current = true;
    const list = document.getElementById("my-proposals");
    const target = list?.hasChildNodes() ? list : document.getElementById("connections-propose-heading");
    target?.scrollIntoView({ block: "start", behavior: "auto" });
  }, [scrollOnArrival, mine.isPending]);

  return (
    <section className="grid gap-3" aria-labelledby="connections-propose-heading">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h2 id="connections-propose-heading" className="font-semibold text-[15px] tracking-tight">
            Missing a service?
          </h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Propose an MCP server and an admin reviews it.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="w-full shrink-0 sm:w-auto max-lg:h-11"
          onClick={() => setPropose("open")}
          data-testid="propose-connector-button"
        >
          <Plus /> Propose a connector
        </Button>
      </div>
      <div id="my-proposals" className="scroll-mt-4 empty:hidden">
        <MyProposals focusId={focusId || null} />
      </div>
      <ProposeConnectorDialog
        open={propose === "open"}
        onOpenChange={(open) => setPropose(open ? "open" : "closed")}
        mode={{ kind: "url" }}
        onSent={(proposal) => {
          setPropose("closed");
          setFocusId(proposal.id);
        }}
      />
    </section>
  );
}

/** Status pill (UI-SPEC § Color › Connection state): the text is always written out, colour only reinforces it. */
export function ConnectorPill({
  view,
  serverId,
}: {
  view: Pick<ConnectorView, "status" | "pill">;
  serverId: string;
}) {
  const p = PILL[view.status];
  const Icon = p.icon;
  return (
    <span
      className={cn("inline-flex min-h-5 items-center gap-1.5 font-medium text-xs", p.className)}
      data-testid={`connector-status-${serverId}`}
    >
      <Icon className="size-3.5" aria-hidden />
      {view.pill}
    </span>
  );
}

function primaryTestId(view: ConnectorView, serverId: string): string {
  return view.status === "needs_reconnect" || view.status === "revoked"
    ? `connector-reconnect-${serverId}`
    : `connector-connect-${serverId}`;
}

function ConnectorRow({
  connector: c,
  view,
  wide,
  desktopApp,
  opening,
  waiting = false,
  onCancel,
  highlighted,
  onPrimary,
  onReplace,
  onDisconnect,
}: {
  connector: MemberConnector;
  view: ConnectorView;
  wide: boolean;
  desktopApp: boolean;
  opening: boolean;
  /** ADR-0116: an installed sign-in for this row is open in the system browser. */
  waiting?: boolean;
  onCancel?: () => void;
  highlighted: boolean;
  onPrimary: () => void;
  onReplace: () => void;
  onDisconnect: () => void;
}) {
  const nameId = `connector-name-${c.serverId}`;
  const href = "/connectors/" + c.serverId;
  if (c.usable === false) {
    const count = c.accountCount ?? 1;
    return (
      <li
        className="flex min-w-0 items-center gap-3 px-4 py-3"
        data-testid={"connector-row-" + c.serverId}
        data-status="not_available"
      >
        <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted/60">
          <Lock className="size-4 text-muted-foreground" />
        </span>
        <div className="min-w-0 flex-1 text-muted-foreground">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              className="inline-flex min-w-11 max-w-full items-center break-all font-semibold text-sm hover:underline max-lg:min-h-11"
              href={href}
            >
              {c.name}
            </Link>
            <Badge variant="outline">Not available</Badge>
          </div>
          <p className="mt-1 text-xs">
            An admin changed who can use it. Your {count === 1 ? "account is" : count + " accounts are"} kept.
          </p>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                aria-label={"Actions for " + c.name}
                variant="ghost"
                size="icon-sm"
                className="max-lg:size-11"
              />
            }
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem className="max-lg:min-h-11" render={<Link href={href} />}>
              Open connector page
            </DropdownMenuItem>
            <DropdownMenuItem className="max-lg:min-h-11" variant="destructive" onClick={onDisconnect}>
              Remove accounts
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </li>
    );
  }
  // In the desktop app the provider's sign-in must run where the member is signed in to the web app: the system
  // browser (Pitfall 7). The link opens this page there, which starts the flow once (`?connect=`).
  const handOff = desktopApp && view.primary?.kind === "connect" && !view.primary.disabled;
  let primary: ReactNode = null;
  if (waiting) {
    primary = (
      <div
        className={cn("flex items-center gap-2", !wide && "w-full")}
        data-testid={`connector-waiting-${c.serverId}`}
      >
        <span
          role="status"
          className="inline-flex min-w-0 flex-1 items-center gap-2 text-muted-foreground text-sm"
        >
          <Spinner /> Waiting for your browser…
        </span>
        <Button
          variant="outline"
          size={wide ? "sm" : "default"}
          onClick={onCancel}
          data-testid={`connector-cancel-${c.serverId}`}
          className={cn(!wide && "h-11")}
        >
          Cancel
        </Button>
      </div>
    );
  } else if (view.primary && handOff) {
    primary = (
      <a
        href={`${window.location.origin}/settings/connections?connect=${c.serverId}`}
        target="_blank"
        rel="noopener noreferrer"
        data-primary
        data-testid={primaryTestId(view, c.serverId)}
        className={cn(buttonVariants({ size: wide ? "sm" : "default" }), !wide && "h-11 w-full")}
      >
        {view.primary.label === "Reconnect" ? "Reconnect in browser" : "Connect in browser"}
        <ExternalLink className="size-3.5" aria-hidden />
      </a>
    );
  } else if (view.primary) {
    primary = (
      <Button
        size={wide ? "sm" : "default"}
        onClick={onPrimary}
        disabled={view.primary.disabled || opening}
        data-primary
        data-testid={primaryTestId(view, c.serverId)}
        className={cn(!wide && "h-11 w-full")}
      >
        {opening ? (
          <>
            <Spinner /> Opening {c.name}…
          </>
        ) : (
          view.primary.label
        )}
      </Button>
    );
  }

  const secondary = wide ? (
    <>
      {view.secondary.includes("replace") ? (
        <Button
          variant="outline"
          size="sm"
          onClick={onReplace}
          data-testid={`connector-replace-${c.serverId}`}
        >
          Replace key
        </Button>
      ) : null}
      {view.secondary.includes("disconnect") ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={onDisconnect}
          data-testid={`connector-disconnect-${c.serverId}`}
        >
          Disconnect
        </Button>
      ) : null}
    </>
  ) : view.secondary.length > 0 ? (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="-my-1.5 -mr-2 size-11 shrink-0 text-muted-foreground"
            aria-label={`${c.name} actions`}
            data-testid={`connector-menu-${c.serverId}`}
          />
        }
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {view.secondary.includes("replace") ? (
          <DropdownMenuItem
            onClick={onReplace}
            className="min-h-11"
            data-testid={`connector-replace-${c.serverId}`}
          >
            Replace key
          </DropdownMenuItem>
        ) : null}
        {view.secondary.includes("disconnect") ? (
          <DropdownMenuItem
            onClick={onDisconnect}
            variant="destructive"
            className="min-h-11"
            data-testid={`connector-disconnect-${c.serverId}`}
          >
            <Unplug /> Disconnect
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  return (
    <li
      aria-labelledby={nameId}
      className={cn("px-4 py-3 sm:px-5", highlighted && "ring-2 ring-primary/60 ring-inset")}
      data-testid={`connector-row-${c.serverId}`}
      data-status={view.status}
      data-highlighted={highlighted || undefined}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground"
        >
          <Plug className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <Link
              id={nameId}
              className="inline-flex min-w-11 max-w-full items-center font-semibold text-sm hover:underline max-lg:min-h-11"
              data-testid="connector-page-link"
              href={href}
            >
              <span className="truncate">{c.name}</span>
            </Link>
            {c.accountCount && c.accountCount > 1 ? (
              <span className="shrink-0 text-muted-foreground text-xs">{c.accountCount} accounts</span>
            ) : null}
            <span className="shrink-0 text-muted-foreground text-xs">
              <span aria-hidden className="md:hidden">
                ·{" "}
              </span>
              {view.modeLabel}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
            <ConnectorPill view={view} serverId={c.serverId} />
            <span
              className="wrap-anywhere text-muted-foreground text-xs"
              data-testid={`connector-meta-${c.serverId}`}
            >
              {view.meta}
            </span>
          </div>
          {handOff ? (
            <p
              className="mt-1 text-muted-foreground text-xs"
              data-testid={`connector-desktop-hint-${c.serverId}`}
            >
              Opens your browser, where you're signed in to Tandem.
            </p>
          ) : null}
        </div>
        {wide ? (
          primary || secondary ? (
            <div className="flex shrink-0 items-center gap-2">
              {secondary}
              {primary}
            </div>
          ) : null
        ) : (
          secondary
        )}
      </div>
      {!wide && primary ? <div className="mt-3">{primary}</div> : null}
    </li>
  );
}

function ShareRow({
  share: s,
  conversation,
  highlighted,
  pending,
  onRevoke,
}: {
  share: MemberAccountShare;
  conversation: string;
  highlighted: boolean;
  pending: boolean;
  onRevoke: () => void;
}) {
  const readers = s.readersAtGrant === 1 ? "1 person could read" : `${s.readersAtGrant} people could read`;
  return (
    <li
      className={cn(
        "flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:px-5",
        highlighted && "ring-2 ring-primary/60 ring-inset",
      )}
      data-testid={`share-row-${s.id}`}
    >
      <div className="min-w-0 flex-1">
        <p className="font-semibold text-sm">
          {s.resourceName} in {conversation}
        </p>
        <p className="mt-0.5 flex items-center gap-1.5 text-muted-foreground text-xs">
          <Users className="size-3.5 shrink-0" aria-hidden />
          {readers} · allowed {connectionDate(s.grantedAt)}
        </p>
      </div>
      <Button
        variant="outline"
        size="sm"
        onClick={onRevoke}
        disabled={pending}
        className="h-11 w-full sm:h-8 sm:w-auto"
        data-testid={`share-revoke-${s.id}`}
        aria-label={`Revoke ${s.resourceName} in ${conversation}`}
      >
        {pending ? <Spinner /> : null}
        Revoke
      </Button>
    </li>
  );
}

/** Disconnect confirmation (UI-SPEC § 2): revokes at the provider, deletes locally, and ends the connector's shares. */
function DisconnectDialog({
  connector: c,
  shares,
  pending,
  onCancel,
  onConfirm,
}: {
  connector: DisconnectTarget | null;
  shares: string[];
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const hosted = c && "label" in c;
  const key = c && !hosted && c.authMode === "per_member_secret";
  const remove = c && !hosted && c.usable === false;
  const sharedIn =
    shares.length === 0
      ? null
      : shares.length === 1
        ? `It stops being used in ${shares[0]}.`
        : `It stops being used in ${shares[0]} and ${shares.length - 1} other ${
            shares.length === 2 ? "conversation" : "conversations"
          }.`;
  return (
    <Dialog open={c !== null} onOpenChange={(o) => !o && !pending && onCancel()}>
      <DialogContent data-testid="connections-disconnect-dialog" initialFocus={cancelRef}>
        {c ? (
          <>
            <DialogHeader>
              <span className="mb-1 flex size-10 items-center justify-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive shadow-xs">
                <Unplug className="size-5" strokeWidth={1.75} aria-hidden />
              </span>
              <DialogTitle>
                {hosted
                  ? `Disconnect ${c.name} (${c.label})?`
                  : remove
                    ? `Remove your ${c.name} accounts?`
                    : c.accountCount && c.accountCount > 1
                      ? `Disconnect your default ${c.name} account?`
                      : `Disconnect ${c.name}?`}
              </DialogTitle>
              <DialogDescription render={<div />} className="grid gap-2">
                <p>
                  {hosted
                    ? "This removes the account from your workspace. Bots and Work Zone will lose access through this connection."
                    : remove
                      ? `You can't use ${c.accountCount === 1 ? "this account" : "these " + c.accountCount + " accounts"} now. Removing them is permanent, even if an admin restores your access.`
                      : key
                        ? `Bots can no longer act with your ${c.name} account. Your key is deleted from this workspace.`
                        : `Bots can no longer act with your ${c.name} account. Your sign-in is revoked at ${c.name} and removed from this workspace.`}
                </p>
                {sharedIn ? <p data-testid="connections-disconnect-shares">{sharedIn}</p> : null}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                ref={cancelRef}
                variant="outline"
                onClick={onCancel}
                disabled={pending}
                className={TOUCH}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                onClick={onConfirm}
                disabled={pending}
                className={TOUCH}
                data-testid="connections-disconnect-confirm"
              >
                {pending ? <Spinner /> : null}
                {remove ? "Remove" : "Disconnect"}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Return banners (`connections-toast`): inline at the top of the page body so they are read on arrival (focused).
 * Success offers `Back to chat` only with a validated return route; errors are one fixed sentence per code, never the
 * provider's text (T-07.4-13-02); notices are the share link's outcomes.
 */
function ReturnBanner({
  banner,
  name,
  onDismiss,
  onRetry,
  onBack,
}: {
  banner: Banner;
  name: string;
  onDismiss: () => void;
  onRetry: () => void;
  onBack: (route: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const tone = banner.kind === "success" ? "success" : banner.kind === "error" ? "error" : banner.tone;
  const sentence = banner.kind === "error" ? connectorErrorSentence(banner.code, name) : null;
  const text =
    banner.kind === "success"
      ? `${name} connected. Ask your bot again.`
      : banner.kind === "error"
        ? sentence?.text
        : banner.text;
  const back = banner.kind === "success" && banner.back && isAgentCardRoute(banner.back) ? banner.back : null;
  const Icon = tone === "success" ? CircleCheck : tone === "error" ? CircleAlert : Info;
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role={tone === "error" ? "alert" : "status"}
      data-testid="connections-toast"
      data-kind={banner.kind === "notice" ? `notice-${banner.tone}` : banner.kind}
      className={cn(
        "flex flex-wrap items-start gap-x-3 gap-y-2 rounded-xl border px-4 py-3 outline-none",
        tone === "success" && "border-success/30 bg-success/8",
        tone === "error" && "border-destructive/30 bg-destructive/8",
        tone === "info" && "bg-muted/40",
      )}
    >
      <Icon
        className={cn(
          "mt-0.5 size-4 shrink-0",
          tone === "success" && "text-success",
          tone === "error" && "text-destructive",
          tone === "info" && "text-muted-foreground",
        )}
        aria-hidden
      />
      <p className="min-w-0 flex-1 text-sm" data-testid="connections-toast-text">
        {text}
      </p>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="-my-1 -mr-1 shrink-0 md:order-last max-md:-my-2.5 max-md:-mr-2.5 max-md:size-11"
      >
        <X />
      </Button>
      {back || sentence?.retry ? (
        <div className="flex w-full gap-2 md:w-auto max-md:pl-7">
          {back ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onBack(back)}
              className="h-11 flex-1 md:h-8 md:flex-none"
              data-testid="connections-back-to-chat"
            >
              Back to chat
            </Button>
          ) : null}
          {sentence?.retry ? (
            <Button
              variant="outline"
              size="sm"
              onClick={onRetry}
              className="h-11 flex-1 md:h-8 md:flex-none"
              data-testid="connections-try-again"
            >
              Try again
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
