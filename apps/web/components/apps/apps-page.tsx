"use client";

import type { AppCard } from "@ocw/contracts";
import { LayoutGrid, Plus, RotateCcw, Search } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage, isApiError } from "@/lib/api";
import { appPath, useAppLive, useApps, useAskAgent, useUndeleteApp } from "@/lib/app-queries";
import { useMe } from "@/lib/queries";
import { relativeTime } from "@/lib/utils";
import { reachLabel } from "./app-page";
import { ShareAppDialog } from "./app-share-dialog";

/** Starting points, not templates: each opens the agent with a request the person finishes in their own words. */
const IDEAS = [
  { icon: "🐞", label: "Issue tracker" },
  { icon: "🚚", label: "Truck log" },
  { icon: "💶", label: "Weekly budget" },
  { icon: "📋", label: "Inspection form" },
] as const;

export function AppCards({ apps, viewer }: { apps: AppCard[]; viewer: string | null }) {
  const [sharing, setSharing] = useState<AppCard | null>(null);
  return (
    <>
      {sharing ? <ShareAppDialog app={sharing} close={() => setSharing(null)} /> : null}
      <ul aria-label="Mini apps" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {apps.map((app) => {
          const mine = !!viewer && app.owner?.id === viewer;
          // An administrator sees that a private app exists, and cannot open it.
          const closed = app.role === null;
          const body = (
            <>
              <span
                aria-hidden
                className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-secondary text-2xl leading-none"
              >
                {app.icon}
              </span>
              <span className="grid min-w-0 flex-1 gap-0.5">
                <span className="truncate font-medium text-sm">{app.name}</span>
                {app.description ? (
                  <span className="line-clamp-2 text-muted-foreground text-[13px] leading-snug">
                    {app.description}
                  </span>
                ) : null}
                <span className="truncate text-muted-foreground text-xs">
                  {closed
                    ? app.ownerLeft
                      ? `${app.owner?.name ?? "Its owner"} left · choose who keeps it`
                      : `Made by ${app.owner?.name ?? "someone"} · not shared with you`
                    : `${reachLabel(app.reach, app.owner?.name, mine)} · ${relativeTime(app.updatedAt)}`}
                </span>
              </span>
            </>
          );
          const box = "flex h-full min-h-20 items-center gap-3 rounded-xl border bg-card p-3.5";
          return (
            <li key={app.id}>
              {closed ? (
                <button
                  type="button"
                  onClick={() => setSharing(app)}
                  className={`${box} w-full text-left opacity-70 outline-none transition-colors hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/40`}
                >
                  {body}
                </button>
              ) : (
                <Link
                  href={appPath(app.id)}
                  prefetch={false}
                  className={`${box} outline-none transition-colors hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/40`}
                >
                  {body}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Deleted({ apps }: { apps: AppCard[] }) {
  const undelete = useUndeleteApp();
  return (
    <details className="group">
      <summary className="flex min-h-11 w-fit cursor-pointer items-center text-muted-foreground text-sm hover:text-foreground">
        Recently deleted ({apps.length})
      </summary>
      <ul className="divide-y">
        {apps.map((app) => (
          <li key={app.id} className="flex min-h-14 items-center gap-3 text-sm">
            <span aria-hidden>{app.icon}</span>
            <span className="min-w-0 flex-1 truncate">{app.name}</span>
            <Button
              size="sm"
              variant="outline"
              className="max-md:h-11"
              disabled={undelete.isPending}
              onClick={() => undelete.mutate(app.id, { onError: (e) => toast.error(errorMessage(e)) })}
            >
              <RotateCcw /> Bring back
            </Button>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Mini apps (ADR-0173). `older` holds the apps made before it, and shows itself only when there are any. */
export function AppsPage({ older }: { older: ReactNode }) {
  const apps = useApps();
  useAppLive(null);
  const viewer = useMe({ enabled: false }).data?.user.id ?? null;
  const agent = useAskAgent();
  const [filter, setFilter] = useState("");
  // A workspace that has not been updated yet knows only the older apps.
  const before = isApiError(apps.error, 404);
  const deleted = useApps({ deleted: true, enabled: !!apps.data?.canCreate });
  const all = apps.data?.apps ?? [];
  const wanted = filter.trim().toLocaleLowerCase();
  const rows = all.filter((a) => `${a.name} ${a.description}`.toLocaleLowerCase().includes(wanted));
  const canCreate = !!apps.data?.canCreate;
  const who = agent.agentName ?? "your agent";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title="Mini apps"
        actions={
          canCreate && all.length > 0 ? (
            <Button size="sm" className="max-md:h-11" onClick={() => agent.create()}>
              <Plus /> New app
            </Button>
          ) : null
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-6">
        {before ? null : apps.isPending ? (
          <div
            role="status"
            aria-label="Loading mini apps"
            className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3"
          >
            {[0, 1, 2].map((n) => (
              <Skeleton key={n} className="h-20 rounded-xl" />
            ))}
          </div>
        ) : apps.isError ? (
          <div className="flex flex-col items-start gap-3">
            <p role="alert" className="text-sm">
              {errorMessage(apps.error)}
            </p>
            <Button variant="outline" className="min-h-11" onClick={() => void apps.refetch()}>
              Try again
            </Button>
          </div>
        ) : all.length === 0 ? (
          <EmptyState
            icon={LayoutGrid}
            title={canCreate ? "Make your first mini app" : "No mini apps yet"}
            description={
              canCreate
                ? `Tell ${who} what you need and it makes the app. You can change it later the same way.`
                : "The apps your colleagues share with you appear here."
            }
          >
            {canCreate ? (
              <>
                <Button className="min-h-11 w-full sm:w-auto" onClick={() => agent.create()}>
                  <Plus /> Make an app
                </Button>
                <div className="flex w-full flex-wrap justify-center gap-2 pt-1">
                  {IDEAS.map((idea) => (
                    <Button
                      key={idea.label}
                      variant="outline"
                      size="sm"
                      className="rounded-full max-md:h-11"
                      onClick={() => agent.idea(idea.label)}
                    >
                      <span aria-hidden>{idea.icon}</span> {idea.label}
                    </Button>
                  ))}
                </div>
              </>
            ) : null}
          </EmptyState>
        ) : (
          <>
            {all.length > 8 ? (
              <label className="flex min-h-11 w-full min-w-0 shrink-0 items-center gap-2 rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring sm:max-w-xs">
                <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <input
                  aria-label="Search mini apps"
                  placeholder="Search"
                  type="search"
                  className="min-w-0 flex-1 bg-transparent text-base outline-none sm:text-sm"
                  value={filter}
                  onChange={(e) => setFilter(e.currentTarget.value)}
                />
              </label>
            ) : null}
            {rows.length ? (
              <AppCards apps={rows} viewer={viewer} />
            ) : (
              <p className="py-6 text-muted-foreground text-sm">Nothing matches “{filter.trim()}”.</p>
            )}
          </>
        )}
        {deleted.data?.apps.length ? <Deleted apps={deleted.data.apps} /> : null}
        {older}
      </div>
    </div>
  );
}
