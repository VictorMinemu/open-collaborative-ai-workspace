"use client";

import { NoticeTab } from "@ocw/contracts";
import { ArrowUp, Bell, CheckCheck, RotateCcw, Settings2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useNoticeCount, useNoticeLiveUpdates, useNotices } from "@/lib/notice-queries";
import { AgentPagePane } from "../agent-page-pane";
import { noticesPath } from "../model";
import { ClearAllDialog } from "./clear-all-dialog";
import { NoticeRow } from "./notice-row";
import { NoticeSettingsSheet } from "./notice-settings-sheet";

const TAB_LABEL: Readonly<Record<NoticeTab, string>> = { open: "Open", snoozed: "Snoozed", done: "Done" };

/** How far down (px, about one row) the person must be for a new notice to raise the pill instead of just showing. */
const ROW_PX = 72;

/** `?tab=` as a tab; Open for anything else. */
export function noticeTabOf(value: string | null): NoticeTab {
  const parsed = NoticeTab.safeParse(value);
  return parsed.success ? parsed.data : "open";
}

/**
 * "1 new notice" / "3 new notices" (UI-SPEC § 6.8 Live arrival): shown over the list when notices arrived while the
 * person was scrolled down; pressing it goes back to the top. It takes no room of its own (the list never jumps).
 */
export function NewNoticesPill({ count, onClick }: { count: number; onClick: () => void }) {
  if (count <= 0) return null;
  return (
    <div className="pointer-events-none sticky top-2 z-20 flex h-0 justify-center overflow-visible">
      <Button
        variant="outline"
        size="sm"
        data-testid="notices-new-pill"
        className="pointer-events-auto shadow-sm max-lg:h-11"
        onClick={onClick}
      >
        <ArrowUp />
        {count === 1 ? "1 new notice" : `${count} new notices`}
      </Button>
    </div>
  );
}

/**
 * `/agent/notices` (07.24 D-05, D-07, D-08, D-25; UI-SPEC § 6): the person's notices from their agents, automations,
 * tasks, reminders and the system, in Open, Snoozed and Done tabs (URL state `?tab=`, Open by default). Opening the
 * page marks nothing seen. Lists, the count and arrivals stay live from the person's `user:` topic (ids only; the rows
 * are fetched under the person's session). A notice that arrives in Open shows at its place at once without moving
 * focus; the page's live region says "New notice: {title}" (silent notices say nothing, D-08), and when the person is
 * scrolled down a pill offers to go back to the top.
 */
export function NoticesPage({ backHref }: { backHref: string | null }) {
  const router = useRouter();
  const tab = noticeTabOf(useSearchParams().get("tab"));
  useNoticeLiveUpdates();
  const count = useNoticeCount().data?.unseen ?? 0;
  const list = useNotices(tab);
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];

  const scroller = useRef<HTMLDivElement>(null);
  const [clearing, setClearing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButton = useRef<HTMLButtonElement>(null);
  // The numbers the dialog asked about, kept while it closes (Open empties under it at the press).
  const [toClear, setToClear] = useState({ count: 0, more: false });
  const [status, setStatus] = useState("");
  const [fresh, setFresh] = useState(0);
  // The notices this tab has already shown: anything else that shows up later in Open has just arrived.
  const known = useRef<{ tab: NoticeTab; ids: Set<string> } | null>(null);
  const data = list.data;
  useEffect(() => {
    if (!data) return;
    const shown = data.pages.flatMap((p) => p.items);
    const seen = known.current;
    if (!seen || seen.tab !== tab) {
      known.current = { tab, ids: new Set(shown.map((n) => n.id)) };
      setFresh(0);
      return;
    }
    const arrived = shown.filter((n) => !seen.ids.has(n.id));
    for (const n of shown) seen.ids.add(n.id);
    const told = tab === "open" ? arrived.filter((n) => !n.silent) : [];
    const first = told[0];
    if (!first) return;
    setStatus(told.length === 1 ? `New notice: ${first.title}` : `${told.length} new notices`);
    if ((scroller.current?.scrollTop ?? 0) > ROW_PX) setFresh((c) => c + told.length);
  }, [data, tab]);

  // Back at the top, the new notices are in view: the pill goes.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      if (el.scrollTop <= ROW_PX) setFresh(0);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  const toTop = () => {
    const el = scroller.current;
    setFresh(0);
    if (!el) return;
    el.scrollTo({ top: 0 });
    // The pill leaves with the press: focus goes to the newest notice rather than to nowhere.
    el.querySelector<HTMLElement>("[data-notice-focus]")?.focus({ preventScroll: true });
  };

  const tabs = (
    <Tabs
      value={tab}
      onValueChange={(v) => {
        const next = noticeTabOf(String(v));
        router.replace(next === "open" ? noticesPath : `${noticesPath}?tab=${next}`, { scroll: false });
      }}
    >
      <TabsList
        aria-label="Notices"
        data-testid="notices-tabs"
        className="h-auto max-w-full flex-wrap max-md:h-auto"
      >
        {NoticeTab.options.map((t) => (
          <TabsTrigger
            key={t}
            value={t}
            data-value={t}
            className="h-auto max-w-full flex-auto whitespace-normal py-1 [overflow-wrap:anywhere] max-lg:min-h-11 max-lg:px-4 max-md:h-auto max-md:after:inset-y-0"
          >
            {TAB_LABEL[t]}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );

  // Clear all only where it has something to clear: the Open tab with rows (empty, it says "You're all caught up").
  const canClear = tab === "open" && list.isSuccess && items.length > 0;
  const actions = (
    <>
      {canClear ? (
        <Button
          variant="ghost"
          size="sm"
          aria-label="Clear all notices"
          data-testid="notices-clear-all"
          className="max-lg:h-11 max-sm:w-11 max-sm:px-0"
          onClick={() => {
            setToClear({ count: items.length, more: list.hasNextPage });
            setClearing(true);
          }}
        >
          <CheckCheck />
          <span className="max-sm:sr-only">Clear all</span>
        </Button>
      ) : null}
      <Button
        ref={settingsButton}
        variant="ghost"
        size="icon-sm"
        aria-label="Notice settings"
        data-testid="notices-settings"
        className="max-lg:size-11"
        onClick={() => setSettingsOpen(true)}
      >
        <Settings2 />
      </Button>
    </>
  );

  let body: ReactNode;
  if (list.isPending) {
    body = (
      <div data-testid="notices-loading" aria-busy className="grid gap-px">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} data-skeleton="" className="flex items-start gap-3 px-3 py-3">
            <span className="w-2 shrink-0" />
            <Skeleton className="size-8 shrink-0 rounded-lg" />
            <div className="grid flex-1 gap-2 pt-0.5">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-3 w-1/3" />
            </div>
          </div>
        ))}
      </div>
    );
  } else if (list.isError) {
    body = (
      <div
        data-testid="notices-error"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3"
      >
        <span className="text-[13px] text-muted-foreground">Couldn't load your notices.</span>
        <Button size="sm" variant="outline" className="max-lg:h-11" onClick={() => void list.refetch()}>
          <RotateCcw />
          Try again
        </Button>
      </div>
    );
  } else if (items.length === 0) {
    body =
      tab === "open" ? (
        <div data-testid="notices-empty" data-tab={tab}>
          <EmptyState
            icon={Bell}
            title="You're all caught up"
            description="Notices from your agents, automations and tasks show up here."
          />
        </div>
      ) : (
        <p
          data-testid="notices-empty"
          data-tab={tab}
          className="py-16 text-center text-[13px] text-muted-foreground"
        >
          {tab === "snoozed" ? "Nothing snoozed." : "Nothing done yet. Done notices stay here for 30 days."}
        </p>
      );
  } else {
    body = (
      <>
        <NewNoticesPill count={fresh} onClick={toTop} />
        <ul
          aria-label={`${TAB_LABEL[tab]} notices`}
          data-testid="notices-list"
          className="grid gap-px divide-y"
        >
          {items.map((n) => (
            <NoticeRow
              key={n.id}
              notice={n}
              tab={tab}
              checking={list.isRefetching && !list.isFetchingNextPage}
            />
          ))}
        </ul>
        {list.hasNextPage ? (
          <div className="flex justify-center pt-3">
            <Button
              variant="outline"
              size="sm"
              data-testid="notices-more"
              className="max-lg:h-11"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              {list.isFetchingNextPage ? <Spinner /> : null}
              Load more
            </Button>
          </div>
        ) : null}
        {tab === "done" ? (
          <p className="mt-4 text-center text-[12px] text-muted-foreground">
            Done notices are deleted after 30 days.
          </p>
        ) : null}
      </>
    );
  }

  return (
    <AgentPagePane
      page="notices"
      icon={Bell}
      title="Notices"
      count={count}
      countWords="new"
      backHref={backHref}
      actions={actions}
      tabs={tabs}
      status={status}
      scrollerRef={scroller}
    >
      {body}
      <ClearAllDialog
        open={clearing}
        onOpenChange={setClearing}
        count={toClear.count}
        more={toClear.more}
        finalFocus={settingsButton}
      />
      <NoticeSettingsSheet open={settingsOpen} onOpenChange={setSettingsOpen} />
    </AgentPagePane>
  );
}
