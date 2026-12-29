"use client";

import type { ConnectorProposal, ConnectorProposalAdminView, ConnectorProposalSource } from "@ocw/contracts";
import { BadgeCheck, Globe, ShieldQuestion } from "lucide-react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { PrincipalAvatar } from "@/components/chat/principal-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { relativeTime } from "@/lib/utils";

/**
 * One pending connector proposal in the admin's Proposals tab (07.26 D-27, D-28; UI-SPEC § 7.3): who proposed it and
 * when, the host, where it came from, what OCW saw when it was proposed, the proposer's note (their text, shown as
 * text) and Review, which opens the review sheet.
 */

/** "3 Dec" (the decided rows and the sheet's decision line). */
export function proposalDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

const tools = (n: number) => `${n} ${n === 1 ? "tool" : "tools"}`;

/** The discovery chip: what an unauthenticated check saw after the proposal (hosts and counts only, C1). */
export function discoveryChipOf(p: Pick<ConnectorProposal, "authHint">): {
  label: string;
  checking: boolean;
} {
  const hint = p.authHint;
  if (hint === null) return { label: "Checking…", checking: true };
  if (hint.kind === "oauth") return { label: `Sign-in · ${hint.host}`, checking: false };
  if (hint.kind === "none") return { label: `No sign-in · ${tools(hint.tools)}`, checking: false };
  return { label: "Couldn't check it", checking: false };
}

/** The same fact as one sentence, in the review sheet. */
export function discoverySentence(p: Pick<ConnectorProposal, "authHint">): string {
  const hint = p.authHint;
  if (hint === null) return "Still checking…";
  if (hint.kind === "oauth") return `Asks for sign-in at ${hint.host} (OAuth).`;
  if (hint.kind === "none") return `Answers without sign-in and lists ${tools(hint.tools)}.`;
  return "Couldn't reach it when it was proposed.";
}

/** A decided proposal in one line: "Approved by Luis · 3 Dec", "Expired · 5 Dec". */
export function decisionLine(
  p: Pick<ConnectorProposalAdminView, "status" | "decidedBy" | "decidedAt" | "expiresAt">,
): string {
  const date = proposalDate(p.decidedAt ?? p.expiresAt);
  switch (p.status) {
    case "approved":
      return p.decidedBy ? `Approved by ${p.decidedBy.name} · ${date}` : `Approved · ${date}`;
    case "rejected":
      return p.decidedBy ? `Rejected by ${p.decidedBy.name} · ${date}` : `Rejected · ${date}`;
    case "expired":
      return `Expired · ${date}`;
    case "withdrawn":
      return `Withdrawn · ${date}`;
    default:
      return "";
  }
}

const SOURCE = {
  directory: {
    label: "Checked by Tandem",
    tooltip: "In Tandem's reviewed list of official servers.",
    variant: "success",
    icon: BadgeCheck,
  },
  registry: {
    label: "Not reviewed",
    tooltip: "From the public MCP registry. Anyone can publish there; check who made it.",
    variant: "warning",
    icon: ShieldQuestion,
  },
  url: { label: "From a URL", tooltip: null, variant: "outline", icon: null },
} as const;

/** Where a proposal came from: OCW's reviewed directory, the public registry, or an address the member typed. */
export function ProposalSourceBadge({ source }: { source: ConnectorProposalSource }) {
  const s = SOURCE[source];
  const Icon = s.icon;
  const badge = (
    <Badge variant={s.variant} data-testid="proposal-source" data-source={source}>
      {Icon ? <Icon aria-hidden /> : null}
      {s.label}
    </Badge>
  );
  // The badge's words carry the meaning (N5); the tooltip only adds why.
  return s.tooltip ? <Tooltip content={s.tooltip}>{badge}</Tooltip> : badge;
}

/** The discovery chip (`Badge outline`), with a spinner while the check runs. */
export function DiscoveryChip({ proposal }: { proposal: Pick<ConnectorProposal, "authHint"> }) {
  const chip = discoveryChipOf(proposal);
  return (
    <Badge variant="outline" data-testid="proposal-discovery">
      {chip.checking ? <Spinner className="size-3" /> : null}
      {chip.label}
    </Badge>
  );
}

export function ProposalRow({
  proposal: p,
  onReview,
}: {
  proposal: ConnectorProposalAdminView;
  onReview: (id: string) => void;
}) {
  return (
    <li
      className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start"
      data-testid="proposal-row"
      data-status={p.status}
      data-proposal={p.id}
    >
      <div className="grid min-w-0 flex-1 gap-1.5">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <PrincipalAvatar
            kind="user"
            name={p.proposer.name}
            seed={p.proposer.id}
            compact
            className="size-5"
          />
          <span className="truncate font-medium" title={p.proposer.name}>
            {p.proposer.name}
          </span>
          <span className="shrink-0 text-muted-foreground">· {relativeTime(p.createdAt)}</span>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate font-medium font-mono text-sm" title={p.host}>
              {p.host}
            </span>
          </span>
          <ProposalSourceBadge source={p.source} />
          <DiscoveryChip proposal={p} />
        </div>
        {p.note ? (
          <UntrustedText text={p.note} clampLines={1} className="text-muted-foreground text-xs" />
        ) : null}
      </div>
      <Button
        variant="outline"
        size="sm"
        className="shrink-0 max-lg:h-11 max-sm:w-full"
        aria-label={`Review the proposal for ${p.host}`}
        onClick={() => onReview(p.id)}
        data-testid="proposal-review"
      >
        Review
      </Button>
    </li>
  );
}
