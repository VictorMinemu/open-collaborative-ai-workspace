"use client";

import type { ApprovalToolSourceKind, ToolApprovalMode, ToolCallApprovalView } from "@ocw/contracts";
import {
  ArrowRight,
  Container,
  Folder,
  Globe,
  KeyRound,
  LockKeyhole,
  type LucideIcon,
  MonitorPlay,
  Package,
  PanelsTopLeft,
  Plug,
  Timer,
  TriangleAlert,
  UserCheck,
  Users,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { HostChip } from "@/components/browser/host-chip";
import { buttonVariants } from "@/components/ui/button";
import { accountName } from "@/lib/account-name";
import type { EmailDraft } from "@/lib/email-revision";
import { cn } from "@/lib/utils";
import { ArgumentsView } from "./arguments-view";
import { EmailProvider, emailAction } from "./email-provider";
import { QuorumProgress } from "./quorum-progress";
import { UntrustedText, untrustedNodes } from "./untrusted-text";

/**
 * The body of an action review (Phase 07.5, D-02, APPROVE-02, UI-SPEC Surface 2 "Review pane", R7): a fact strip that
 * says in seconds who approves, how many people can see the details and whether the bot read outside content; the
 * ACTION (tool, source and whose account, target, where it was asked with the audience size and a link to the card,
 * and why a person is needed, in words); WHAT {BOT} WILL SEND in the server's order; and ALL ARGUMENTS, the exact
 * canonical JSON approval binds to. Every value the bot wrote goes through `UntrustedText` (T-07.5-13-01) and is shown
 * as the server gave it, masked and revealed (T-07.5-13-04). The header, footer and dialogs live in
 * `approval-review.tsx`.
 */

const SAFE_PREFIX = /^m[0-9a-f]{8}__(?=.)/;

/** `m1a2b3c4d__create_invoice` → `create_invoice` (the server shows the server name in Source). */
export function shortToolName(tool: string): string {
  return tool.replace(SAFE_PREFIX, "");
}

/**
 * The host and path the call reaches, or null. For an MCP tool the stored target is the server's internal safe name
 * (the `<safe>__` prefix of the tool), which names no place a person can check: it is not shown as a Target.
 */
export function targetOf(view: Pick<ToolCallApprovalView, "target" | "tool">): string | null {
  const t = view.target;
  if (!t) return null;
  return view.tool.startsWith(`${t}__`) ? null : t;
}

const own = (view: Pick<ToolCallApprovalView, "requestedFor">, meId: string | null) =>
  meId !== null && view.requestedFor.id === meId;

/** "Acme CRM · MCP server", "Acme CRM · your account", "notes · plugin", "Web request · Keychain key CRM key". */
export function sourceText(view: ToolCallApprovalView, meId: string | null): string {
  const s = view.source;
  switch (s.kind) {
    case "connector":
      if (view.account && "removed" in view.account && own(view, meId))
        return s.name + " · an account that was removed";
      if (view.account && "name" in view.account && own(view, meId))
        return s.name + " · " + accountName(view.account) + (view.account.isDefault ? " · Default" : "");
      if (s.account === "requester") {
        return `${s.name} · ${own(view, meId) ? "your" : `${view.requestedFor.displayName}'s`} account`;
      }
      return `${s.name} · connector`;
    case "plugin":
      return `${s.name} · plugin`;
    case "http":
      return s.keyName ? `${s.name} · Keychain key ${s.keyName}` : s.name;
    // 07.8-14: the bot's own sandbox or browser ("Sandbox", "Browser"), never "Web request".
    case "local_folder":
    case "sandbox":
    case "mini_app":
    case "browser":
      return s.name;
    default:
      return `${s.name} · MCP server`;
  }
}

const SOURCE_ICON: Record<ApprovalToolSourceKind, LucideIcon> = {
  mcp: Plug,
  connector: Plug,
  plugin: Package,
  http: Globe,
  sandbox: Container,
  browser: MonitorPlay,
  local_folder: Folder,
  mini_app: PanelsTopLeft,
};

const people = (n: number, verb: [string, string]) =>
  n === 1 ? `1 person ${verb[0]}` : `${n} people ${verb[1]}`;

/** "your DM with Scout · only you see this card", "# ops · 24 people see a summary card" (UI-SPEC "Audience"). */
export function askedInText(view: ToolCallApprovalView, meId: string | null): string {
  const { origin, conversationReaders: n } = view.audience;
  const mine = own(view, meId);
  const bot = view.agent.displayName;
  const requester = view.requestedFor.displayName;
  if (origin.kind === "dm") {
    const where = mine ? `your DM with ${bot}` : `${requester}'s DM with ${bot}`;
    const who =
      n <= 1
        ? mine
          ? "only you see this card"
          : `only ${requester} sees this card`
        : people(n, ["sees this card", "see this card"]);
    return `${where} · ${who}`;
  }
  let where: string;
  switch (origin.kind) {
    case "group":
      where = "a group DM";
      break;
    case "ai_chat":
      where = origin.name ? `the AI chat ${origin.name}` : "an AI chat";
      break;
    case "thread":
      where = origin.name ? `a thread in # ${origin.name}` : "a thread";
      break;
    default:
      where = origin.name ? `# ${origin.name}` : "a channel";
  }
  return `${where} · ${people(n, ["sees a summary card", "see a summary card"])}`;
}

const MODE_LABEL: Record<ToolApprovalMode, string> = {
  always: "Always ask",
  when_tainted: "Ask after outside content",
  never: "Never ask",
};

/** "Organization rule: Always ask for write_note", "Sales rule: Ask after outside content for all Acme CRM tools". */
export function whyText(view: Pick<ToolCallApprovalView, "policy" | "source">): string {
  const p = view.policy;
  if (!p) return "No rule asks for this any more.";
  const what = p.pattern.endsWith("__*") ? `all ${view.source.name} tools` : shortToolName(p.pattern);
  return `${p.scopeLabel} rule: ${MODE_LABEL[p.mode]} for ${what}`;
}

/**
 * Who approves, from the server's waiting label ("Waiting for a lead of Sales" → "Leads of Sales"; the viewer's own
 * name → "You"), for the fact strip's "{who} · approve this".
 */
export function approvalWho(
  view: Pick<ToolCallApprovalView, "approverLabel" | "requestedFor">,
  meId: string | null,
): string {
  const label = view.approverLabel;
  if (!label.startsWith("Waiting for ")) return label.startsWith("No one") ? "No one" : label;
  const rest = label.slice("Waiting for ".length);
  const person = /^(.*) to approve$/.exec(rest)?.[1];
  if (person !== undefined) {
    return person === view.requestedFor.displayName && own(view, meId) ? "You" : person;
  }
  const lead = /^a lead of (.*)$/.exec(rest)?.[1];
  if (lead !== undefined) return `Leads of ${lead}`;
  if (rest === "an admin") return "Admins";
  return rest;
}

/** What follows "Waiting for " in the server's label (the footer's waiting line), or null for a label without it. */
export function waitingFor(view: Pick<ToolCallApprovalView, "approverLabel">): string | null {
  return view.approverLabel.startsWith("Waiting for ")
    ? view.approverLabel.slice("Waiting for ".length)
    : null;
}

// ---------------------------------------------------------------- browser actions (07.8, UI-SPEC Surface 6, R8)

type BrowserAction = NonNullable<ToolCallApprovalView["browser"]>;

const BROWSER_ACTION_WORD: Record<BrowserAction["action"], string> = {
  click: "Click",
  type: "Type",
  select: "Choose",
  press: "Press",
  scroll: "Scroll",
  open: "Open",
  publish: "Publish",
};

/** "Signed in as you", "Signed in as Sam Lee", "Signed in as you on shop.example.com" (D-13 open), "Not signed in". */
export function browserSessionText(view: ToolCallApprovalView, meId: string | null): string {
  const b = view.browser;
  if (!b?.signedIn) return "Not signed in";
  const who = own(view, meId) ? "you" : view.requestedFor.displayName;
  return b.action === "open" && b.sessionSite && b.sessionSite !== b.host
    ? `Signed in as ${who} on ${b.sessionSite}`
    : `Signed in as ${who}`;
}

/** "{bot} is signed in to {host} with your account, so it asks before acting." */
export function browserWhyText(view: ToolCallApprovalView, meId: string | null): string | null {
  const b = view.browser;
  if (!b?.signedIn) return null;
  const site = b.sessionSite ?? b.host;
  const account = own(view, meId) ? "your account" : `${view.requestedFor.displayName}'s account`;
  return `${view.agent.displayName} is signed in to ${site} with ${account}, so it asks before acting.`;
}

/** The "Not used" line of an approved browser action whose page closed or changed (Surface 6 › States). */
export const browserNotUsedText = (bot: string) =>
  `The page closed or changed before ${bot} could do it. Ask again if you still need it.`;

/** "Expires in 14 min" (browser approvals live as long as the held page, 15 minutes). */
function minutesLeft(iso: string, now: number = Date.now()): string {
  const left = new Date(iso).getTime() - now;
  if (left <= 0) return "Expired";
  return `Expires in ${Math.max(1, Math.ceil(left / 60_000))} min`;
}

// ---------------------------------------------------------------- pieces

export const SECTION_TITLE = "font-semibold text-muted-foreground text-xs uppercase tracking-wider";

function FactCell({
  icon: Icon,
  term,
  value,
  detail,
  testId,
  warning,
}: {
  icon: LucideIcon;
  /** The cell's name for assistive tech: the `<dt>`, which carries the glyph. */
  term: string;
  value: ReactNode;
  detail: ReactNode;
  testId: string;
  warning?: boolean;
}) {
  // A `<dl>` group holds only `<dt>`/`<dd>` (axe definition-list): the glyph sits in the `<dt>` with the hidden term.
  return (
    <div
      data-testid={testId}
      className={cn(
        "flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 rounded-lg",
        warning
          ? "border border-amber-200 px-2 py-1 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
          : "py-1",
      )}
    >
      <dt className="mr-1 self-center">
        <Icon aria-hidden className={cn("size-4", warning ? "text-current" : "text-muted-foreground")} />
        <span className="sr-only">{term}</span>
      </dt>
      <dd className="min-w-0 break-words font-semibold text-sm">{value}</dd>
      <dd className={cn("min-w-0 break-words text-xs", warning ? "text-current" : "text-muted-foreground")}>
        {detail}
      </dd>
    </div>
  );
}

/** One row of a field list: label over value on phones, label left from 640 (UI-SPEC "Field list"). */
export function Field({
  label,
  children,
  testId,
}: {
  label: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div data-testid={testId} className="grid min-w-0 gap-0.5 sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:gap-x-3">
      <dt className="min-w-0 break-words pt-px text-muted-foreground text-xs leading-5">{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </div>
  );
}

/** A value with a line break or over 160 characters reads as a block; over 1,000 characters it clamps at 20 lines. */
export function PreviewValue({ value }: { value: string }) {
  const block = value.includes("\n") || value.length > 160;
  if (!block) return <UntrustedText text={value} data-testid="preview-value" />;
  return (
    <div data-block="true" className="rounded-lg bg-muted/50 px-3 py-2 text-sm dark:bg-white/[0.03]">
      <UntrustedText
        text={value}
        clampLines={value.length > 1000 ? 20 : undefined}
        data-testid="preview-value"
      />
    </div>
  );
}

/** What of a request is not shown as it is. The words are the caller's where a screen has its reader's language. */
export function RequestNotices({
  notices,
  words = {
    hiddenCharacters: "Contains hidden characters, shown as ⟨U+…⟩.",
    maskedSecret: "A value looks like a secret and is masked.",
  },
  testId = "request-notices",
}: {
  notices: { hiddenCharacters: boolean; maskedSecret: boolean };
  words?: { hiddenCharacters: string; maskedSecret: string };
  testId?: string;
}) {
  if (!notices.hiddenCharacters && !notices.maskedSecret) return null;
  return (
    <div className="grid gap-2" data-testid={testId}>
      {notices.hiddenCharacters ? (
        <Notice icon={TriangleAlert} tone="warning">
          {words.hiddenCharacters}
        </Notice>
      ) : null}
      {notices.maskedSecret ? (
        <Notice icon={KeyRound} tone="neutral">
          {words.maskedSecret}
        </Notice>
      ) : null}
    </div>
  );
}

function Notice({
  icon: Icon,
  tone,
  children,
}: {
  icon: LucideIcon;
  tone: "warning" | "neutral";
  children: ReactNode;
}) {
  return (
    <p
      className={cn(
        "flex items-start gap-2 rounded-lg border px-3 py-2 text-sm",
        tone === "warning"
          ? "border border-amber-200 px-2 py-1 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
          : "bg-muted/40 text-foreground dark:bg-white/[0.03]",
      )}
    >
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

// ---------------------------------------------------------------- the view

export function ToolCallView({
  revision,
  folderReview,
  view,
  meId,
  expiresAt = null,
}: {
  view: ToolCallApprovalView;
  meId: string | null;
  /** A pending request's expiry: a browser action reads "Runs once, while the page is open · Expires in {n} min". */
  expiresAt?: string | null;
  folderReview?: ReactNode;
  revision?: { draft: EmailDraft; action: ReactNode; editing?: boolean } | null;
}) {
  if (view.tool === "ocw_local_folder" || view.source.kind === "local_folder")
    return (
      <div data-testid="tool-call-body">
        {folderReview ?? <p>This folder review is no longer available.</p>}
      </div>
    );
  if (view.quorum) return <QuorumProgress value={view.quorum} />;
  const bot = view.agent.displayName;
  const browser = view.browser ?? null;
  const browserWhy = browserWhyText(view, meId);
  const SourceIcon = SOURCE_ICON[view.source.kind];
  const target = targetOf(view);
  const readers = view.audience.detailReaders;
  const policy = view.policy;
  const why = whyText(view);
  const argumentsView = <ArgumentsView json={view.argumentsJson} bytes={view.argumentsBytes} />;
  const actionDetails = (
    <section aria-labelledby="tool-call-action" className="grid min-w-0 gap-3">
      <h2 id="tool-call-action" className={SECTION_TITLE}>
        Action
      </h2>
      <dl className="grid min-w-0 gap-2.5">
        <Field label="Tool" testId="tool-call-tool">
          <span className="break-all font-medium font-mono text-[13px]">
            {untrustedNodes(shortToolName(view.tool))}
          </span>
        </Field>
        <Field label="Source" testId="tool-call-source">
          <span className="inline-flex min-w-0 items-start gap-1.5">
            <SourceIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 break-words">{untrustedNodes(sourceText(view, meId))}</span>
          </span>
        </Field>
        {browser ? (
          <>
            <Field label="Action" testId="tool-call-browser-action">
              {BROWSER_ACTION_WORD[browser.action]}
            </Field>
            {browser.element ? (
              <Field label="Element" testId="tool-call-browser-element">
                <UntrustedText text={`${browser.element.role} “${browser.element.name}”`.trim()} />
              </Field>
            ) : null}
            {browser.option !== null ? (
              <Field label="Option" testId="tool-call-browser-option">
                <UntrustedText text={browser.option} />
              </Field>
            ) : null}
            <Field label="Page" testId="tool-call-browser-page">
              <HostChip host={browser.host} secure={browser.secure} className="text-[13px]" />
            </Field>
            <Field label="Session" testId="tool-call-browser-session">
              <span className="inline-flex min-w-0 items-start gap-1.5">
                {browser.signedIn ? (
                  <LockKeyhole aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                ) : null}
                <span className="min-w-0 break-words">{browserSessionText(view, meId)}</span>
              </span>
            </Field>
          </>
        ) : null}
        {target && !browser ? (
          <Field label="Target" testId="tool-call-target">
            <span className="break-all font-mono text-[13px]">{untrustedNodes(target)}</span>
          </Field>
        ) : null}
        <Field label="Asked in" testId="tool-call-asked-in">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words">{askedInText(view, meId)}</span>
            {view.audience.messageRoute ? (
              <Link
                href={view.audience.messageRoute}
                data-testid="tool-call-open-message"
                className={cn(
                  buttonVariants({ variant: "link", size: "sm" }),
                  "h-auto px-0 has-[>svg]:px-0 max-lg:min-h-11",
                )}
              >
                Open message <ArrowRight aria-hidden />
              </Link>
            ) : null}
          </span>
        </Field>
        <Field label="Why" testId="tool-call-why">
          {policy?.viewerCanManage ? (
            <Link
              href={`/settings/approval-policies?scope=${encodeURIComponent(policy.scopeUnitId ?? "org")}&tool=${encodeURIComponent(policy.pattern).replace(/%2A/g, "*")}`}
              className="inline-flex items-center rounded-sm underline decoration-muted-foreground/50 underline-offset-4 outline-none hover:decoration-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11"
            >
              {why}
            </Link>
          ) : (
            why
          )}
        </Field>
      </dl>
    </section>
  );
  return (
    <div data-testid="tool-call-body" className={cn("@container grid min-w-0", revision ? "gap-4" : "gap-6")}>
      {revision && readers === 1 && !view.tainted && approvalWho(view, meId) === "You" ? (
        <p data-testid="approval-facts" className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <LockKeyhole aria-hidden className="size-3.5 shrink-0" />
          Only you can see and approve these details.
        </p>
      ) : (
        <dl
          aria-label="Who decides and who sees it"
          data-testid="approval-facts"
          className="flex flex-wrap items-center gap-x-6 gap-y-1 border-b pb-3"
        >
          <FactCell
            testId="approval-fact-approvers"
            icon={UserCheck}
            term="Who approves"
            value={approvalWho(view, meId)}
            detail="approve this"
          />
          <FactCell
            testId="approval-fact-readers"
            icon={Users}
            term="Who can see the details"
            value={
              readers <= 1 ? (
                "Only you"
              ) : (
                <>
                  <span className="tabular-nums">{readers}</span> people
                </>
              )
            }
            detail="can see the details"
          />
          {view.tainted ? (
            <FactCell
              testId="approval-fact-taint"
              icon={TriangleAlert}
              term="Content"
              value="Read outside content"
              detail="in this turn"
              warning
            />
          ) : null}
        </dl>
      )}

      {revision ? (
        <section
          aria-label="Email review"
          className="grid min-w-0 gap-3 rounded-xl border bg-card p-4 [overflow-wrap:anywhere]"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground">
            <EmailProvider name={view.source.name} />
            <span aria-hidden>·</span>
            <span className="font-medium text-foreground">{emailAction(view.tool)}</span>
          </div>
          <dl className="grid min-w-0 gap-1" data-testid="tool-call-preview">
            {view.account && "name" in view.account && own(view, meId) ? (
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <dt className="text-muted-foreground text-xs">Account</dt>
                <dd className="min-w-0 text-sm">{untrustedNodes(view.account.name)}</dd>
              </div>
            ) : null}
            {target ? (
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <dt className="text-muted-foreground text-xs">Target</dt>
                <dd className="min-w-0 text-sm">{untrustedNodes(target)}</dd>
              </div>
            ) : null}
            {view.preview
              .filter((f) => !["subject", "body", "message", "text"].includes(f.key))
              .map((f) => (
                <div
                  key={f.key}
                  data-testid={`preview-field-${f.key}`}
                  className="flex min-w-0 flex-wrap items-baseline gap-x-2"
                >
                  <dt className="text-muted-foreground text-xs">{untrustedNodes(f.label)}</dt>
                  <dd className="min-w-0 text-sm">
                    <PreviewValue value={f.value} />
                  </dd>
                </div>
              ))}
          </dl>
          {revision.draft.copies ? (
            <Notice icon={TriangleAlert} tone="warning">
              {revision.draft.copies === "bcc"
                ? "This email includes blind copies. Check the Bcc list."
                : "Recipients can see the Cc list."}
            </Notice>
          ) : null}
          {revision.editing ? null : (
            <div className="grid min-w-0 gap-2 border-t pt-3">
              <h2 id="tool-call-send" className="min-w-0 font-semibold text-base tracking-tight">
                <span className="sr-only">Subject </span>
                <UntrustedText text={revision.draft.subject} />
              </h2>
              <div className="text-sm leading-relaxed">
                <UntrustedText text={revision.draft.body} clampLines={20} />
              </div>
            </div>
          )}
          {revision.action}
          {view.truncated ? (
            <p data-testid="tool-call-truncated" className="text-muted-foreground text-xs">
              Open Action details to check fields shortened or omitted in the preview.
            </p>
          ) : null}
        </section>
      ) : null}

      {!revision ? actionDetails : null}

      <RequestNotices notices={view.notices} testId="tool-call-notices" />

      {browser ? (
        <div className="grid gap-2" data-testid="tool-call-browser-lines">
          {browserWhy ? (
            <p
              data-testid="tool-call-browser-why"
              className="flex items-start gap-1.5 text-muted-foreground text-xs"
            >
              <LockKeyhole aria-hidden className="mt-px size-3.5 shrink-0" />
              <span className="min-w-0">{browserWhy}</span>
            </p>
          ) : null}
          {expiresAt ? (
            <p
              data-testid="tool-call-browser-timer"
              className="flex items-start gap-1.5 text-muted-foreground text-xs"
            >
              <Timer aria-hidden className="mt-px size-3.5 shrink-0" />
              <span className="min-w-0">Runs once, while the page is open · {minutesLeft(expiresAt)}</span>
            </p>
          ) : null}
        </div>
      ) : null}

      {browser ? (
        browser.action === "type" ? (
          <section aria-labelledby="tool-call-type" className="grid min-w-0 gap-3">
            <h2 id="tool-call-type" className={SECTION_TITLE}>
              What {bot} will type
            </h2>
            <dl className="grid min-w-0 gap-2.5" data-testid="tool-call-browser-value">
              <Field label="Value" testId="preview-field-value">
                <PreviewValue value={browser.value ?? ""} />
              </Field>
            </dl>
          </section>
        ) : browser.publication ? (
          <section aria-labelledby="tool-call-publish" className="grid min-w-0 gap-3">
            <h2 id="tool-call-publish" className={SECTION_TITLE}>
              What {bot} will publish
            </h2>
            <dl className="grid min-w-0 gap-2.5" data-testid="tool-call-browser-publication">
              {browser.value ? (
                <Field label="Text" testId="preview-field-text">
                  <PreviewValue value={browser.value} />
                </Field>
              ) : null}
              {browser.publication.files.length > 0 ? (
                <Field label="Files" testId="preview-field-files">
                  <PreviewValue value={browser.publication.files.join("\n")} />
                </Field>
              ) : null}
              {browser.publication.place ? (
                <Field label="For" testId="preview-field-place">
                  <PreviewValue value={browser.publication.place} />
                </Field>
              ) : null}
            </dl>
            {browser.publication.warning ? (
              <Notice icon={TriangleAlert} tone="warning">
                {browser.publication.warning}
              </Notice>
            ) : null}
          </section>
        ) : null
      ) : revision ? null : (
        <section aria-labelledby="tool-call-send" className="grid min-w-0 gap-3">
          <h2 id="tool-call-send" className={SECTION_TITLE}>
            What {bot} will send
          </h2>
          {view.preview.length > 0 ? (
            <dl className="grid min-w-0 gap-2.5" data-testid="tool-call-preview">
              {view.preview.map((f) => (
                <Field key={f.key} label={untrustedNodes(f.label)} testId={`preview-field-${f.key}`}>
                  <PreviewValue value={f.value} />
                </Field>
              ))}
            </dl>
          ) : (
            <p className="text-muted-foreground text-sm">No values.</p>
          )}
          {view.truncated ? (
            <p data-testid="tool-call-truncated" className="text-muted-foreground text-xs">
              Some values are cut here. All arguments shows them in full.
            </p>
          ) : null}
        </section>
      )}

      {revision ? (
        <details className="min-w-0">
          <summary className="min-h-9 cursor-pointer rounded-sm text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11">
            Action details
          </summary>
          <div className="grid min-w-0 gap-4">
            {actionDetails}
            {argumentsView}
          </div>
        </details>
      ) : (
        argumentsView
      )}

      {revision?.editing ? null : (
        <p data-testid="tool-call-written-by" className="-mt-3 text-muted-foreground text-xs">
          Written by {bot}. These exact values run once if you approve.
        </p>
      )}
    </div>
  );
}
