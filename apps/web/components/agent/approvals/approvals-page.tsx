"use client";

import { type ConnectorProposalAdminView, Id, type InboxItem, inboxItemId as itemId } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCheck, Hand, History, RotateCcw } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { MyReliability } from "@/components/approvals/approval-insights";
import { MyApprovalPermissions } from "@/components/approvals/approval-permissions";
import { EmptyState } from "@/components/common/empty-state";
import { ProposalReviewSheet } from "@/components/mcp/proposal-review-sheet";
import { type SkillReviewOutcome, SkillReviewSheet } from "@/components/skills/skill-review-sheet";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useInbox } from "@/lib/inbox-queries";
import { fetchNotice, noticeHref } from "@/lib/notice-queries";
import { useConnectorProposals } from "@/lib/proposal-queries";
import {
  type DecideSkillReviewInput,
  refetchSkillReview,
  reviewDecidedText,
  reviewDecisionFailure,
  useDecideSkillReview,
  useReviewFileTexts,
  useSkillReview,
  useSkillReviewDiff,
  useSkillReviewOfApproval,
} from "@/lib/skill-surface-queries";
import { AgentPagePane } from "../agent-page-pane";
import { ApprovalItem, itemCreatedAt, itemTitle } from "./approval-item";
import {
  type InboxApprovalItem,
  type ItemOutcomeKind,
  itemOpenHref,
  OUTCOME_WORDS,
  openHrefOf,
} from "./approval-item-decision";
import { useInboxRead } from "./inbox-read";

/** Only change visual order on request. Equal ages keep their server priority. */
export function oldestFirst(items: readonly InboxItem[]) {
  return [...items].sort((a, b) => Date.parse(itemCreatedAt(a)) - Date.parse(itemCreatedAt(b)));
}

/** How long an item shows Already decided, Expired or "You can't decide this anymore." before it leaves (UI-SPEC § 3.4). */
export const OUTCOME_HOLD_MS = 3_000;
/** The optional fade of a leaving item (none under reduced motion). */
const FADE_MS = 150;

/** The outcomes after which the item leaves by itself; a changed request stays until it is reviewed. */
const LEAVES: ReadonlySet<ItemOutcomeKind> = new Set(["already", "expired", "not_yours"]);

/** An item kept on screen although the server no longer lists it, with the item it came after. */
type Held = { item: InboxItem; after: string | null };

/**
 * What the page adds to the server's list: items that left (decided here, or after their outcome), items fading out,
 * items held on screen while their decision runs or their outcome shows (a live refetch must not pull them away
 * mid-decision), each item's outcome, and the status node's text.
 */
export interface PageState {
  left: ReadonlySet<string>;
  leaving: ReadonlySet<string>;
  held: ReadonlyMap<string, Held>;
  outcomes: ReadonlyMap<string, ItemOutcomeKind>;
  status: string;
}

export type PageAction =
  | { type: "hold"; item: InboxItem; after: string | null }
  | { type: "release"; id: string }
  | { type: "outcome"; item: InboxItem; outcome: ItemOutcomeKind; after: string | null }
  | { type: "leaving"; id: string }
  | { type: "left"; id: string }
  | { type: "announce"; text: string };

export const initialPageState = (): PageState => ({
  left: new Set(),
  leaving: new Set(),
  held: new Map(),
  outcomes: new Map(),
  status: "",
});

const without = <K, V>(m: ReadonlyMap<K, V>, k: K): ReadonlyMap<K, V> => {
  if (!m.has(k)) return m;
  const next = new Map(m);
  next.delete(k);
  return next;
};

export function approvalsPageReducer(s: PageState, a: PageAction): PageState {
  switch (a.type) {
    case "hold": {
      const id = itemId(a.item);
      if (s.left.has(id)) return s;
      return { ...s, held: new Map(s.held).set(id, { item: a.item, after: a.after }) };
    }
    case "release": {
      // An item showing Already decided (and the like) stays until its 3 s are over.
      const outcome = s.outcomes.get(a.id);
      if (outcome && LEAVES.has(outcome)) return s;
      return { ...s, held: without(s.held, a.id) };
    }
    case "outcome": {
      const id = itemId(a.item);
      if (s.left.has(id)) return s;
      return {
        ...s,
        outcomes: new Map(s.outcomes).set(id, a.outcome),
        held: LEAVES.has(a.outcome) ? new Map(s.held).set(id, { item: a.item, after: a.after }) : s.held,
        status: OUTCOME_WORDS[a.outcome],
      };
    }
    case "leaving":
      return { ...s, leaving: new Set(s.leaving).add(a.id) };
    case "left": {
      const leaving = new Set(s.leaving);
      leaving.delete(a.id);
      return {
        ...s,
        left: new Set(s.left).add(a.id),
        leaving,
        held: without(s.held, a.id),
        outcomes: without(s.outcomes, a.id),
      };
    }
    case "announce":
      return { ...s, status: a.text };
  }
}

/**
 * The list on screen: the server's items in its order without those that left, plus every held item the server no
 * longer sends, put back after the item it followed (first when it followed none, or that one is gone too).
 */
export function visibleItems(
  served: readonly InboxItem[],
  held: ReadonlyMap<string, Held>,
  left: ReadonlySet<string>,
): InboxItem[] {
  const out = served.filter((i) => !left.has(itemId(i)));
  for (const [id, h] of held) {
    if (left.has(id) || out.some((i) => itemId(i) === id)) continue;
    const at = h.after === null ? 0 : out.findIndex((i) => itemId(i) === h.after) + 1;
    out.splice(at, 0, h.item);
  }
  return out;
}

/**
 * 07.26-32 (D-61): the connector proposal a `connector.add` item stands for: the pending one whose approval request is
 * the item's (the `approval_request_id` column). A decided, withdrawn, expired or unknown proposal is null, and Review
 * then opens the 07.5 review instead (fail closed).
 */
export function proposalForItem(
  proposals: readonly ConnectorProposalAdminView[],
  item: InboxApprovalItem,
): ConnectorProposalAdminView | null {
  return proposals.find((p) => p.status === "pending" && p.approvalRequestId === item.approval.id) ?? null;
}

/**
 * The review sheet of a `connector.add` item, in place over Approvals (U-14, UI-SPEC § 7.5). Mounted only after an
 * approver pressed Review, so the proposal list is asked for only then. Deciding in the sheet removes the row with the
 * 07.24 "decided here" behaviour (the sheet's toast is the outcome, the page adds none); closing it keeps the row. A
 * list without the item's proposal (or that cannot be read) opens the item's review page instead.
 */
export function ConnectorReviewHost({
  item,
  onLeave,
  announce,
  onEnd,
}: {
  item: InboxApprovalItem;
  onLeave: (id: string) => void;
  announce: (text: string) => void;
  /** The sheet closed (decided or not): the page lets the item go back to the list's own rules. */
  onEnd: () => void;
}) {
  const router = useRouter();
  const pending = useConnectorProposals("pending");
  const proposal = pending.data ? proposalForItem(pending.data.proposals, item) : null;
  const missing = pending.isError || (pending.isSuccess && proposal === null);
  const id = item.approval.id;
  useEffect(() => {
    if (!missing) return;
    onEnd();
    router.push(openHrefOf(id));
  }, [missing, onEnd, router, id]);
  return (
    <ProposalReviewSheet
      proposalId={proposal?.id ?? null}
      onOpenChange={(open) => {
        if (!open) onEnd();
      }}
      onDecided={() => {
        onLeave(id);
        announce(`Decided: ${itemTitle(item)}`);
      }}
    />
  );
}

/**
 * 07.27-35 (fail closed): where a `skill.publish` item goes when its review cannot be read (the lookup or the review
 * itself refused or failed): the item's Open. Arriving by `?review=` there is no item, and the sheet says it couldn't
 * load the review instead (null).
 */
export function skillReviewFallback(item: InboxApprovalItem | null, failed: boolean): string | null {
  return item && failed ? itemOpenHref(item) : null;
}

/**
 * 07.27-35 (D-27, D-46, U-14, UI-SPEC § 6.3, § 6.4): the skill review sheet in place over Approvals, for a
 * `skill.publish` item (its review found by the item's request id, `useSkillReviewOfApproval`) or for a review reached
 * by `?review=<id>` (a notice's link). The web decides nothing: the sheet shows the server's per-viewer view, and
 * Approve or Reject is one `POST /skill-reviews/:id/decision` bound to that view's `manifestSha` (never sent without
 * it). Decided: the toast says so, the item leaves with the 07.24 "decided here" behaviour and the sheet closes. A
 * refused decision turns the sheet read-only (decided by someone else, expired, withdrawn) or, for a version that moved,
 * toasts and reads the review again. A review that cannot be read opens the item's Open instead (fail closed).
 */
export function SkillReviewHost({
  reviewId,
  item,
  onLeave,
  announce,
  onEnd,
}: {
  /** The review, when known (`?review=`); else found from `item`. */
  reviewId: string | null;
  item: InboxApprovalItem | null;
  onLeave: (id: string) => void;
  announce: (text: string) => void;
  onEnd: () => void;
}) {
  const router = useRouter();
  const qc = useQueryClient();
  const lookup = useSkillReviewOfApproval(reviewId === null && item ? item.approval.id : null);
  const id = reviewId ?? lookup.data ?? null;
  const review = useSkillReview(id);
  const files = useReviewFileTexts(review.data);
  const diff = useSkillReviewDiff(review.data);
  const decide = useDecideSkillReview(id);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [outcome, setOutcome] = useState<SkillReviewOutcome>(null);

  const fallback = skillReviewFallback(item, lookup.isError || review.isError);
  useEffect(() => {
    if (!fallback) return;
    onEnd();
    router.push(fallback);
  }, [fallback, onEnd, router]);
  if (fallback) return null;

  const act = (body: Omit<DecideSkillReviewInput, "manifestSha">) => {
    const view = review.data;
    if (!id || !view?.mayDecide || busy) return;
    setBusy(body.outcome);
    decide.mutateAsync({ ...body, manifestSha: view.manifestSha }).then(
      (decided) => {
        setBusy(null);
        const text = reviewDecidedText(decided, body.outcome);
        if (body.outcome === "approve") toast.success(text);
        else toast(text);
        if (item) onLeave(item.approval.id);
        announce(`Decided: ${item ? itemTitle(item) : view.title}`);
        onEnd();
      },
      (err: unknown) => {
        setBusy(null);
        const failure = reviewDecisionFailure(err);
        switch (failure.kind) {
          case "already":
            void refetchSkillReview(qc, id).then(
              (now) => setOutcome({ kind: "already", by: now.decision?.by.name ?? "someone else" }),
              () => setOutcome({ kind: "already", by: "someone else" }),
            );
            return;
          case "expired":
          case "withdrawn":
            setOutcome({ kind: failure.kind });
            return;
          case "stale":
            toast.error(failure.text);
            void refetchSkillReview(qc, id).catch(() => undefined);
            return;
          case "toast":
            toast.error(failure.text);
        }
      },
    );
  };

  return (
    <SkillReviewSheet
      open
      onOpenChange={(open) => {
        if (!open) onEnd();
      }}
      review={review.data ?? null}
      state={review.data ? "ready" : review.isError ? "error" : "loading"}
      busy={busy}
      outcome={outcome}
      fileTexts={files.texts}
      onLoadFile={files.load}
      diff={diff.data ?? null}
      onApprove={({ readScripts }) => act({ outcome: "approve", readScripts })}
      onReject={(reason) => act({ outcome: "reject", reason })}
      onRetry={() => {
        if (lookup.isError) void lookup.refetch();
        else void review.refetch();
      }}
    />
  );
}

/** Prefer review over secondary controls when a neighbouring request leaves. */
const firstControl = (li: Element | undefined): HTMLElement | null =>
  li?.querySelector<HTMLElement>(
    '[data-testid="approval-title-link"], [data-testid="approval-item-open"], [data-testid="approval-item-review"]',
  ) ??
  li?.querySelector<HTMLElement>("a[href], button:not([disabled])") ??
  null;

/**
 * `/agent/approvals` (07.24 D-01, D-02; UI-SPEC § 3): everything that waits for the viewer, from any agent and any
 * conversation, at most 100 in server order by default. No bulk decisions. An item
 * decided here leaves at once (before the refetch confirms it) and the page's live region says so; one decided elsewhere
 * leaves with the live refetch, silently, unless the viewer is deciding it right then: it then stays until their
 * decision ends and shows its outcome (07.24-27, UI-SPEC § 3.4). A new item is announced ("New: {title}").
 *
 * When an item leaves while focus is in it (or right after it was decided here), focus moves to the next item's first
 * control, else the previous item's, else the page's h1.
 */
export function ApprovalsPage({ backHref }: { backHref: string | null }) {
  const inbox = useInbox();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requested = searchParams.get("view");
  const view = requested === "reliability" || requested === "permissions" ? requested : "waiting";
  const alert = searchParams.get("alert");
  useEffect(() => {
    if (!alert || !Id.safeParse(alert).success) return;
    const controller = new AbortController();
    void fetchNotice(alert, controller.signal)
      .then((n) => {
        if (controller.signal.aborted || n.kind !== "approval.waiting") return;
        const href = noticeHref(n);
        if (href && n.state !== "done") router.replace(href);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [alert, router]);
  const [state, dispatch] = useReducer(approvalsPageReducer, undefined, initialPageState);
  const listRef = useRef<HTMLUListElement>(null);
  const timers = useRef(new Set<number>());
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of pending) window.clearTimeout(t);
    };
  }, []);
  const later = useCallback((fn: () => void, ms: number) => {
    const t = window.setTimeout(() => {
      timers.current.delete(t);
      fn();
    }, ms);
    timers.current.add(t);
  }, []);

  const leave = useCallback(
    (id: string, force: boolean) => {
      const list = listRef.current;
      const rows = list ? Array.from(list.children) : [];
      const index = rows.findIndex(
        (li) => li.querySelector('[data-testid="approval-item"]')?.getAttribute("data-id") === id,
      );
      const row = rows[index];
      const moveFocus = !!row && (force || row.contains(document.activeElement));
      const heading = list?.closest('[data-testid="agent-page"]')?.querySelector<HTMLElement>("h1") ?? null;
      dispatch({ type: "leaving", id });
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      later(
        () => {
          dispatch({ type: "left", id });
          if (!moveFocus) return;
          const next = rows.slice(index + 1).find((li) => li.isConnected);
          const previous = rows
            .slice(0, Math.max(0, index))
            .reverse()
            .find((li) => li.isConnected);
          const target = firstControl(next) ?? firstControl(previous) ?? heading;
          if (target === heading && heading && !heading.hasAttribute("tabindex")) heading.tabIndex = -1;
          // After the row is gone from the DOM (the next frame).
          window.requestAnimationFrame(() => target?.focus());
        },
        reduced ? 0 : FADE_MS,
      );
    },
    [later],
  );

  const data = inbox.data;
  const markers = useInboxRead();
  const [oldest, setOldest] = useState(false);
  const shown = useMemo(
    () => (data ? visibleItems(oldest ? oldestFirst(data.items) : data.items, state.held, state.left) : []),
    [data, oldest, state.held, state.left],
  );
  const leftOfServed = data ? data.items.filter((i) => state.left.has(itemId(i))).length : 0;
  const total = data ? Math.max(0, data.total - leftOfServed) : 0;

  // "New: {title}" for an item that arrives while the page is open (never for the first load).
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!data) return;
    if (seen.current === null) {
      seen.current = new Set(data.items.map(itemId));
      return;
    }
    const known = seen.current;
    const fresh = data.items.filter((i) => !known.has(itemId(i)));
    for (const i of data.items) known.add(itemId(i));
    if (fresh.length > 0) {
      dispatch({ type: "announce", text: fresh.map((i) => `New: ${itemTitle(i)}`).join(". ") });
    }
  }, [data]);

  const announce = useCallback((text: string) => dispatch({ type: "announce", text }), []);
  const onLeave = useCallback((id: string) => leave(id, true), [leave]);

  // 07.26-32 (U-14): the `connector.add` item under review, held on screen while its sheet is open.
  const [reviewing, setReviewing] = useState<InboxApprovalItem | null>(null);
  const reviewingId = reviewing?.approval.id ?? null;
  const endReview = useCallback(() => {
    if (reviewingId) dispatch({ type: "release", id: reviewingId });
    setReviewing(null);
  }, [reviewingId]);

  // 07.27-35 (D-46, UI-SPEC § 6.4): the skill review in place: a `skill.publish` item's (held on screen while its sheet
  // is open), or the one a notice links to (`?review=<id>`), read once on arrival; the parameter is then dropped so a
  // reload or Back does not open it again.
  const [skillReview, setSkillReview] = useState<{
    reviewId: string | null;
    item: InboxApprovalItem | null;
  } | null>(() => {
    const arrived = Id.safeParse(searchParams.get("review"));
    return arrived.success ? { reviewId: arrived.data, item: null } : null;
  });
  const arrivedWithReview = useRef(searchParams.has("review"));
  useEffect(() => {
    if (!arrivedWithReview.current) return;
    arrivedWithReview.current = false;
    const rest = new URLSearchParams(searchParams.toString());
    rest.delete("review");
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [router, pathname, searchParams]);
  const skillReviewItemId = skillReview?.item?.approval.id ?? null;
  const endSkillReview = useCallback(() => {
    if (skillReviewItemId) dispatch({ type: "release", id: skillReviewItemId });
    setSkillReview(null);
  }, [skillReviewItemId]);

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
    const pending = data.items.map(itemId).filter((id) => !state.left.has(id) && !state.leaving.has(id));
    const allRead = pending.every((id) => markers?.ids.has(id));
    body = (
      <>
        {shown.length > 1 ? (
          <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-1">
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={oldest}
              data-testid="approvals-oldest"
              onClick={() => setOldest(!oldest)}
              className="px-2 text-muted-foreground text-xs aria-pressed:bg-accent aria-pressed:text-foreground max-lg:h-11 has-[>svg]:px-2"
            >
              <History aria-hidden /> Oldest first
            </Button>
            {markers ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="approvals-read"
                aria-disabled={allRead}
                className="ml-auto text-muted-foreground text-xs aria-disabled:cursor-default max-lg:h-11 has-[>svg]:px-2"
                onClick={() => {
                  if (allRead) return;
                  markers.mark(pending, true);
                  announce("Marked as read on this device. All requests are still pending.");
                }}
              >
                <CheckCheck aria-hidden />{" "}
                {allRead
                  ? "Marked as read"
                  : data.total > data.items.length
                    ? "Mark shown as read"
                    : "Mark all as read"}
              </Button>
            ) : null}
          </div>
        ) : null}
        <ul
          ref={listRef}
          aria-label="Waiting for you"
          data-testid="approvals-list"
          className="grid grid-cols-1 gap-3"
        >
          {shown.map((item, index) => {
            const id = itemId(item);
            const prev = shown[index - 1];
            const after = prev ? itemId(prev) : null;
            return (
              <ApprovalItem
                key={id}
                item={item}
                read={markers?.ids.has(id)}
                onToggleRead={
                  markers
                    ? () => {
                        const read = !markers.ids.has(id);
                        markers.mark([id], read);
                        announce(read ? "Marked as read. Still pending." : "Marked as unread.");
                      }
                    : undefined
                }
                onLeave={onLeave}
                announce={announce}
                outcome={state.outcomes.get(id) ?? null}
                leaving={state.leaving.has(id)}
                onActive={(active) =>
                  dispatch(active ? { type: "hold", item, after } : { type: "release", id })
                }
                onReview={
                  item.type !== "approval"
                    ? undefined
                    : item.approval.kind === "connector.add"
                      ? (target) => {
                          dispatch({ type: "hold", item, after });
                          setReviewing(target);
                        }
                      : item.approval.kind === "skill.publish"
                        ? (target) => {
                            dispatch({ type: "hold", item, after });
                            setSkillReview({ reviewId: null, item: target });
                          }
                        : undefined
                }
                onOutcome={(outcome) => {
                  dispatch({ type: "outcome", item, outcome, after });
                  if (LEAVES.has(outcome)) later(() => leave(id, false), OUTCOME_HOLD_MS);
                }}
              />
            );
          })}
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
      title="Pending"
      count={total}
      countWords="waiting for you"
      tabs={
        <Tabs
          variant="underline"
          value={view}
          onValueChange={(v) =>
            router.replace(v === "waiting" ? pathname : `${pathname}?view=${String(v)}`, { scroll: false })
          }
        >
          <TabsList aria-label="Pending requests" data-testid="approval-tabs">
            <TabsTrigger value="waiting">Waiting</TabsTrigger>
            <TabsTrigger value="reliability">Reliability</TabsTrigger>
            <TabsTrigger value="permissions">Permissions</TabsTrigger>
          </TabsList>
        </Tabs>
      }
      backHref={backHref}
      status={state.status}
    >
      {view === "reliability" ? <MyReliability /> : view === "permissions" ? <MyApprovalPermissions /> : body}
      {reviewing ? (
        <ConnectorReviewHost item={reviewing} onLeave={onLeave} announce={announce} onEnd={endReview} />
      ) : null}
      {skillReview ? (
        <SkillReviewHost
          reviewId={skillReview.reviewId}
          item={skillReview.item}
          onLeave={onLeave}
          announce={announce}
          onEnd={endSkillReview}
        />
      ) : null}
    </AgentPagePane>
  );
}
