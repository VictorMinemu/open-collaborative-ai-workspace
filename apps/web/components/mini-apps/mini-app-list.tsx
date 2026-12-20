"use client";

import type { MiniAppDraftSummary, MiniAppSummary } from "@ocw/contracts";
import { ChevronRight, ClipboardList, FileText, PanelsTopLeft, Search } from "lucide-react";
import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { draftLink, useAppDrafts, useAppIndex } from "@/lib/mini-app-queries";
import { useMe } from "@/lib/queries";

export const audienceLabel = {
  team: "Shared with your team",
  person: "Shared with you",
  organization: "Shared with the organization",
  management: "Management only",
};
const icons = { form: ClipboardList, page: PanelsTopLeft, widget: PanelsTopLeft };
const rowStyle =
  "flex min-h-14 min-w-0 items-center gap-3 py-3 text-sm focus-visible:rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
function match(title: string, filter: string) {
  return title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase());
}
function Empty() {
  return <p className="py-6 text-muted-foreground text-sm">No mini apps to show.</p>;
}

export function MiniAppRows({ apps, filter }: { apps: MiniAppSummary[]; filter: string }) {
  const rows = apps.filter((app) => match(app.title, filter));
  if (!rows.length) return <Empty />;
  return (
    <ul aria-label="Published apps" className="divide-y">
      {rows.map((app) => {
        const Icon = icons[app.kind];
        const action = app.active && app.audience !== "management" ? "Open app" : "Manage app";
        return (
          <li key={app.scope.appId}>
            <Link prefetch={false} href={"/mini-apps/" + app.scope.appId} className={rowStyle}>
              <Icon aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
              <span className="grid min-w-0 flex-1 gap-1">
                <span className="wrap-anywhere font-medium">{app.title}</span>
                <span className="text-muted-foreground text-xs">
                  Release {app.number} · {app.active ? audienceLabel[app.audience] : "Withdrawn"}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1 font-medium text-primary-text text-sm">
                {action}
                <ChevronRight className="size-4" aria-hidden="true" />
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
function DraftRows({ items, filter }: { items: MiniAppDraftSummary[]; filter: string }) {
  const state = { private: "Private", pending: "In review", rejected: "Rejected", published: "Published" };
  const rows = items.filter((d) => match(d.title, filter));
  if (!rows.length) return <Empty />;
  return (
    <ul className="divide-y" aria-label="Drafts">
      {rows.map((d) => (
        <li key={d.versionId}>
          <Link prefetch={false} href={draftLink(d.appId, d.versionId)} className={rowStyle}>
            <FileText aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
            <span className="grid min-w-0 flex-1 gap-1">
              <span className="wrap-anywhere font-medium">{d.title}</span>
              <span className="text-muted-foreground text-xs">
                {state[d.state]} · Version {d.digest.slice(0, 12)}…
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-1 font-medium text-primary-text">
              Review draft
              <ChevronRight className="size-4" aria-hidden="true" />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

// Keep the last navigation position in memory, scoped to the current signed-in session. Never
// store row data, drafts, a mount handle or the filter in a URL or persistent browser storage.
type ListPosition = { session: string; scroll: number; filter: string; tab: string };
let position: ListPosition | undefined;

export function MiniAppList() {
  const session = useMe().data?.sessionId;
  const index = useAppIndex(true);
  const [tab, setTab] = useState(() =>
    session && position?.session === session ? position.tab : "published",
  );
  const [filter, setFilter] = useState(() =>
    session && position?.session === session ? position.filter : "",
  );
  const draftsAllowed = !!index.data?.canDraft;
  const inDrafts = tab === "drafts" && draftsAllowed;
  const drafts = useAppDrafts(inDrafts);
  const list = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const loading = index.isPending || (inDrafts && drafts.isPending);
  useLayoutEffect(() => {
    if (!session || !list.current || mounted.current || loading) return;
    mounted.current = true;
    if (position?.session === session) list.current.scrollTop = position.scroll;
    position = undefined;
  }, [loading, session]);
  if (index.isError || (inDrafts && drafts.isError))
    return (
      <p className="flex-1 text-sm" role="alert">
        This app is unavailable.
      </p>
    );
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {draftsAllowed && (
          <Tabs
            value={inDrafts ? "drafts" : "published"}
            onValueChange={(v) => setTab(String(v))}
            variant="underline"
          >
            <TabsList aria-label="Mini apps">
              <TabsTrigger className="min-h-11" value="published">
                Published
              </TabsTrigger>
              <TabsTrigger className="min-h-11" value="drafts">
                Drafts
              </TabsTrigger>
            </TabsList>
          </Tabs>
        )}
        <label className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:max-w-xs">
          <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <input
            aria-label="Search mini apps"
            placeholder="Search mini apps"
            className="min-w-0 flex-1 bg-transparent text-base outline-none sm:text-sm"
            type="search"
            maxLength={120}
            value={filter}
            onChange={(e) => setFilter(e.currentTarget.value)}
          />
        </label>
      </div>
      <div
        ref={list}
        className="min-h-0 flex-1 overflow-y-auto px-1"
        onClickCapture={(e) => {
          if (session && e.target instanceof Element && e.target.closest("a"))
            position = { session, filter, tab, scroll: e.currentTarget.scrollTop };
        }}
      >
        {loading ? (
          <p className="py-5 text-muted-foreground text-sm" role="status">
            Checking access…
          </p>
        ) : inDrafts ? (
          <DraftRows items={drafts.data?.drafts ?? []} filter={filter} />
        ) : (
          <MiniAppRows apps={index.data?.apps ?? []} filter={filter} />
        )}
      </div>
    </section>
  );
}
