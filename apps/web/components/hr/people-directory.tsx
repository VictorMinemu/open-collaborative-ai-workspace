"use client";

import type {
  HrGroup,
  HrInviteIssue,
  HrOnboardingSummary,
  HrPayRoute,
  HrPersonListItem,
  HrPersonStatus,
  HrTerms,
} from "@ocw/contracts";
import { ChevronRight, Lock, Plus, Search } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { dateLabel, termsAmountLine } from "@/lib/hr-format";
import { personStatusLabel, routeIdOf } from "@/lib/hr-people";
import { useHrAccess, useHrGroups, useHrPeople, useHrRoutes } from "@/lib/hr-queries";
import { useMembers } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { HR_TABLE, HrEmptyLine, HrSection, TOUCH } from "./hr-section";
import { PersonDialog } from "./person-dialog";

export const EMPTY_PEOPLE_LINE = "No people yet. Add the first person to start a pay run.";
export const NO_MATCH_LINE = "No one matches. Clear the search or pick another chip.";

/** One directory row, already in words (the view only renders it). */
export interface DirectoryRow {
  id: string;
  name: string;
  /** "No account", the member's name, or "A former member". */
  account: string;
  groupIds: string[];
  groups: string[];
  statusKey: HrPersonStatus;
  status: string;
  /** "1,240.00 USD a month", "By invoice", "No terms yet", "Starts 1 Mar 2027", "…" while loading. */
  pay: string;
  route: string;
  /** 07.21-12: the onboarding in words ("Invited", "Linked · 2 missing", …); null when the list carries none. */
  onboarding?: string | null;
  /** 07.21-12: an open invitation or an unfinished profile of someone still here (the Needs onboarding chip). */
  needsOnboarding?: boolean;
}

/** Why no invitation exists, short, for the directory (the person's page says it in full). */
const ISSUE_SHORT: Record<HrInviteIssue, string> = {
  not_allowed: "needs someone who can invite",
  already_member: "already a member",
  account_exists: "has an account",
  failed: "could not be created",
};

/**
 * 07.21-12 (D-28, PD-06): a person's onboarding in words, from the server's summary (the browser never decides
 * completeness): "No account", "Invited", "Invite expired", "Linked · profile complete", "Linked · 2 missing",
 * "Not invited: <reason>". Null when the list carries no summary (an older server).
 */
export function onboardingLabel(o: HrOnboardingSummary | undefined): string | null {
  if (!o) return null;
  if (o.linked) {
    if (o.profile === "complete") return "Linked · profile complete";
    if (o.profile === "no_fields") return "Linked";
    const missing = o.missingCount ?? 0;
    return missing > 0 ? `Linked · ${missing} missing` : "Linked · profile not started";
  }
  switch (o.invitation) {
    case "pending":
      return "Invited";
    case "expired":
      return "Invite expired";
    case "accepted":
      return "Accepted · not linked";
    case "unavailable":
      return o.issue ? `Not invited: ${ISSUE_SHORT[o.issue]}` : "Not invited";
    default:
      return "No account";
  }
}

/** Someone still here with an open invitation, a refused one, or a linked account whose profile is unfinished. */
function needsOnboarding(o: HrOnboardingSummary | undefined, status: HrPersonStatus): boolean {
  if (!o || status === "left") return false;
  if (o.linked) return o.profile === "not_started" || o.profile === "incomplete";
  return o.invitation !== "none";
}

function payLine(current: HrTerms | null, next: HrTerms | null): string {
  if (current) return current.basis === "invoice" ? "By invoice" : termsAmountLine(current);
  return next ? `Starts ${dateLabel(next.effectiveFrom)}` : "No terms yet";
}

/**
 * The directory in words: account, groups, status, current pay and route of each person (display only, D-03). The
 * terms in force and the next row come with the list (`GET /hr/people`, decided by the server), one request in all.
 */
export function directoryRows(input: {
  people: readonly HrPersonListItem[];
  groups: readonly HrGroup[];
  routes: readonly HrPayRoute[];
  memberName: (userId: string) => string | null;
}): DirectoryRow[] {
  const groupName = new Map(input.groups.map((g) => [g.id, g.name]));
  const routeName = new Map(input.routes.map((r) => [r.id, r.name]));
  return input.people.map((p) => {
    const current = p.currentTerms;
    const routeId = routeIdOf(current, p.groupIds, input.groups);
    return {
      id: p.id,
      name: p.displayName,
      account: p.userId === null ? "No account" : (input.memberName(p.userId) ?? "A former member"),
      groupIds: p.groupIds,
      groups: p.groupIds.map((id) => groupName.get(id)).filter((n): n is string => n !== undefined),
      statusKey: p.status,
      status: personStatusLabel(p.status),
      pay: payLine(current, p.nextTerms),
      route: routeId ? (routeName.get(routeId) ?? "—") : "—",
      onboarding: onboardingLabel(p.onboarding),
      needsOnboarding: needsOnboarding(p.onboarding, p.status),
    };
  });
}

export interface PeopleFilter {
  query: string;
  groupId: string | null;
  status: HrPersonStatus | null;
  /** 07.21-12: only people who still need onboarding. */
  needsOnboarding?: boolean;
}

const NO_FILTER: PeopleFilter = { query: "", groupId: null, status: null };

/** Client-side search (name or account, any case) and the group and status chips. */
export function filterPeople(rows: readonly DirectoryRow[], f: PeopleFilter): DirectoryRow[] {
  const q = f.query.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (q === "" || r.name.toLowerCase().includes(q) || r.account.toLowerCase().includes(q)) &&
      (f.groupId === null || r.groupIds.includes(f.groupId)) &&
      (f.status === null || r.statusKey === f.status) &&
      (!f.needsOnboarding || r.needsOnboarding === true),
  );
}

const STATUS_VARIANT: Record<HrPersonStatus, "secondary" | "warning" | "outline"> = {
  active: "secondary",
  onboarding: "warning",
  left: "outline",
};

function StatusBadge({ row }: { row: DirectoryRow }) {
  return <Badge variant={STATUS_VARIANT[row.statusKey]}>{row.status}</Badge>;
}

function Chip({ pressed, onClick, children }: { pressed: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "inline-flex h-11 items-center rounded-full border px-4 font-medium text-sm outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:h-8 sm:px-3 sm:text-[13px]",
        pressed
          ? "border-primary bg-primary text-primary-foreground"
          : "bg-background text-foreground hover:bg-accent",
      )}
    >
      {children}
    </button>
  );
}

function AddPersonButton({ onAdd, variant }: { onAdd: () => void; variant?: "default" | "outline" }) {
  return (
    <Button className={TOUCH} variant={variant} onClick={onAdd}>
      <Plus />
      Add person
    </Button>
  );
}

/**
 * People (07.19 D-02, D-11; Hibob/BambooHR directory): a labelled search box, group and status chips (they wrap, never
 * scroll sideways) and a plain table from `sm`, stacked rows on phones. One primary action: Add person.
 */
export function PeopleDirectoryView({
  rows,
  groups,
  onAdd,
  initialFilter = NO_FILTER,
}: {
  rows: readonly DirectoryRow[];
  groups: readonly HrGroup[];
  onAdd: () => void;
  initialFilter?: PeopleFilter;
}) {
  const [filter, setFilter] = useState<PeopleFilter>(initialFilter);
  const shown = filterPeople(rows, filter);
  const set = (p: Partial<PeopleFilter>) => setFilter((f) => ({ ...f, ...p }));
  const live = groups.filter((g) => g.archivedAt === null);
  const withOnboarding = rows.some((r) => r.onboarding != null);
  const heads = withOnboarding
    ? ["Name", "Account", "Group", "Status", "Onboarding", "Current pay", "Route"]
    : ["Name", "Account", "Group", "Status", "Current pay", "Route"];

  if (rows.length === 0) {
    return (
      <HrSection title="People" testId="hr-people">
        <div className="grid justify-items-center gap-4 py-4">
          <HrEmptyLine testId="hr-people-empty">{EMPTY_PEOPLE_LINE}</HrEmptyLine>
          <AddPersonButton onAdd={onAdd} />
        </div>
      </HrSection>
    );
  }

  return (
    <HrSection
      title="People"
      description={`${rows.length} ${rows.length === 1 ? "person" : "people"}, with or without a workspace account.`}
      testId="hr-people"
      bodyClassName="p-0 sm:p-0"
      action={<AddPersonButton onAdd={onAdd} />}
    >
      <div className="grid gap-3 border-b px-4 py-3.5 sm:px-5">
        <div className="grid gap-1.5">
          <Label htmlFor="hr-people-search">Search people</Label>
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              id="hr-people-search"
              type="search"
              autoComplete="off"
              placeholder="Name or account"
              value={filter.query}
              onChange={(e) => set({ query: e.target.value })}
              className={cn(TOUCH, "pl-9")}
            />
          </div>
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by group">
          <Chip pressed={filter.groupId === null} onClick={() => set({ groupId: null })}>
            All groups
          </Chip>
          {live.map((g) => (
            <Chip key={g.id} pressed={filter.groupId === g.id} onClick={() => set({ groupId: g.id })}>
              {g.name}
            </Chip>
          ))}
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by status">
          {(["active", "left"] as const).map((s) => (
            <Chip
              key={s}
              pressed={filter.status === s}
              onClick={() => set({ status: filter.status === s ? null : s })}
            >
              {personStatusLabel(s)}
            </Chip>
          ))}
          {withOnboarding ? (
            <Chip
              pressed={filter.needsOnboarding === true}
              onClick={() => set({ needsOnboarding: !filter.needsOnboarding })}
            >
              Needs onboarding
            </Chip>
          ) : null}
        </div>
      </div>
      {shown.length === 0 ? (
        <HrEmptyLine testId="hr-people-no-match">{NO_MATCH_LINE}</HrEmptyLine>
      ) : (
        <>
          <div className={HR_TABLE.wrap}>
            <table className={HR_TABLE.table}>
              <caption className="sr-only">People</caption>
              <thead className={HR_TABLE.head}>
                <tr>
                  {heads.map((h) => (
                    <th key={h} scope="col" className={HR_TABLE.th}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className={HR_TABLE.body}>
                {shown.map((r) => (
                  <tr
                    key={r.id}
                    data-testid="hr-person-row"
                    className={cn("hover:bg-muted/30", r.statusKey === "left" && "text-muted-foreground")}
                  >
                    <th scope="row" className={cn(HR_TABLE.td, "text-left font-medium")}>
                      <Link
                        href={`/hr/people/${r.id}`}
                        className="rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40"
                      >
                        {r.name}
                      </Link>
                    </th>
                    <td className={cn(HR_TABLE.td, r.account === "No account" && "text-muted-foreground")}>
                      {r.account}
                    </td>
                    <td className={HR_TABLE.td}>{r.groups.join(", ") || "—"}</td>
                    <td className={HR_TABLE.td}>
                      <StatusBadge row={r} />
                    </td>
                    {withOnboarding ? (
                      <td className={HR_TABLE.td} data-testid="hr-person-onboarding">
                        {r.onboarding ?? "—"}
                      </td>
                    ) : null}
                    <td className={cn(HR_TABLE.td, "tabular-nums")}>{r.pay}</td>
                    <td className={HR_TABLE.td}>{r.route}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className={HR_TABLE.stacked} data-testid="hr-people-stacked">
            {shown.map((r) => (
              <li key={r.id}>
                <Link
                  href={`/hr/people/${r.id}`}
                  className="flex min-h-11 items-center gap-3 px-4 py-3 outline-none hover:bg-muted/30 focus-visible:bg-muted/40"
                >
                  <span className="grid min-w-0 flex-1 gap-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-sm">{r.name}</span>
                      <StatusBadge row={r} />
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {r.account}
                      {r.groups.length > 0 ? ` · ${r.groups.join(", ")}` : ""}
                    </span>
                    <span className="text-sm tabular-nums">
                      {r.pay}
                      {r.route === "—" ? "" : <span className="text-muted-foreground"> · {r.route}</span>}
                    </span>
                    {r.onboarding ? (
                      <span className="text-muted-foreground text-xs">Onboarding: {r.onboarding}</span>
                    ) : null}
                  </span>
                  <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </HrSection>
  );
}

/** HR managers only: what non-managers see in place of a managers' tab (the API refuses them anyway). */
export function ManagersOnly({ what }: { what: string }) {
  return (
    <div className="rounded-2xl border bg-card shadow-xs">
      <EmptyState icon={Lock} title="HR managers only" description={what} className="py-12">
        <Button variant="outline" className={TOUCH} render={<Link href="/hr/me" />}>
          Open My HR
        </Button>
      </EmptyState>
    </div>
  );
}

export function PeopleSkeleton() {
  return (
    <div
      aria-busy
      className="grid gap-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5"
      data-testid="hr-people-loading"
    >
      <Skeleton className="h-6 w-32" />
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-8 w-64" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

/** HR › People (managers): the directory and Add person. Current pay and route come from each person's timeline. */
export function PeopleDirectory() {
  const access = useHrAccess();
  const manager = access.data?.manager ?? false;
  const people = useHrPeople(manager);
  const groups = useHrGroups(manager);
  const routes = useHrRoutes(manager);
  const members = useMembers();
  const [adding, setAdding] = useState(false);

  if (access.isPending || (manager && people.isPending)) return <PeopleSkeleton />;
  if (!manager)
    return <ManagersOnly what="Only HR managers see everyone's records. Your own record is in My HR." />;
  if (people.isError || !people.data) {
    return (
      <div className="rounded-2xl border bg-card">
        <ServerUnreachable
          title="Couldn't load people"
          onRetry={() => void people.refetch()}
          retrying={people.isFetching}
        />
      </div>
    );
  }

  const all = members.data?.members ?? [];
  const names = new Map(all.map((m) => [m.userId, m.displayName]));
  const linked = new Set(people.data.map((p) => p.userId));
  const pickable = all
    .filter((m) => m.status === "active" && !linked.has(m.userId))
    .map((m) => ({ userId: m.userId, displayName: m.displayName }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const rows = directoryRows({
    people: [...people.data].sort((a, b) => a.displayName.localeCompare(b.displayName)),
    groups: groups.data ?? [],
    routes: routes.data ?? [],
    memberName: (id) => names.get(id) ?? (members.data ? null : "…"),
  });

  return (
    <div className="grid gap-4">
      <PeopleDirectoryView rows={rows} groups={groups.data ?? []} onAdd={() => setAdding(true)} />
      <PersonDialog
        open={adding}
        onOpenChange={setAdding}
        members={pickable}
        groups={groups.data ?? []}
        routes={routes.data ?? []}
      />
    </div>
  );
}
