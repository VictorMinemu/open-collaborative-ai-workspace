"use client";

import { NoticeTab } from "@ocw/contracts";
import { Bell } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { EmptyState } from "@/components/common/empty-state";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useNoticeCount, useNoticeLiveUpdates, useNotices } from "@/lib/notice-queries";
import { AgentPagePane } from "../agent-page-pane";
import { noticesPath } from "../model";
import { NoticeRow } from "./notice-row";

const TAB_LABEL: Readonly<Record<NoticeTab, string>> = { open: "Open", snoozed: "Snoozed", done: "Done" };

/** `?tab=` as a tab; Open for anything else. */
export function noticeTabOf(value: string | null): NoticeTab {
  const parsed = NoticeTab.safeParse(value);
  return parsed.success ? parsed.data : "open";
}

/**
 * `/agent/notices` (07.24 D-05, D-07; UI-SPEC § 6): the person's notices from their agents, automations, tasks,
 * reminders and the system, in Open, Snoozed and Done tabs (URL state `?tab=`).
 */
export function NoticesPage({ backHref }: { backHref: string | null }) {
  const router = useRouter();
  const tab = noticeTabOf(useSearchParams().get("tab"));
  useNoticeLiveUpdates();
  const count = useNoticeCount().data?.unseen ?? 0;
  const list = useNotices(tab);
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];

  const tabs = (
    <Tabs
      value={tab}
      onValueChange={(v) => {
        const next = noticeTabOf(String(v));
        router.replace(next === "open" ? noticesPath : `${noticesPath}?tab=${next}`, { scroll: false });
      }}
    >
      <TabsList aria-label="Notices" data-testid="notices-tabs">
        {NoticeTab.options.map((t) => (
          <TabsTrigger key={t} value={t} data-value={t} className="max-lg:px-4">
            {TAB_LABEL[t]}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );

  return (
    <AgentPagePane
      page="notices"
      icon={Bell}
      title="Notices"
      count={count}
      countWords="new"
      backHref={backHref}
      tabs={tabs}
      status=""
    >
      {list.isSuccess && items.length === 0 ? (
        <div data-testid="notices-empty">
          <EmptyState
            icon={Bell}
            title="You're all caught up"
            description="Notices from your agents, automations and tasks show up here."
          />
        </div>
      ) : (
        <ul aria-label={`${TAB_LABEL[tab]} notices`} className="grid gap-px divide-y">
          {items.map((n) => (
            <NoticeRow key={n.id} notice={n} tab={tab} />
          ))}
        </ul>
      )}
    </AgentPagePane>
  );
}
