"use client";

import type { InboxItem } from "@ocw/contracts";
import { Hand, RotateCcw } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useInbox } from "@/lib/inbox-queries";
import { AgentPagePane } from "../agent-page-pane";
import { ApprovalItem } from "./approval-item";

const itemId = (i: InboxItem) => (i.type === "approval" ? i.approval.id : i.question.id);

/**
 * `/agent/approvals` (07.24 D-01, D-02; UI-SPEC § 3): everything that waits for the viewer, from any agent and any
 * conversation, in the order the server sends (expiring soonest first), at most 100. No filter, no bulk action. An item
 * decided here leaves at once (before the refetch confirms it) and the page's live region says so; one decided elsewhere
 * leaves with the live refetch.
 */
export function ApprovalsPage({ backHref }: { backHref: string | null }) {
  const inbox = useInbox();
  const [left, setLeft] = useState<ReadonlySet<string>>(() => new Set());
  const [status, setStatus] = useState("");
  const onLeave = useCallback((id: string) => setLeft((s) => new Set(s).add(id)), []);

  const data = inbox.data;
  const shown = useMemo(() => (data ? data.items.filter((i) => !left.has(itemId(i))) : []), [data, left]);
  const total = data ? Math.max(0, data.total - (data.items.length - shown.length)) : 0;

  let body: ReactNode;
  if (inbox.isPending) {
    body = (
      <div data-testid="approvals-loading" aria-busy className="grid gap-3">
        {[0, 1, 2].map((i) => (
          <div key={i} data-skeleton="" className="grid gap-3 rounded-lg border p-4">
            <Skeleton className="h-3 w-1/3" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-8 w-40 justify-self-end" />
          </div>
        ))}
      </div>
    );
  } else if (inbox.isError || !data) {
    body = (
      <div
        data-testid="approvals-error"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3"
      >
        <span className="text-[13px] text-muted-foreground">Couldn't load your approvals.</span>
        <Button size="sm" variant="outline" className="max-lg:h-11" onClick={() => void inbox.refetch()}>
          <RotateCcw />
          Try again
        </Button>
      </div>
    );
  } else if (shown.length === 0) {
    body = (
      <div data-testid="approvals-empty">
        <EmptyState
          icon={Hand}
          title="Nothing waits for you"
          description="When an agent needs your approval or asks you something, it shows up here."
        />
      </div>
    );
  } else {
    body = (
      <>
        <ul aria-label="Waiting for you" data-testid="approvals-list" className="grid gap-3">
          {shown.map((item) => (
            <ApprovalItem key={itemId(item)} item={item} onLeave={onLeave} announce={setStatus} />
          ))}
        </ul>
        {data.total > data.items.length ? (
          <p data-testid="approvals-cap" className="mt-3 text-[12px] text-muted-foreground">
            Showing the first {data.items.length}. Decide some to see more.
          </p>
        ) : null}
      </>
    );
  }

  return (
    <AgentPagePane
      page="approvals"
      icon={Hand}
      title="Approvals"
      count={total}
      countWords="waiting for you"
      backHref={backHref}
      status={status}
    >
      {body}
    </AgentPagePane>
  );
}
