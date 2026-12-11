"use client";

import type { AgentCardConnectorOffer, AgentCardStatus, ConnectorOfferCandidate } from "@ocw/contracts";
import {
  ArrowRight,
  ArrowUpRight,
  BadgeCheck,
  ChevronDown,
  ChevronRight,
  Globe,
  KeyRound,
  Send,
  ShieldQuestion,
} from "lucide-react";
import Link from "next/link";
import { useId, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { safeUrl } from "@/components/markdown/safe-url";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * The connector offer's body (07.26 D-25, D-26, U-6, U-7; UI-SPEC § 6.1–6.6): the candidates the server found for one
 * service, the account sentence of the variant (C3) and its one action. Pure: no query, no route; the connected card
 * (`ConnectorOfferCard`) and the person's own find result (R10) render the same body.
 *
 * Lookalikes (U-6): only a candidate OCW checked is ever pre-selected, and it is shown first; the rest sit collapsed under
 * "Other matches · {n} (not reviewed)". With no checked candidate nothing is selected and the action stays disabled until
 * the person picks one. Registry names, descriptions and repositories are the publisher's text: rendered through
 * `UntrustedText`, never as Markdown or links (U-7). The only link is a directory entry's Docs (our data, `safeUrl`).
 */

/** How a candidate signs in, in UI-SPEC's words. */
export const AUTH_WORDS: Readonly<Record<ConnectorOfferCandidate["auth"], string>> = Object.freeze({
  oauth: "Sign-in (OAuth)",
  key: "API key",
  none: "No sign-in",
  unknown: "Sign-in not stated",
});

/** D-25: at most 5 candidates of one source are shown (catalog, directory, registry, keys). */
const PER_GROUP = 5;

/** The card frame's footer (agent-card.tsx `FOOTER`), copied so the body owns its own actions. */
const FOOTER = "flex flex-wrap items-center gap-2 border-t bg-muted/35 px-3.5 py-2.5 dark:bg-white/[0.02]";

/** One action of the card: full width below 640, 44 px below 1024. */
const ACTION = "max-sm:w-full max-lg:h-11";

const proposedFmt = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** What happened on this viewer's own act before the server's view caught up (UI-SPEC § 6.4). */
export type ConnectorOfferOutcome = "already_proposed" | "already_available";

/**
 * The candidate a card starts with (U-6): the server's selection when OCW checked it, else the first checked candidate,
 * else none. A candidate OCW did not check is never pre-selected, whatever the view says.
 */
export function initialSelection(view: Pick<AgentCardConnectorOffer, "candidates" | "selectedIndex">) {
  const { candidates, selectedIndex } = view;
  if (selectedIndex !== null && candidates[selectedIndex]?.checked) return selectedIndex;
  const first = candidates.findIndex((c) => c.checked);
  return first === -1 ? null : first;
}

/** The pill of the card frame (UI-SPEC § 6.1), per the viewer's state. */
export function connectorOfferPillOf(view: Pick<AgentCardConnectorOffer, "state">): {
  status: AgentCardStatus;
  label: string;
} {
  switch (view.state) {
    case "proposed":
      return { status: "pending", label: "Proposed" };
    case "approved":
    case "added":
      return { status: "succeeded", label: "Added" };
    case "key_added":
      return { status: "succeeded", label: "Key added" };
    case "not_approved":
      return { status: "cancelled", label: "Not approved" };
    case "expired":
      return { status: "info", label: "Expired" };
    default:
      return { status: "info", label: "Not set up" };
  }
}

/** The candidates to show, at most 5 per source, in the server's order. */
function shownIndices(candidates: readonly ConnectorOfferCandidate[]): number[] {
  const seen = new Map<string, number>();
  const out: number[] = [];
  candidates.forEach((c, i) => {
    const n = seen.get(c.source) ?? 0;
    if (n >= PER_GROUP) return;
    seen.set(c.source, n + 1);
    out.push(i);
  });
  return out;
}

/** Checked by OCW (our reviewed list) or Not reviewed (the public registry); the words carry the meaning (N5). */
export function SourceBadge({ checked }: { checked: boolean }) {
  return checked ? (
    <Tooltip content="In OCW's reviewed list of official servers.">
      <Badge variant="success" data-testid="connector-source-badge" data-checked="true">
        <BadgeCheck aria-hidden /> Checked by OCW
      </Badge>
    </Tooltip>
  ) : (
    <Tooltip content="From the public MCP registry. Anyone can publish there; check who made it.">
      <Badge variant="warning" data-testid="connector-source-badge" data-checked="false">
        <ShieldQuestion aria-hidden /> Not reviewed
      </Badge>
    </Tooltip>
  );
}

/**
 * One candidate (UI-SPEC § 6.1): name and source badge, the description (clamped to 2 lines), the meta line (host,
 * sign-in, and Docs for a directory entry) and the registry's repository as plain text. `radio` makes it a row of the
 * "Which {service} server" group: the name labels the radio and the description describes it.
 */
export function CandidateBlock({
  candidate: c,
  radio,
}: {
  candidate: ConnectorOfferCandidate;
  radio?: { name: string; checked: boolean; disabled: boolean; onSelect: () => void } | undefined;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const inputId = `cand-${uid}`;
  const descId = `cand-${uid}-desc`;
  const registry = c.source === "registry";
  const docs = c.source === "directory" ? safeUrl(c.docsUrl) : undefined;
  const nameNode = registry ? (
    <UntrustedText text={c.name} mono className="font-semibold text-[13px]" />
  ) : (
    <span className="font-semibold text-sm">{c.name}</span>
  );
  return (
    <div
      data-testid="connector-candidate"
      data-source={c.source}
      data-selected={radio ? String(radio.checked) : undefined}
      className={cn(
        "flex min-w-0 items-start gap-2.5 rounded-lg border bg-background px-3 py-2.5",
        radio && "min-h-11",
        radio?.checked && "border-primary/50 ring-1 ring-primary/30",
      )}
    >
      {radio ? (
        // The radio's hit area: a 44 × 44 label on phones (touch targets below 1024) that gives the room back through
        // negative margins, so the row keeps its layout; the name's own label still names it.
        <label className="mt-0.5 flex shrink-0 cursor-pointer items-center justify-center max-lg:-m-3.5 max-lg:size-11">
          <input
            id={inputId}
            type="radio"
            name={radio.name}
            checked={radio.checked}
            disabled={radio.disabled}
            onChange={radio.onSelect}
            aria-describedby={c.description ? descId : undefined}
            className="size-4 shrink-0 accent-primary"
          />
        </label>
      ) : null}
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {radio ? (
            <label htmlFor={inputId} className="min-w-0 cursor-pointer break-words">
              {nameNode}
            </label>
          ) : (
            <span className="min-w-0 break-words">{nameNode}</span>
          )}
          <SourceBadge checked={c.checked} />
        </div>
        {c.description ? (
          <UntrustedText
            id={descId}
            text={c.description}
            clampLines={2}
            className="text-[13px] text-foreground/85 leading-5"
          />
        ) : null}
        <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs">
          <Globe className="size-3 shrink-0" aria-hidden />
          <span className="min-w-0 truncate font-mono">{c.host}</span>
          <span aria-hidden>·</span>
          <span>{AUTH_WORDS[c.auth]}</span>
          {docs ? (
            <>
              <span aria-hidden>·</span>
              <a
                href={docs}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-0.5 text-primary hover:underline"
              >
                Docs <ArrowUpRight className="size-3" aria-hidden />
              </a>
            </>
          ) : null}
        </p>
        {c.repository ? (
          <p className="min-w-0 text-muted-foreground text-xs">
            Source: <UntrustedText text={c.repository} />
          </p>
        ) : null}
      </div>
    </div>
  );
}

export interface ConnectorOfferBodyProps {
  view: AgentCardConnectorOffer;
  /** The agent the card speaks for ("Nova"). */
  agentName: string;
  /** Who may act on this card, for the read-only line; defaults to the view's. */
  askerName?: string | null | undefined;
  /** The viewer is the asker (the view's state is not `read_only`). */
  canAct: boolean;
  /** The viewer may add servers (`mcp.manage`); the server decides again. */
  canAdd?: boolean | undefined;
  /** An act is in flight: actions disabled, the pressed one shows a spinner. */
  busy: boolean;
  /** When the proposal was sent (the card's `updatedAt`; the view carries no time). */
  proposedAt: string | null;
  /** The viewer's own refused act, until the server's view says more. */
  outcome?: ConnectorOfferOutcome | null | undefined;
  onPropose: (candidate: number) => void;
  onAdd: (candidate: number) => void;
  onAddKey: () => void;
  onLetAgentUse: () => void;
}

/** The connector offer card's body and footer (UI-SPEC § 6). */
export function ConnectorOfferBody({
  view,
  agentName,
  askerName = view.askerName,
  canAct,
  canAdd = true,
  busy,
  proposedAt,
  outcome = null,
  onPropose,
  onAdd,
  onAddKey,
  onLetAgentUse,
}: ConnectorOfferBodyProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const first = initialSelection(view);
  const [selected, setSelected] = useState<number | null>(first);
  const [expanded, setExpanded] = useState(false);

  const service = view.serviceName;
  const open = (view.state === "ready" || view.state === "expired") && outcome === null;
  const acting = canAct && open;
  // Propose and Add act on one candidate; a key act names none (the server picks the asker's key or the API entry).
  const choosing = acting && view.variant !== "key" && (view.variant !== "add" || canAdd);
  const shown = shownIndices(view.candidates);
  const others = first === null ? [] : shown.filter((i) => i !== first);
  const pickId = `${uid}-pick`;
  const groupName = `connector-${uid}`;

  const row = (i: number) => {
    const c = view.candidates[i];
    if (!c) return null;
    return (
      <CandidateBlock
        key={i}
        candidate={c}
        radio={
          choosing
            ? { name: groupName, checked: selected === i, disabled: busy, onSelect: () => setSelected(i) }
            : undefined
        }
      />
    );
  };

  const disclosure =
    others.length > 0 ? (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={expanded}
        data-testid="connector-other-matches"
        onClick={() => setExpanded((v) => !v)}
        className="h-8 w-fit justify-start px-1.5 text-muted-foreground text-xs max-lg:h-11"
      >
        {expanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
        {`Other matches · ${others.length} (not reviewed)`}
      </Button>
    ) : null;

  // The checked candidate first, the others behind the disclosure; with none checked, every candidate is a row to pick.
  const rows =
    first !== null ? (
      <>
        {row(first)}
        {disclosure}
        {expanded ? others.map(row) : null}
      </>
    ) : (
      shown.map(row)
    );
  const candidatesNode = choosing ? (
    <div role="radiogroup" aria-label={`Which ${service} server`} className="grid min-w-0 gap-2">
      {rows}
    </div>
  ) : (
    <div className="grid min-w-0 gap-2">{rows}</div>
  );

  const line = (text: string, testId = "connector-offer-line") => (
    <p data-testid={testId} className="break-words text-[13px] leading-5">
      {text}
    </p>
  );
  const muted = (text: string) => (
    <p data-testid="connector-offer-sentence" className="text-muted-foreground text-xs leading-4">
      {text}
    </p>
  );

  let message: React.ReactNode = null;
  if (outcome === "already_proposed") {
    message = line("Someone already proposed this. An admin will review it.");
  } else if (outcome === "already_available") {
    message = line(`${service} is available. Connect your own account.`);
  } else {
    switch (view.state) {
      case "proposed":
        message = line(
          `Proposed by you${proposedAt ? ` · ${proposedFmt.format(new Date(proposedAt))}` : ""}. You'll get a notice when it's decided.`,
        );
        break;
      case "approved":
        message = line(`An admin added ${service}. Connect your own account.`);
        break;
      case "not_approved":
        message = (
          <div className="grid gap-1.5">
            {line("An admin didn't approve it.")}
            {view.reason ? (
              <div
                data-testid="connector-offer-reason"
                className="rounded-md bg-muted/50 px-2.5 py-1.5 text-[13px] leading-5"
              >
                <UntrustedText text={view.reason} />
              </div>
            ) : null}
          </div>
        );
        break;
      case "expired":
        message = line("No decision in 30 days. You can propose it again.");
        break;
      case "added":
        message = line(`${service} is now available in your organization.`);
        break;
      case "key_added":
        message = line(
          `${agentName} can use your key «${view.key?.label ?? `${service} API`}» now. Ask again.`,
        );
        break;
      case "read_only":
        message = muted(
          askerName
            ? `Only ${askerName} can propose this from here.`
            : "Only the person who asked can propose this from here.",
        );
        break;
      default:
        if (view.variant === "key" && view.key) {
          message = line(
            view.key.botAllowed
              ? `You have a key: «${view.key.label}». ${agentName} can use it.`
              : `You have a key: «${view.key.label}». ${agentName} can't use it yet.`,
          );
        } else if (view.variant === "propose") {
          message = muted(
            "Your admins decide what's added. When it's approved, you connect your own account.",
          );
        } else if (view.variant === "add") {
          message = muted(
            "You add it for the organization. Then each person connects their own account, or you choose another sign-in.",
          );
        } else {
          message = muted(`The key is yours. ${agentName} uses it only when you ask.`);
        }
    }
  }

  const noPick = selected === null;
  const pickLine = noPick ? (
    <p id={pickId} className="text-muted-foreground text-xs" data-testid="connector-pick">
      Pick the server you mean.
    </p>
  ) : null;

  let action: React.ReactNode = null;
  if (acting && view.variant === "propose") {
    action = (
      <>
        <Button
          size="sm"
          data-testid="connector-propose"
          disabled={busy || noPick}
          aria-describedby={noPick ? pickId : undefined}
          onClick={() => selected !== null && onPropose(selected)}
          className={ACTION}
        >
          {busy ? <Spinner /> : <Send aria-hidden />}
          Propose to the admin
        </Button>
        {pickLine}
      </>
    );
  } else if (acting && view.variant === "add" && canAdd) {
    action = (
      <>
        <Button
          size="sm"
          variant="outline"
          data-testid="connector-add"
          disabled={busy || noPick}
          aria-describedby={noPick ? pickId : undefined}
          onClick={() => selected !== null && onAdd(selected)}
          className={ACTION}
        >
          {busy ? <Spinner /> : <ArrowRight aria-hidden />}
          Add to the organization
        </Button>
        {pickLine}
      </>
    );
  } else if (acting && view.variant === "key" && !view.key) {
    action = (
      <Button
        size="sm"
        variant="outline"
        data-testid="connector-key"
        disabled={busy}
        onClick={onAddKey}
        className={ACTION}
      >
        {busy ? <Spinner /> : <KeyRound aria-hidden />}
        Add a key
      </Button>
    );
  } else if (acting && view.variant === "key" && view.key && !view.key.botAllowed) {
    action = (
      <Button
        size="sm"
        variant="ghost"
        data-testid="connector-key-allow"
        disabled={busy}
        onClick={onLetAgentUse}
        className={ACTION}
      >
        {busy ? <Spinner /> : null}
        {`Let ${agentName} use it`}
      </Button>
    );
  } else if (canAct && (outcome === "already_available" || (view.state === "approved" && outcome === null))) {
    action = (
      <Link
        href="/settings/connections"
        data-testid="connector-connect"
        className={cn(buttonVariants({ variant: "outline", size: "sm" }), ACTION)}
      >
        Connect
      </Link>
    );
  }

  return (
    <div
      data-testid="connector-offer"
      data-variant={view.variant}
      data-state={view.state}
      className="min-w-0"
    >
      <div className="grid min-w-0 gap-2.5 px-3.5 pb-3.5">
        {candidatesNode}
        {message}
      </div>
      {action ? (
        <div data-testid="agent-card-actions" className={FOOTER}>
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 max-sm:flex-col-reverse max-sm:items-stretch">
            {action}
          </div>
        </div>
      ) : null}
    </div>
  );
}
