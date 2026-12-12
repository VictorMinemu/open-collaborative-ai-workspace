"use client";

import type { ConnectorProposal, ConnectorProposalStatus } from "@ocw/contracts";
import { Globe, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { proposalDate } from "@/components/mcp/proposal-row";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { useMyProposals, useWithdrawProposal } from "@/lib/proposal-queries";
import { cn } from "@/lib/utils";

/**
 * Settings › Connections › My proposals (07.26 D-27, D-28; UI-SPEC § 7.2): the member's own connector proposals,
 * waiting ones first. Waiting → Withdraw behind a confirmation; Approved → Connect on this page's connector row; Not
 * approved → the admin's reason as plain text (C1). Absent when the member has none. Plan 34 mounts it; plan 31
 * invalidates `["my-connector-proposals"]` on `connector_proposal.updated`.
 */

const TOUCH = "max-lg:h-11";
const OFFLINE_TEXT = "You're offline. Try again when you're back online.";

const BADGES: Record<ConnectorProposalStatus, { label: string; variant: "warning" | "success" | "outline" }> =
  {
    pending: { label: "Waiting for review", variant: "warning" },
    approved: { label: "Approved", variant: "success" },
    rejected: { label: "Not approved", variant: "outline" },
    expired: { label: "Expired", variant: "outline" },
    withdrawn: { label: "Withdrawn", variant: "outline" },
  };

/** Waiting proposals first (newest first), then the rest newest first. */
export function sortMyProposals(proposals: readonly ConnectorProposal[]): ConnectorProposal[] {
  const newest = (a: ConnectorProposal, b: ConnectorProposal) =>
    Date.parse(b.createdAt) - Date.parse(a.createdAt);
  return [
    ...proposals.filter((p) => p.status === "pending").sort(newest),
    ...proposals.filter((p) => p.status !== "pending").sort(newest),
  ];
}

/** "9 Dec · from your chat with Nova" or "9 Dec · from Settings". */
function originLine(p: ConnectorProposal): string {
  const date = proposalDate(p.createdAt);
  if (p.agentName) return `${date} · from your chat with ${p.agentName}`;
  return p.conversationId === null ? `${date} · from Settings` : date;
}

export function MyProposals({ focusId }: { focusId?: string | null } = {}) {
  const q = useMyProposals();
  const [withdrawing, setWithdrawing] = useState<ConnectorProposal | null>(null);

  if (q.isError) {
    return (
      <section className="grid gap-3" aria-labelledby="my-proposals-heading">
        <Heading />
        <div
          className="grid justify-items-start gap-3 rounded-xl border border-dashed px-4 py-6"
          role="alert"
        >
          <p className="text-muted-foreground text-sm">Couldn't load your proposals.</p>
          <Button variant="outline" size="sm" className={TOUCH} onClick={() => void q.refetch()}>
            <RefreshCw /> Try again
          </Button>
        </div>
      </section>
    );
  }

  if (!q.data) {
    return (
      <section className="grid gap-3" aria-labelledby="my-proposals-heading" aria-busy="true">
        <Heading />
        <div className="grid gap-2">
          <Skeleton className="h-14 rounded-xl" />
          <Skeleton className="h-14 rounded-xl" />
        </div>
      </section>
    );
  }

  if (q.data.proposals.length === 0) return null;

  return (
    <section className="grid gap-3" aria-labelledby="my-proposals-heading">
      <Heading />
      <ul aria-label="My proposals" className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs">
        {sortMyProposals(q.data.proposals).map((p) => (
          <MyProposalRow
            key={p.id}
            proposal={p}
            focused={focusId === p.id}
            onWithdraw={() => setWithdrawing(p)}
          />
        ))}
      </ul>
      {withdrawing ? (
        <WithdrawProposalDialog
          proposal={withdrawing}
          onCancel={() => setWithdrawing(null)}
          onDone={() => setWithdrawing(null)}
        />
      ) : null}
    </section>
  );
}

function Heading() {
  return (
    <h3 id="my-proposals-heading" className="font-semibold text-[13px]">
      My proposals
    </h3>
  );
}

function MyProposalRow({
  proposal: p,
  focused,
  onWithdraw,
}: {
  proposal: ConnectorProposal;
  focused: boolean;
  onWithdraw: () => void;
}) {
  const badge = BADGES[p.status];
  return (
    <li
      className="grid min-h-14 gap-2 px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      data-testid="my-proposal"
      data-status={p.status}
      data-proposal={p.id}
      data-focus={focused ? "true" : undefined}
      tabIndex={focused ? -1 : undefined}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="grid min-w-0 flex-1 gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <Globe className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate font-medium font-mono text-sm">{p.host}</span>
            <Badge variant={badge.variant}>{badge.label}</Badge>
          </div>
          <p className="text-muted-foreground text-xs">{originLine(p)}</p>
          {p.note ? (
            <UntrustedText text={p.note} clampLines={1} className="text-muted-foreground text-xs" />
          ) : null}
        </div>
        {p.status === "pending" ? (
          <Button
            variant="ghost"
            size="sm"
            className={TOUCH}
            onClick={onWithdraw}
            data-testid="my-proposal-withdraw"
          >
            Withdraw
          </Button>
        ) : null}
        {p.status === "approved" && p.serverId ? (
          <Link
            href={`/settings/connections?connector=${p.serverId}`}
            className={cn(buttonVariants({ variant: "outline", size: "sm" }), TOUCH)}
          >
            Connect
          </Link>
        ) : null}
      </div>
      {p.status === "rejected" && p.reason ? (
        <div className="rounded-lg bg-muted/50 px-3 py-2">
          <UntrustedText text={p.reason} className="text-xs" />
        </div>
      ) : null}
    </li>
  );
}

/**
 * The withdraw confirmation (UI-SPEC § 7.2), modelled on the Connections disconnect dialog: Keep it takes the first
 * focus; Withdraw waits for the server and reads the member's list again.
 */
export function WithdrawProposalDialog({
  proposal,
  onCancel,
  onDone,
}: {
  proposal: ConnectorProposal;
  onCancel: () => void;
  onDone: () => void;
}) {
  const withdraw = useWithdrawProposal();
  const keepRef = useRef<HTMLButtonElement>(null);

  async function confirm() {
    try {
      await withdraw.mutateAsync(proposal.id);
      onDone();
    } catch (err) {
      toast.error(
        isApiError(err) && err.isNetwork ? OFFLINE_TEXT : "Couldn't withdraw the proposal. Try again.",
      );
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !withdraw.isPending && onCancel()}>
      <DialogContent data-testid="withdraw-proposal-dialog" initialFocus={keepRef}>
        <DialogHeader>
          <DialogTitle>Withdraw this proposal?</DialogTitle>
          <DialogDescription>Admins won't see it anymore.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            ref={keepRef}
            variant="outline"
            className={TOUCH}
            disabled={withdraw.isPending}
            onClick={onCancel}
            data-testid="withdraw-proposal-keep"
          >
            Keep it
          </Button>
          <Button
            variant="destructive"
            className={TOUCH}
            disabled={withdraw.isPending}
            onClick={() => void confirm()}
            data-testid="withdraw-proposal-confirm"
          >
            {withdraw.isPending ? <Spinner /> : null}
            Withdraw
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
