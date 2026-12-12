"use client";

import type { ConnectorProposalAdminView } from "@ocw/contracts";
import { Plug, RefreshCw } from "lucide-react";
import Link from "next/link";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useConnectorProposals } from "@/lib/proposal-queries";
import { decisionLine, ProposalRow } from "./proposal-row";

/**
 * Settings › MCP servers › Proposals (07.26 D-27, D-28; UI-SPEC § 7.3): the pending proposals, each with Review, then
 * those decided in the last 30 days under "Decided" (muted, no actions; an approved host links to its server). Plan 34
 * mounts it under the page's tabs and opens the review sheet from `onReview`.
 */

/** The approved server on the Servers tab (plan 34 reads `server` to bring its card into view). */
export function serverHref(serverId: string): string {
  return `/settings/mcp-servers?tab=servers&server=${serverId}`;
}

const decidedAt = (p: ConnectorProposalAdminView) => Date.parse(p.decidedAt ?? p.expiresAt);

export function ProposalsTab({ onReview }: { onReview: (id: string) => void }) {
  const pendingQ = useConnectorProposals("pending");
  // Without a status the route answers the pending proposals and those decided in the last 30 days.
  const allQ = useConnectorProposals("all");

  if (pendingQ.isError) {
    return (
      <div className="grid justify-items-start gap-3 rounded-xl border border-dashed px-4 py-6" role="alert">
        <p className="text-muted-foreground text-sm">Couldn't load proposals.</p>
        <Button
          variant="outline"
          size="sm"
          className="max-lg:h-11"
          onClick={() => {
            void pendingQ.refetch();
            void allQ.refetch();
          }}
        >
          <RefreshCw /> Try again
        </Button>
      </div>
    );
  }
  if (!pendingQ.data) {
    return (
      <div className="grid gap-2" aria-busy>
        <Skeleton className="h-20 rounded-xl" />
        <Skeleton className="h-20 rounded-xl" />
        <Skeleton className="h-20 rounded-xl" />
      </div>
    );
  }

  const pending = pendingQ.data.proposals;
  const decided = (allQ.data?.proposals ?? [])
    .filter((p) => p.status !== "pending")
    .sort((a, b) => decidedAt(b) - decidedAt(a));

  if (pending.length === 0 && decided.length === 0) {
    return (
      <div data-testid="proposals-empty">
        <EmptyState
          icon={Plug}
          title="No proposals"
          description="When members propose a connector, it shows up here."
          className="py-12"
        />
      </div>
    );
  }

  return (
    <div className="grid gap-6">
      {pending.length > 0 ? (
        <ul
          aria-label="Pending proposals"
          className="divide-y overflow-hidden rounded-xl border bg-card shadow-xs"
          data-testid="proposals-pending"
        >
          {pending.map((p) => (
            <ProposalRow key={p.id} proposal={p} onReview={onReview} />
          ))}
        </ul>
      ) : null}
      {decided.length > 0 ? (
        <section className="grid gap-2" aria-labelledby="proposals-decided-heading">
          <h3
            id="proposals-decided-heading"
            className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide"
          >
            Decided
          </h3>
          <ul className="grid gap-1.5" data-testid="proposals-decided">
            {decided.map((p) => (
              <li
                key={p.id}
                className="min-w-0 truncate text-[13px] text-muted-foreground"
                data-testid="proposal-decided"
                data-status={p.status}
              >
                {p.status === "approved" && p.serverId ? (
                  <Link
                    href={serverHref(p.serverId)}
                    className="font-mono text-foreground underline-offset-2 hover:underline max-lg:inline-flex max-lg:min-h-11 max-lg:items-center max-lg:align-middle"
                  >
                    {p.host}
                  </Link>
                ) : (
                  <span className="font-mono">{p.host}</span>
                )}
                {` · ${decisionLine(p)}`}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
