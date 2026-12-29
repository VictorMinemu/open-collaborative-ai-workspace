"use client";

import {
  type BotConnectorSetup,
  type BotConnectorTestResponse,
  type CatalogTool,
  type ConnectorAuthMode,
  isOrgCredentialMode,
  isPerMemberMode,
  usesOAuthSignIn,
} from "@ocw/contracts";
import {
  ArrowUpRight,
  ChevronDown,
  CircleCheck,
  CircleX,
  Globe,
  KeyRound,
  Lock,
  RefreshCw,
  Stethoscope,
  Trash2,
  TriangleAlert,
  Unplug,
  Users,
} from "lucide-react";
import Link from "next/link";
import { type FormEvent, type ReactNode, useState } from "react";
import { toast } from "sonner";
import { shortToolName, ToolSourceBlock, toolGroupsOf } from "@/components/bots/tools-section";
import { secretHint } from "@/components/connectors/connect-secret-dialog";
import { McpToolsEmpty } from "@/components/mcp/mcp-tools-list";
import { ToolDisclosure } from "@/components/mcp/tool-disclosure";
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
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import {
  Dialog as PanelDialog,
  DialogBody as PanelDialogBody,
  DialogContent as PanelDialogContent,
  DialogDescription as PanelDialogDescription,
  DialogFooter as PanelDialogFooter,
  DialogHeader as PanelDialogHeader,
  DialogTitle as PanelDialogTitle,
} from "@/components/ui/panel-dialog";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useSheetSurface } from "@/components/work-zone/control-surface";
import { errorMessage, isApiError } from "@/lib/api";
import { canManageAny, useApprovalPolicyAccess } from "@/lib/approval-policy-queries";
import {
  useBotAccountMode,
  useBotConnectorConnect,
  useBotConnectorDisconnect,
  useBotConnectorSecret,
  useBotConnectorSetup,
  useBotConnectorTest,
} from "@/lib/bot-connector-queries";
import { useBotCapabilities } from "@/lib/capability-queries";
import { clockFormat } from "@/lib/clock";
import { useConnectors } from "@/lib/connector-queries";
import { useMcpServers } from "@/lib/mcp-queries";
import { useCan } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { ConnectorPreferences } from "./connector-preferences";

/**
 * The G3 guided sheet (07.26 D-29…D-33; UI-SPEC § 8): one MCP server for one bot. What the server is, which of its
 * tools the bot may use (the bot's Tools rows for this source, same switches and PATCH), the approval rules that apply,
 * whose account the bot acts with and a test. It renders only what `GET …/setup` and the capability view decided:
 * disabled choices carry the server's reason, and every act is a bot-account route that re-checks `bot.configure` and
 * `mcp.manage` (U-16). Nothing is optimistic; a live change never moves focus.
 */

/** 44 px touch targets below `lg` (UI-SPEC § 8 Phone). */
const TOUCH = "max-lg:h-11";
const OFFLINE = "You're offline. Try again when you're back online.";

/** The server states' words (mcp-servers-settings.tsx `STATUS`, copied: not exported). */
const STATUS: Record<
  BotConnectorSetup["server"]["status"],
  { label: string; variant: "success" | "warning" | "destructive" | "outline" }
> = {
  pending: { label: "Waiting for the runtime", variant: "outline" },
  probing: { label: "Probing", variant: "warning" },
  ready: { label: "Ready", variant: "success" },
  error: { label: "Error", variant: "destructive" },
};

/** The sign-in words (mcp-servers-settings.tsx `MODE_BADGE`, copied; organization headers named, § 8). */
const MODE_WORDS: Record<ConnectorAuthMode, string> = {
  provider_hosted: "Advanced connection (Composio)",
  inventory_public: "Verified public inventory",
  org_secret: "Organization headers",
  per_member_oauth: "Member sign-in",
  per_member_secret: "Member key",
  org_oauth: "Organization sign-in",
  org_client_credentials: "Client credentials",
};

/** The transports' labels (mcp-server-dialog.tsx `TRANSPORTS`). */
const TRANSPORT_WORDS: Record<BotConnectorSetup["server"]["transport"], string> = {
  "streamable-http": "Streamable HTTP",
  sse: "SSE (legacy)",
  "sandboxed-stdio": "Sandboxed stdio",
};

const timeFmt = clockFormat("en", { hour: "numeric", minute: "2-digit" });

function statusOf(server: BotConnectorSetup["server"]) {
  if (server.status === "pending" && isPerMemberMode(server.authMode)) {
    return { label: "Waiting for a member to connect", variant: "outline" } as const;
  }
  if (server.status === "pending" && isOrgCredentialMode(server.authMode)) {
    return { label: "Waiting for an admin to connect", variant: "outline" } as const;
  }
  return STATUS[server.status];
}

/** Rules name the server's logical tools; a `<server>__<tool>` name reads as the tool. */
const ruleName = (name: string) => {
  const i = name.indexOf("__");
  return i === -1 ? name : name.slice(i + 2);
};
const inRule = (list: readonly string[], t: CatalogTool) =>
  list.includes(t.tool) || list.includes(shortToolName(t));

/**
 * What choosing an account does, from the server's offer only (U-16): nothing when the choice is not offered (no
 * `bot.configure`, a blocked fixed account, an organization account) or already made; leaving a connected fixed account
 * asks first.
 */
export function accountChoiceOf(
  setup: Pick<BotConnectorSetup, "account" | "connection" | "canConfigure">,
  mode: "member" | "fixed",
): "none" | "put_fixed" | "put_member" | "confirm_switch" {
  const { account } = setup;
  if (!setup.canConfigure || account.mode === "organization" || account.mode === mode) return "none";
  if (account.blockedReason === "needs_bot_configure" || account.blockedReason === "org_credential_mode") {
    return "none";
  }
  if (mode === "fixed") return account.fixedAllowed ? "put_fixed" : "none";
  return setup.connection?.status === "connected" ? "confirm_switch" : "put_member";
}

function failure(err: unknown, sentence: string) {
  toast.error(isApiError(err) && err.isNetwork ? OFFLINE : sentence);
}

export function ConnectorSetupSheet({
  agentId,
  serverId,
  serverName,
  onOpenChange,
}: {
  agentId: string;
  /** The server to show; null keeps the sheet closed. */
  serverId: string | null;
  /** The server's name while its setup loads or fails (the source name the opener already shows). */
  serverName: string;
  onOpenChange: (open: boolean) => void;
}) {
  const phone = useSheetSurface();
  return (
    <Sheet open={serverId !== null} onOpenChange={onOpenChange}>
      <SheetContent
        side={phone ? "bottom" : "right"}
        className={cn("w-full max-w-full sm:w-[36rem]", phone && "h-dvh rounded-none")}
        data-testid="connector-setup-sheet"
      >
        {serverId ? (
          <SetupBody
            key={`${agentId}:${serverId}`}
            agentId={agentId}
            serverId={serverId}
            serverName={serverName}
            onDone={() => onOpenChange(false)}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function Footer({ onDone }: { onDone: () => void }) {
  return (
    <div className="flex justify-end border-t px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <Button onClick={onDone} data-testid="setup-done" className={cn("max-sm:w-full", TOUCH)}>
        Done
      </Button>
    </div>
  );
}

function Section({
  id,
  title,
  aside,
  children,
}: {
  id: string;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="@container grid min-w-0 gap-3" data-testid={id} aria-labelledby={`${id}-title`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id={`${id}-title`} className="min-w-0 wrap-anywhere font-semibold text-sm">
          {title}
        </h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

function SetupBody({
  agentId,
  serverId,
  serverName,
  onDone,
}: {
  agentId: string;
  serverId: string;
  serverName: string;
  onDone: () => void;
}) {
  const setup = useBotConnectorSetup(agentId, serverId);

  if (setup.data) return <Loaded setup={setup.data} onDone={onDone} />;

  const header = (
    <div className="border-b px-5 py-4 pr-14">
      <SheetTitle className="break-words font-semibold text-lg">{serverName || "MCP server"}</SheetTitle>
    </div>
  );
  if (setup.isError) {
    const removed = isApiError(setup.error, 404);
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {header}
        <div className="grid flex-1 content-start gap-3 px-5 py-5">
          <p className="text-muted-foreground text-sm" role="alert">
            {removed ? "This server was removed." : `Couldn't load ${serverName || "this server"}.`}
          </p>
          {removed ? null : (
            <Button variant="outline" className={cn("w-fit", TOUCH)} onClick={() => void setup.refetch()}>
              <RefreshCw aria-hidden /> Try again
            </Button>
          )}
        </div>
        <Footer onDone={onDone} />
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col" aria-busy>
      {header}
      <div className="grid flex-1 content-start gap-6 overflow-y-auto px-5 py-5">
        {[16, 40, 14, 28, 10].map((h, i) => (
          <div key={h} className="grid gap-3">
            <Skeleton className="h-5 w-40" />
            <Skeleton className={cn("rounded-lg", i === 1 ? "h-40" : i === 3 ? "h-28" : "h-16")} />
          </div>
        ))}
      </div>
      <Footer onDone={onDone} />
    </div>
  );
}

function Loaded({ setup, onDone }: { setup: BotConnectorSetup; onDone: () => void }) {
  const { server, agentName: agent } = setup;
  const status = statusOf(server);
  // The last test's tools (any viewer) and the probe's (admins) say which tools delete data; the catalog does not.
  const [test, setTest] = useState<BotConnectorTestResponse | "untested">("untested");
  const canMcp = useCan("mcp.manage");
  const servers = useMcpServers(canMcp);
  const probed = servers.data?.servers.find((s) => s.id === server.id)?.tools ?? [];
  const destructive = (t: CatalogTool) =>
    probed.some((p) => p.openclawName === t.tool && p.destructive) ||
    (test !== "untested" && test.ok && test.tools.some((x) => x.name === shortToolName(t) && x.destructive));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="grid grid-cols-1 gap-1 border-b px-5 py-4 pr-14">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <SheetTitle className="min-w-0 wrap-anywhere font-semibold text-lg">{server.name}</SheetTitle>
          <Badge variant={status.variant} className="max-w-full whitespace-normal" data-testid="setup-status">
            {status.label}
          </Badge>
        </div>
        <p className="text-muted-foreground text-xs wrap-anywhere">For {agent} · MCP server</p>
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-sm wrap-anywhere">
          <Globe className="size-3.5 shrink-0" aria-hidden />
          {server.host}
        </span>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 content-start gap-5 overflow-y-auto overscroll-contain px-5 py-5">
        {server.scopes.length > 0 ? (
          <p className="text-sm wrap-anywhere">
            <span className="font-medium">Requested permissions</span> {server.scopes.join(", ")}
          </p>
        ) : null}
        <AccountPart setup={setup} />
        <TestPart setup={setup} test={test} onTest={setTest} />
        <RulesPart setup={setup} />
        <ToolsPart setup={setup} destructive={destructive} />
        <details className="@container group/server border-t pt-2" data-testid="setup-about">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between rounded-md font-medium text-sm focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            About this server
            <ChevronDown
              aria-hidden
              className="size-4 text-muted-foreground group-open/server:rotate-180 motion-safe:transition-transform motion-safe:duration-150"
            />
          </summary>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 @[30rem]:grid-cols-2">
            <Fact label="Transport">{TRANSPORT_WORDS[server.transport]}</Fact>
            <Fact label="Sign-in">{MODE_WORDS[server.authMode]}</Fact>
            {server.scopes.length === 0 ? <Fact label="Scopes">None asked</Fact> : null}
            {server.lastProbeAt ? (
              <Fact label="Last checked">{timeFmt.format(new Date(server.lastProbeAt))}</Fact>
            ) : null}
          </dl>
          <Link
            href={`/connectors/${server.id}`}
            className="inline-flex min-h-9 w-fit items-center text-primary text-sm hover:underline max-lg:min-h-11"
            data-testid="setup-connector-page"
          >
            Open connector page
          </Link>
        </details>
      </div>
      <Footer onDone={onDone} />
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-0.5">
      <dt className="text-[11.5px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-[13.5px]">{children}</dd>
    </div>
  );
}

/** § 8.2: the bot's Tools rows for this server only, with the destructive and approval chips. */
function ToolsPart({
  setup,
  destructive,
}: {
  setup: BotConnectorSetup;
  destructive: (t: CatalogTool) => boolean;
}) {
  const caps = useBotCapabilities(setup.agentId);
  const view = caps.data;
  const group = view
    ? toolGroupsOf(view).find((g) => g.kind === "mcp" && g.sourceId === setup.server.id)
    : undefined;
  const agent = setup.agentName;
  const extras = (t: CatalogTool) => (
    <>
      {destructive(t) ? (
        <Badge variant="destructive" data-testid="tool-destructive">
          <Trash2 aria-hidden /> Deletes data
        </Badge>
      ) : null}
      {inRule(setup.rules.always, t) ? (
        <Badge variant="warning" data-testid="tool-needs-approval">
          Needs approval
        </Badge>
      ) : inRule(setup.rules.afterOutside, t) ? (
        <Badge variant="warning" data-testid="tool-needs-approval">
          Asks after outside content
        </Badge>
      ) : null}
    </>
  );
  return (
    <Section id="setup-tools" title={`Tools ${agent} may use`}>
      {!view ? (
        caps.isError ? (
          <p className="text-muted-foreground text-sm" role="alert">
            {errorMessage(caps.error)}
          </p>
        ) : (
          <Skeleton className="h-28 rounded-lg" />
        )
      ) : group ? (
        <ToolSourceBlock
          view={view}
          group={group}
          readOnly={!view.viewerCan.includes("bot.configure")}
          toolExtras={extras}
          onSaveError={(err) => failure(err, `Couldn't change ${agent}'s tools. Try again.`)}
        />
      ) : (
        <McpToolsEmpty>No tools found yet. They appear after the first connection.</McpToolsEmpty>
      )}
    </Section>
  );
}

/** § 8.3: the organization's rules that match this server's tools, as sentences. */
function RulesPart({ setup }: { setup: BotConnectorSetup }) {
  const access = useApprovalPolicyAccess();
  const { always, afterOutside, approver } = setup.rules;
  const none = always.length === 0 && afterOutside.length === 0;
  const ruleList = (label: string, names: string[]) => {
    if (names.length === 0) return null;
    const text = (
      <p className="wrap-anywhere">
        {label}: {names.map(ruleName).join(", ")}.
      </p>
    );
    return names.length > 3 ? (
      <ToolDisclosure label={`${label} · ${names.length} tools`}>
        <div className="px-3 pb-3">{text}</div>
      </ToolDisclosure>
    ) : (
      text
    );
  };
  return (
    <Section
      id="setup-rules"
      title="Approval rules"
      aside={
        canManageAny(access.data) ? (
          <Link
            href="/settings/approval-policies"
            className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "-my-1 h-7 px-2 text-xs", TOUCH)}
            data-testid="setup-manage-rules"
          >
            Manage rules <ArrowUpRight aria-hidden />
          </Link>
        ) : null
      }
    >
      <div className="grid gap-1 text-[13px] leading-snug">
        {none ? (
          <p className="text-muted-foreground">
            {setup.preferences?.length ? (
              "No additional organization rules."
            ) : (
              <>No approval rules. {setup.agentName} uses the tools that are on without asking.</>
            )}
          </p>
        ) : (
          <>
            {ruleList("Always ask", always)}
            {ruleList("Ask after outside content", afterOutside)}
            {approver ? (
              <p className="text-muted-foreground">
                {approver === "asker" ? "Approved by the person who asked." : "Approved by an admin."}
              </p>
            ) : null}
          </>
        )}
      </div>
      {setup.preferences?.length ? <ConnectorPreferences setup={setup} /> : null}
    </Section>
  );
}

const CARD =
  "flex items-start gap-2.5 rounded-lg border bg-card p-2.5 transition-colors max-md:min-h-11 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring";
const CARD_SELECTED = "border-primary/50 bg-brand-soft/40 ring-1 ring-primary/30";

function AccountCard({
  name,
  testId,
  label,
  hint,
  checked,
  disabled,
  reason,
  onChoose,
}: {
  name: string;
  testId: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  /** Why this card can't be chosen (it replaces the hint, with a lock). */
  reason?: string | null | undefined;
  onChoose?: (() => void) | undefined;
}) {
  return (
    <label
      className={cn(CARD, checked && CARD_SELECTED, disabled ? "cursor-not-allowed" : "cursor-pointer")}
      data-testid={testId}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        aria-disabled={disabled || undefined}
        // A disabled choice stays focusable so its reason is read; choosing it does nothing (the server decides).
        onChange={() => {
          if (!disabled) onChoose?.();
        }}
        className="mt-0.5 size-4 shrink-0 accent-primary"
      />
      <span className="min-w-0">
        <span
          className={cn("block font-medium text-[13px]", disabled && !checked && "text-muted-foreground")}
        >
          {label}
        </span>
        {reason ? (
          <span className="mt-0.5 flex items-start gap-1.5 text-muted-foreground text-xs leading-snug">
            <Lock className="mt-px size-3.5 shrink-0" aria-hidden />
            {reason}
          </span>
        ) : (
          <span className="block text-[11.5px] text-muted-foreground leading-snug">{hint}</span>
        )}
      </span>
    </label>
  );
}

/** § 8.4: whose account the bot acts with, and the fixed account's connection. */
function AccountPart({ setup }: { setup: BotConnectorSetup }) {
  const { account, server, agentName: agent, agentId } = setup;
  const service = server.name;
  const mode = useBotAccountMode(agentId, server.id);
  const disconnect = useBotConnectorDisconnect(agentId, server.id);
  const [confirm, setConfirm] = useState<"none" | "switch">("none");
  const name = `bot-account-${agentId}-${server.id}`;

  async function put(next: "member" | "fixed") {
    try {
      await mode.mutateAsync({ mode: next });
    } catch (err) {
      failure(err, "Couldn't connect the account. Try again.");
    }
  }

  function choose(next: "member" | "fixed") {
    const choice = accountChoiceOf(setup, next);
    if (choice === "put_fixed") void put("fixed");
    else if (choice === "put_member") void put("member");
    else if (choice === "confirm_switch") setConfirm("switch");
  }

  async function stopFixed() {
    try {
      await disconnect.mutateAsync();
      await mode.mutateAsync({ mode: "member" });
      setConfirm("none");
    } catch (err) {
      failure(err, "Couldn't connect the account. Try again.");
    }
  }

  if (account.mode === "organization") {
    return (
      <Section id="setup-account" title={`Account ${agent} uses`}>
        <div role="radiogroup" aria-label={`Account ${agent} uses`} className="grid gap-2">
          <AccountCard
            name={name}
            testId="setup-account-organization"
            label="The organization's account"
            hint={`${agent} acts with the organization's ${service} account, whoever asks.`}
            checked
            disabled
          />
        </div>
      </Section>
    );
  }

  const readOnly = !setup.canConfigure || account.blockedReason === "needs_bot_configure";
  const fixedReason =
    readOnly || account.fixedAllowed
      ? null
      : account.blockedReason === "org_credential_mode"
        ? `${service} already uses the organization's account.`
        : "Only admins who manage MCP servers can give a team bot a fixed account.";
  const busy = mode.isPending || disconnect.isPending;
  const fixed = account.mode === "fixed";

  return (
    <Section id="setup-account" title={`Account ${agent} uses`}>
      <div
        role="radiogroup"
        aria-label={`Account ${agent} uses`}
        aria-busy={busy || undefined}
        className="grid gap-2 sm:grid-cols-2"
      >
        <AccountCard
          name={name}
          testId="setup-account-member"
          label="Each person's own account"
          hint={`Each person connects ${service} in Settings › Connections.`}
          checked={account.mode === "member"}
          disabled={readOnly || busy}
          onChoose={() => choose("member")}
        />
        <AccountCard
          name={name}
          testId="setup-account-fixed"
          label="One shared account"
          hint={`One account for everyone who talks to ${agent}.`}
          checked={fixed}
          disabled={readOnly || fixedReason !== null || busy}
          reason={fixedReason}
          onChoose={() => choose("fixed")}
        />
      </div>
      {readOnly ? (
        <p className="flex items-start gap-1.5 text-muted-foreground text-xs leading-snug">
          <Lock className="mt-px size-3.5 shrink-0" aria-hidden />
          Only people who manage {agent} can change this.
        </p>
      ) : null}

      {fixed ? (
        <>
          <FixedConnection setup={setup} readOnly={readOnly} onDisconnect={() => setConfirm("switch")} />
          <p
            role="note"
            className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-[13px] leading-snug"
            data-testid="setup-shared-sentence"
          >
            <Users className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
            <span>
              Everyone who can talk to {agent} will act in {service} with this account.
            </span>
          </p>
        </>
      ) : null}

      <Dialog open={confirm === "switch"} onOpenChange={(o) => !o && !busy && setConfirm("none")}>
        <DialogContent data-testid="setup-switch-dialog">
          <DialogHeader>
            <span className="mb-1 flex size-10 items-center justify-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive shadow-xs">
              <Unplug className="size-5" strokeWidth={1.75} aria-hidden />
            </span>
            <DialogTitle>Stop using the fixed account?</DialogTitle>
            <DialogDescription>
              {agent} will use each person's own account. The fixed account is disconnected and its credential
              deleted.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm("none")} disabled={busy} className={TOUCH}>
              Keep it
            </Button>
            <Button
              variant="destructive"
              onClick={() => void stopFixed()}
              disabled={busy}
              className={TOUCH}
              data-testid="setup-switch-confirm"
            >
              {busy ? <Spinner /> : null}
              Disconnect
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}

/** The fixed account under its card: connect, waiting, connected or needs reconnect. */
function FixedConnection({
  setup,
  readOnly,
  onDisconnect,
}: {
  setup: BotConnectorSetup;
  readOnly: boolean;
  onDisconnect: () => void;
}) {
  const { server, agentName: agent, agentId, connection } = setup;
  const service = server.name;
  const oauth = usesOAuthSignIn(server.authMode);
  const connect = useBotConnectorConnect(agentId, server.id);
  const [signIn, setSignIn] = useState<"idle" | "waiting">("idle");
  const [keyDialog, setKeyDialog] = useState<"closed" | "add" | "replace">("closed");

  async function startSignIn() {
    try {
      const { authorizeUrl } = await connect.mutateAsync();
      setSignIn("waiting");
      window.location.assign(authorizeUrl);
    } catch (err) {
      setSignIn("idle");
      failure(err, "Couldn't connect the account. Try again.");
    }
  }

  const credential = (replace: boolean) =>
    oauth ? () => void startSignIn() : () => setKeyDialog(replace ? "replace" : "add");

  let body: ReactNode = null;
  if (connection?.status === "connected") {
    body = (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-testid="setup-connected">
        <CircleCheck className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
        <span className="min-w-0 flex-1 break-words font-medium text-[13px]">
          Connected as {connection.connectedAs ?? `${agent}'s account`}
        </span>
        {readOnly ? null : (
          <span className="flex gap-1">
            <Button
              variant="ghost"
              size="sm"
              className={TOUCH}
              onClick={credential(true)}
              disabled={connect.isPending}
              data-testid="setup-replace"
            >
              Replace
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={TOUCH}
              onClick={onDisconnect}
              data-testid="setup-disconnect"
            >
              Disconnect
            </Button>
          </span>
        )}
      </div>
    );
  } else if (connection?.status === "needs_reconnect") {
    body = (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2" data-testid="setup-connect">
        <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
        <span className="min-w-0 flex-1 text-[13px]">The {service} sign-in stopped working.</span>
        {readOnly ? null : (
          <Button
            size="sm"
            className={TOUCH}
            onClick={credential(true)}
            disabled={connect.isPending}
            data-testid="setup-reconnect"
          >
            {connect.isPending ? <Spinner /> : null}
            Reconnect
          </Button>
        )}
      </div>
    );
  } else if (!readOnly) {
    body = (
      <div className="flex flex-wrap items-center gap-2" data-testid="setup-connect">
        {signIn === "waiting" ? (
          <>
            <Spinner />
            <span className="min-w-0 flex-1 text-[13px] text-muted-foreground" role="status">
              Waiting for the sign-in to finish…
            </span>
            <Button
              variant="ghost"
              size="sm"
              className={TOUCH}
              onClick={() => setSignIn("idle")}
              data-testid="setup-connect-cancel"
            >
              Cancel
            </Button>
          </>
        ) : oauth ? (
          <Button
            size="sm"
            className={TOUCH}
            onClick={() => void startSignIn()}
            disabled={connect.isPending}
            data-testid="setup-connect-browser"
          >
            {connect.isPending ? <Spinner /> : null}
            Connect in browser
          </Button>
        ) : (
          <Button
            size="sm"
            className={TOUCH}
            onClick={() => setKeyDialog("add")}
            data-testid="setup-connect-key"
          >
            <KeyRound aria-hidden />
            Add the key
          </Button>
        )}
      </div>
    );
  }

  return (
    <>
      {body}
      <BotKeyDialog setup={setup} mode={keyDialog} onClose={() => setKeyDialog("closed")} />
    </>
  );
}

/**
 * The bot's fixed key (mirrors `ConnectSecretDialog`'s form, PUTs the bot route): write-only, starts empty, the stored
 * value is never read back, and closing unmounts the form so the value leaves the DOM (T-0726-20-I).
 */
function BotKeyDialog({
  setup,
  mode,
  onClose,
}: {
  setup: BotConnectorSetup;
  mode: "closed" | "add" | "replace";
  onClose: () => void;
}) {
  return (
    <PanelDialog open={mode !== "closed"} onOpenChange={(o) => !o && onClose()}>
      <PanelDialogContent data-testid="setup-key-dialog" className="sm:max-w-md">
        {mode !== "closed" ? <BotKeyForm setup={setup} onDone={onClose} /> : null}
      </PanelDialogContent>
    </PanelDialog>
  );
}

function BotKeyForm({ setup, onDone }: { setup: BotConnectorSetup; onDone: () => void }) {
  const save = useBotConnectorSecret(setup.agentId, setup.server.id);
  // Where the key goes: the server's key header, as Settings › Connections lists it (never the key itself).
  const connectors = useConnectors();
  const listed = connectors.data?.connectors.find((c) => c.serverId === setup.server.id);
  const hint = listed ? secretHint(listed) : undefined;
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | undefined>();

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    if (!value.trim()) {
      setError("Enter the key");
      return;
    }
    try {
      await save.mutateAsync(value);
      setValue("");
      onDone();
    } catch (err) {
      if (isApiError(err) && err.isNetwork) setError(OFFLINE);
      else setError("Couldn't connect the account. Try again.");
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="flex min-h-0 flex-col">
      <PanelDialogHeader>
        <PanelDialogTitle>Key for {setup.agentName}</PanelDialogTitle>
        <PanelDialogDescription>
          {setup.agentName} sends it to {setup.server.name} for everyone who talks to it. It's encrypted and
          never shown again.
        </PanelDialogDescription>
      </PanelDialogHeader>
      <PanelDialogBody>
        <FormField id="setup-key-value" label="Key" error={error} hint={hint}>
          <Input
            id="setup-key-value"
            type="password"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setError(undefined);
            }}
            autoComplete="new-password"
            spellCheck={false}
            autoFocus
            aria-invalid={!!error}
            aria-describedby={describedBy("setup-key-value", error, hint)}
            className={cn("font-mono text-[13px]", TOUCH)}
            data-testid="setup-key-value"
          />
        </FormField>
      </PanelDialogBody>
      <PanelDialogFooter>
        <Button type="button" variant="outline" onClick={onDone} disabled={save.isPending} className={TOUCH}>
          Cancel
        </Button>
        <Button
          type="button"
          onClick={() => void submit()}
          disabled={save.isPending}
          className={TOUCH}
          data-testid="setup-key-save"
        >
          {save.isPending ? <Spinner /> : <KeyRound aria-hidden />}
          Save key
        </Button>
      </PanelDialogFooter>
    </form>
  );
}

const TEST_FAILURES: Record<
  Exclude<BotConnectorTestResponse, { ok: true }>["code"],
  (service: string) => string
> = {
  own_account_missing: (service) => `Connect your own ${service} account in Settings › Connections to test.`,
  needs_reconnect: (service) => `The ${service} sign-in stopped working.`,
  unreachable: () => "Couldn't reach the server.",
  timeout: () => "The test took too long.",
  not_mcp: () => "The server didn't answer like an MCP server.",
};

/** § 8.5: tools/list with the account the bot will use (its fixed one, or the viewer's own). */
function TestPart({
  setup,
  test,
  onTest,
}: {
  setup: BotConnectorSetup;
  test: BotConnectorTestResponse | "untested";
  onTest: (result: BotConnectorTestResponse) => void;
}) {
  const run = useBotConnectorTest(setup.agentId, setup.server.id);
  const service = setup.server.name;

  async function start() {
    try {
      onTest(await run.mutateAsync());
    } catch (err) {
      failure(err, "Couldn't connect the account. Try again.");
    }
  }

  const tools = (n: number) => `${n} ${n === 1 ? "tool" : "tools"}`;
  let result: ReactNode = null;
  if (test !== "untested" && test.ok) {
    const who =
      test.account === "member"
        ? "your account"
        : (test.accountLabel ?? setup.connection?.connectedAs ?? `${setup.agentName}'s account`);
    result = (
      <p className="flex items-start gap-1.5 text-[13px]" data-testid="setup-test-result" data-ok="true">
        <CircleCheck
          className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
          aria-hidden
        />
        <span className="min-w-0 break-words">{`Works · ${tools(test.toolCount)} with ${who}`}</span>
      </p>
    );
  } else if (test !== "untested") {
    const sentence = TEST_FAILURES[test.code](service);
    result = (
      <p className="flex items-start gap-1.5 text-[13px]" data-testid="setup-test-result" data-ok="false">
        <CircleX className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden />
        {test.code === "own_account_missing" ? (
          <Link
            href={`/settings/connections?connector=${encodeURIComponent(setup.server.id)}`}
            className="min-w-0 underline decoration-muted-foreground/50 underline-offset-4 hover:decoration-foreground"
          >
            {sentence}
          </Link>
        ) : (
          <span className="min-w-0">{sentence}</span>
        )}
      </p>
    );
  }

  return (
    <section data-testid="setup-test" aria-label="Connection test">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          variant="outline"
          size="sm"
          className={TOUCH}
          onClick={() => void start()}
          disabled={run.isPending}
          data-testid="setup-test-run"
        >
          {run.isPending ? <Spinner /> : <Stethoscope aria-hidden />}
          Test connection
        </Button>
        <span className="min-w-0 flex-1 text-muted-foreground text-xs">
          Checks which tools this account can use.
        </span>
      </div>
      <div className="mt-2 empty:mt-0" aria-live="polite">
        {result}
      </div>
    </section>
  );
}
