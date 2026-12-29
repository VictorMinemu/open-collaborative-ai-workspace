"use client";

import {
  formatMinor,
  type HrHistory,
  type HrLogEntry,
  type HrLogKind,
  type HrPayoutStatus,
  type HrPerson,
  type HrProfileError,
  type HrProfileView,
  type HrTerms,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Pencil, Plus, UserX } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage, isApiError } from "@/lib/api";
import { useDecideApproval } from "@/lib/approval-queries";
import { clockFormat } from "@/lib/clock";
import {
  dateLabel,
  instantDateLabel,
  payoutStatusLabel,
  periodLabel,
  termsAmountLine,
} from "@/lib/hr-format";
import {
  correctedIds,
  currentTermsOf,
  inputsKindOf,
  personStatusLabel,
  routeIdOf,
  termsOrder,
  todayIso,
} from "@/lib/hr-people";
import {
  hrProfileKeys,
  profileFieldErrors,
  usePersonProfile,
  useSavePersonProfile,
} from "@/lib/hr-profile-queries";
import {
  hrKeys,
  useHrAccess,
  useHrGroups,
  useHrHistory,
  useHrLog,
  useHrPerson,
  useHrRaiseRules,
  useHrRoutes,
  useHrSettings,
  useHrTerms,
} from "@/lib/hr-queries";
import { useMembers } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { HR_TABLE, HrEmptyLine, HrSection, TOUCH } from "./hr-section";
import { InputsPanel } from "./inputs-form";
import { InvitePanel } from "./invite-panel";
import { ProfileFormView, type ProfileFormViewProps, pendingDecision, profilePut } from "./my-profile";
import { ManagersOnly } from "./people-directory";
import { PersonEditDialog } from "./person-edit-dialog";
import { TermsDialog, type TermsDraft, weeklyHoursText } from "./terms-dialog";
import { RaiseRulesList, TermsTimeline, timelineRows } from "./terms-timeline";

export type PersonTab = "profile" | "terms" | "payments" | "log" | "inputs";

const TABS: readonly { id: PersonTab; label: string }[] = [
  { id: "profile", label: "Profile" },
  { id: "terms", label: "Terms" },
  { id: "payments", label: "Payments" },
  { id: "log", label: "Log" },
  { id: "inputs", label: "Inputs" },
];

/** Profile · Terms · Payments · Log, plus Inputs for people paid by day, hour, unit or invoice (D-22). */
export function personTabsFor(showInputs: boolean): { id: PersonTab; label: string }[] {
  return TABS.filter((t) => t.id !== "inputs" || showInputs);
}

/** The tab named in `?tab=`, if this person has it; Profile otherwise. */
export function parsePersonTab(raw: string | undefined, showInputs: boolean): PersonTab {
  return personTabsFor(showInputs).find((t) => t.id === raw)?.id ?? "profile";
}

/** The person's sections as links (`?tab=`), so a tab is shareable and Back works; 44 px on phones. */
export function PersonTabsNav({
  personId,
  current,
  showInputs,
}: {
  personId: string;
  current: PersonTab;
  showInputs: boolean;
}) {
  return (
    <nav
      aria-label="Person sections"
      data-testid="hr-person-tabs"
      className="flex gap-1 overflow-x-auto rounded-xl bg-muted p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {personTabsFor(showInputs).map((t) => (
        <Link
          key={t.id}
          href={t.id === "profile" ? `/hr/people/${personId}` : `/hr/people/${personId}?tab=${t.id}`}
          scroll={false}
          aria-current={t.id === current ? "page" : undefined}
          data-testid={`hr-person-tab-${t.id}`}
          className={cn(
            "inline-flex h-11 min-w-0 flex-1 shrink-0 items-center justify-center whitespace-nowrap rounded-lg px-3 font-medium text-muted-foreground text-sm outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:h-9 sm:flex-none",
            t.id === current && "bg-background text-foreground shadow-xs dark:bg-input/40",
          )}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

const STATUS_VARIANT: Record<HrPerson["status"], "success" | "warning" | "outline"> = {
  active: "success",
  onboarding: "warning",
  left: "outline",
};

/**
 * Name, account ("No account" or the member), groups as chips and the status (Hibob/BambooHR profile header), with
 * Edit when the page gives an edit action (managers).
 */
export function PersonHeader({
  person,
  account,
  groupNames,
  onEdit,
}: {
  person: HrPerson;
  /** The linked member's name; null when the person has no workspace account. */
  account: string | null;
  groupNames: readonly string[];
  onEdit?: () => void;
}) {
  return (
    <header
      className="grid gap-3 rounded-2xl border bg-card px-4 py-4 shadow-xs sm:px-5"
      data-testid="hr-person-header"
    >
      <Link
        href="/hr/people"
        className="-ml-2 inline-flex h-11 w-fit items-center gap-1.5 rounded-md px-2 text-muted-foreground text-sm outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 sm:h-8"
      >
        <ArrowLeft aria-hidden className="size-4" />
        All people
      </Link>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="grid min-w-0 gap-1">
          <h2 className="break-words font-semibold text-xl tracking-tight">{person.displayName}</h2>
          <p className="text-muted-foreground text-sm">
            {person.userId === null ? "No account" : `Workspace account: ${account ?? "a former member"}`}
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Badge variant={STATUS_VARIANT[person.status]} className="w-fit">
            {personStatusLabel(person.status)}
          </Badge>
          {onEdit ? (
            <Button
              variant="outline"
              className={cn(TOUCH, "w-full sm:w-auto")}
              onClick={onEdit}
              data-testid="hr-person-edit"
            >
              <Pencil />
              Edit
            </Button>
          ) : null}
        </div>
      </div>
      {groupNames.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label="Groups">
          {groupNames.map((g) => (
            <li key={g}>
              <Badge variant="secondary">{g}</Badge>
            </li>
          ))}
        </ul>
      ) : null}
    </header>
  );
}

function Detail({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 sm:grid-cols-[10rem_1fr] sm:gap-3">
      <dt className="text-muted-foreground text-sm">{term}</dt>
      <dd className="break-words text-sm">{children}</dd>
    </div>
  );
}

/** Profile: the record's own fields, read-only here. */
export function ProfileDetails({
  person,
  account,
  groupNames,
  currentPay = null,
  orgTimeZone,
}: {
  person: HrPerson;
  account: string | null;
  groupNames: readonly string[];
  /** The terms in force today in words ("1,240.00 USD a month"), or null while unknown or without terms. */
  currentPay?: string | null;
  /** The organization's HR zone, named when the person has none of their own (07.20 D-22). */
  orgTimeZone?: string | undefined;
}) {
  return (
    <HrSection title="Profile" testId="hr-person-profile">
      <dl className="grid gap-3">
        <Detail term="Name">{person.displayName}</Detail>
        <Detail term="Workspace account">
          {person.userId === null ? "No account" : (account ?? "A former member")}
        </Detail>
        <Detail term="Status">{personStatusLabel(person.status)}</Detail>
        <Detail term="Current pay">{currentPay ?? "—"}</Detail>
        <Detail term="Start date">{person.startDate ? dateLabel(person.startDate) : "—"}</Detail>
        <Detail term="End date">{person.endDate ? dateLabel(person.endDate) : "—"}</Detail>
        <Detail term="Groups">{groupNames.join(", ") || "—"}</Detail>
        <Detail term="Time zone">
          {person.timeZone ??
            (orgTimeZone ? `Same as the organization (${orgTimeZone})` : "Same as the organization")}
        </Detail>
        <Detail term="Notes">{person.notes || "—"}</Detail>
      </dl>
    </HrSection>
  );
}

/**
 * The Profile tab (managers): 07.21's Onboarding box first (invitation, account, profile progress), then the 07.19
 * record fields unchanged, then the person's personal details when given (07.21-12, D-22, D-28).
 */
export function ProfileTabLayout({
  onboarding,
  details,
  personal,
}: {
  onboarding: ReactNode;
  details: ReactNode;
  personal?: ReactNode;
}) {
  return (
    <div className="grid gap-4" data-testid="hr-person-profile-tab">
      {onboarding}
      {details}
      {personal ?? null}
    </div>
  );
}

/**
 * Personal details (07.21-12, D-22, PD-06, PD-07): the person's profile fields as a manager edits them, the same form
 * the person fills in My HR › Profile in manager mode. A save is confirmed at once, `via manager`, and listed in the
 * person's history (who and how, never a value).
 */
export function PersonalDetailsView(props: Omit<ProfileFormViewProps, "mode">) {
  return (
    <section
      aria-labelledby="hr-personal-details-heading"
      className="grid gap-3"
      data-testid="hr-personal-details"
    >
      <div className="grid gap-0.5 px-1">
        <h2 id="hr-personal-details-heading" className="font-semibold text-[15px] tracking-tight">
          Personal details
        </h2>
        <p className="text-muted-foreground text-sm">
          What the person gave for HR. You can complete or correct it; they see who changed it.
        </p>
      </div>
      <ProfileFormView {...props} mode="manager" />
    </section>
  );
}

/** The container: `GET|PUT /hr/people/:id/profile` (managers) and the viewer's own waiting summary about the person. */
export function PersonalDetails({ personId, timeZone }: { personId: string; timeZone?: string | undefined }) {
  const profile = usePersonProfile(personId);
  const save = useSavePersonProfile(personId);
  const decide = useDecideApproval();
  const qc = useQueryClient();
  const [base, setBase] = useState<HrProfileView | undefined>(undefined);
  const [draft, setDraft] = useState<Record<string, string>>({});
  /** The version the draft was loaded from (07.21 review WR-04). */
  const [draftVersion, setDraftVersion] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<HrProfileError[]>([]);

  // Newer server values replace an untouched draft; edits in progress stay (on the version they were loaded from).
  if (profile.data && profile.data !== base) {
    setBase(profile.data);
    if (!dirty) {
      setDraft({ ...profile.data.values });
      setDraftVersion(profile.data.currentVersionId);
    }
  }

  if (profile.isPending) return <Skeleton className="h-64 rounded-2xl" />;
  if (profile.isError) {
    return (
      <SectionError
        what="the personal details"
        onRetry={() => void profile.refetch()}
        retrying={profile.isFetching}
      />
    );
  }
  const view = profile.data;
  const fieldErrors = profileFieldErrors(save.error);
  return (
    <PersonalDetailsView
      view={view}
      draft={draft}
      errors={errors}
      formError={save.isError && fieldErrors.length === 0 ? errorMessage(save.error) : null}
      saving={save.isPending}
      deciding={decide.isPending}
      {...(timeZone ? { timeZone } : {})}
      onDecide={(outcome) => {
        if (!view.pending) return;
        decide.mutate(pendingDecision(view.pending, outcome), {
          onSuccess: (out) => {
            if (out.status === "applied" || out.status === "approved") toast.success("Profile updated");
            else if (out.status === "denied") toast.success("Summary turned down. Fix the values here.");
            else toast.error("This summary is no longer waiting. Reload the page.");
          },
          onError: (err) => toast.error(errorMessage(err)),
          onSettled: () => void qc.invalidateQueries({ queryKey: hrProfileKeys.all }),
        });
      }}
      onChange={(key, value) => {
        setDirty(true);
        setDraft((d) => ({ ...d, [key]: value }));
        setErrors((list) => list.filter((e) => e.key !== key));
      }}
      onSave={() =>
        save.mutate(profilePut(view, draft, draftVersion), {
          onSuccess: (saved) => {
            setDirty(false);
            setErrors([]);
            setDraft({ ...saved.values });
            setDraftVersion(saved.currentVersionId);
            // The Onboarding box and the directory read the profile's state too.
            void qc.invalidateQueries({ queryKey: hrKeys.person(personId) });
            void qc.invalidateQueries({ queryKey: hrKeys.people });
            toast.success(saved.state === "complete" ? "Saved. The profile is complete." : "Saved");
          },
          onError: (err) => setErrors(profileFieldErrors(err)),
        })
      }
    />
  );
}

const PAYOUT_VARIANT: Record<HrPayoutStatus, "success" | "warning" | "destructive" | "outline"> = {
  paid: "success",
  pending: "warning",
  problem: "destructive",
  void: "outline",
};

/** Payments: every payout of the person's confirmed months, newest first (`GET /hr/people/:id/history`). */
export function PaymentsTable({ history, timeZone }: { history: HrHistory; timeZone?: string }) {
  const payouts = history.periods.flatMap((p) => p.payouts);
  if (payouts.length === 0) {
    return (
      <HrEmptyLine testId="hr-person-payments-empty">
        No payments yet. Confirmed months show here.
      </HrEmptyLine>
    );
  }
  const paidOn = (iso: string | null) => (iso ? instantDateLabel(iso, timeZone) : "—");
  return (
    <>
      <div className={HR_TABLE.wrap}>
        <table className={HR_TABLE.table}>
          <caption className="sr-only">Payments, newest first</caption>
          <thead className={HR_TABLE.head}>
            <tr>
              {["Period", "Route", "Amount", "Status", "Paid on"].map((h) => (
                <th key={h} scope="col" className={cn(HR_TABLE.th, h === "Amount" && "text-right")}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className={HR_TABLE.body}>
            {payouts.map((p) => (
              <tr key={p.payoutId}>
                <th scope="row" className={cn(HR_TABLE.td, "text-left font-medium")}>
                  {periodLabel(p.period)}
                </th>
                <td className={HR_TABLE.td}>{p.routeName}</td>
                <td className={cn(HR_TABLE.td, "text-right tabular-nums")}>
                  {formatMinor(p.amountMinor, p.currency)}
                </td>
                <td className={HR_TABLE.td}>
                  <Badge variant={PAYOUT_VARIANT[p.status]}>{payoutStatusLabel(p.status)}</Badge>
                </td>
                <td className={cn(HR_TABLE.td, "whitespace-nowrap")}>{paidOn(p.paidAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className={HR_TABLE.stacked} data-testid="hr-person-payments-stacked">
        {payouts.map((p) => (
          <li key={p.payoutId} className="grid gap-1 px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <span className="font-medium text-sm">{periodLabel(p.period)}</span>
              <Badge variant={PAYOUT_VARIANT[p.status]}>{payoutStatusLabel(p.status)}</Badge>
            </div>
            <p className="text-sm tabular-nums">{formatMinor(p.amountMinor, p.currency)}</p>
            <p className="text-muted-foreground text-xs">
              {p.routeName}
              {p.paidAt ? ` · Paid on ${paidOn(p.paidAt)}` : ""}
            </p>
          </li>
        ))}
      </ul>
    </>
  );
}

const LOG_KIND: Record<HrLogKind, string> = {
  terms: "Terms",
  raise_rule: "Raise rule",
  inputs: "Month inputs",
  adjustment: "Adjustment",
  payout: "Payment",
};

function when(iso: string, timeZone?: string): string {
  const time = clockFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
  return `${instantDateLabel(iso, timeZone)}, ${time}`;
}

/** Log: the person's HR events, newest first, each with who did it (managers only, `GET /hr/people/:id/log`). */
export function LogList({
  entries,
  byName,
  timeZone,
}: {
  entries: readonly HrLogEntry[];
  byName: (entry: HrLogEntry) => string;
  timeZone?: string;
}) {
  if (entries.length === 0)
    return <HrEmptyLine testId="hr-person-log-empty">Nothing logged yet.</HrEmptyLine>;
  const sorted = [...entries].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return (
    <ol className="grid divide-y" data-testid="hr-person-log">
      {sorted.map((e) => (
        <li key={`${e.kind}-${e.refId}-${e.at}`} className="grid gap-1 px-4 py-3 sm:px-5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <Badge variant="secondary">{LOG_KIND[e.kind]}</Badge>
            {e.period ? <span className="text-muted-foreground">{periodLabel(e.period)}</span> : null}
            <time dateTime={e.at} className="ml-auto text-muted-foreground tabular-nums">
              {when(e.at, timeZone)}
            </time>
          </div>
          <p className="break-words text-sm">{e.summary}</p>
          <p className="text-muted-foreground text-xs">By {byName(e)}</p>
        </li>
      ))}
    </ol>
  );
}

function PersonSkeleton() {
  return (
    <div aria-busy className="grid gap-4" data-testid="hr-person-loading">
      <Skeleton className="h-32 rounded-2xl" />
      <Skeleton className="h-11 rounded-xl" />
      <Skeleton className="h-64 rounded-2xl" />
    </div>
  );
}

function SectionError({ what, onRetry, retrying }: { what: string; onRetry: () => void; retrying: boolean }) {
  return (
    <div className="rounded-2xl border bg-card">
      <ServerUnreachable title={`Couldn't load ${what}`} onRetry={onRetry} retrying={retrying} />
    </div>
  );
}

/** The row Add change starts from: the current one, else the first scheduled one (basis, route, benefits). */
function startingPoint(terms: readonly HrTerms[], today: string): HrTerms | null {
  const corrected = correctedIds(terms);
  return (
    currentTermsOf(terms, today) ?? terms.filter((t) => !corrected.has(t.id)).sort(termsOrder)[0] ?? null
  );
}

function draftFrom(row: HrTerms | null): Partial<TermsDraft> | undefined {
  if (!row) return undefined;
  return {
    basis: row.basis,
    currency: row.currency,
    routeId: row.routeId,
    paidVacations: row.paidVacations,
    paidHolidays: row.paidHolidays,
    // 07.20: a new row without the weekly hours would drop the current override, so it carries over.
    ...(row.weeklyMinutes != null ? { weeklyHours: weeklyHoursText(row.weeklyMinutes) } : {}),
  };
}

/**
 * A person's page (07.19 D-03, D-11, D-22; HR managers): header, then Profile · Terms · Payments · Log as URL tabs.
 * Every number comes from the API; "Current" is only how the timeline is shown.
 */
export function PersonPage({ personId, tab: rawTab }: { personId: string; tab: string | undefined }) {
  const access = useHrAccess();
  const manager = access.data?.manager ?? false;
  const person = useHrPerson(personId);
  const terms = useHrTerms(personId, manager);
  const groups = useHrGroups(manager);
  const routes = useHrRoutes(manager);
  const members = useMembers();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const settings = useHrSettings(manager);
  const today = todayIso();
  const start = startingPoint(terms.data ?? [], today);
  const routeId = routeIdOf(start, person.data?.groupIds ?? [], groups.data ?? []);
  const routeKind = routes.data?.find((r) => r.id === routeId)?.kind ?? null;
  const inputsKind = inputsKindOf(start?.basis ?? null, routeKind);
  // While the timeline loads, a `?tab=inputs` link keeps its tab (a skeleton shows until the kind is known).
  const loadingKind = terms.isPending || groups.isPending || routes.isPending;
  const showInputs = inputsKind !== null || (loadingKind && rawTab === "inputs");
  const tab = parsePersonTab(rawTab, showInputs);
  const history = useHrHistory(personId, manager && tab === "payments");
  const log = useHrLog(personId, manager && tab === "log");
  const rules = useHrRaiseRules(personId, manager && tab === "terms");

  if (access.isPending || person.isPending) return <PersonSkeleton />;
  if (!manager)
    return <ManagersOnly what="Only HR managers see people's records. Your own record is in My HR." />;
  if (person.isError) {
    if (isApiError(person.error, 404)) {
      return (
        <div className="rounded-2xl border bg-card shadow-xs">
          <EmptyState
            icon={UserX}
            title="Person not found"
            description="They may have been removed, or the link is wrong."
            className="py-12"
          >
            <Button variant="outline" className={TOUCH} render={<Link href="/hr/people" />}>
              All people
            </Button>
          </EmptyState>
        </div>
      );
    }
    return (
      <SectionError what="this person" onRetry={() => void person.refetch()} retrying={person.isFetching} />
    );
  }

  const p = person.data;
  const names = new Map((members.data?.members ?? []).map((m) => [m.userId, m.displayName]));
  const account = p.userId ? (names.get(p.userId) ?? null) : null;
  const groupName = new Map((groups.data ?? []).map((g) => [g.id, g.name]));
  const groupNames = p.groupIds.map((id) => groupName.get(id)).filter((n): n is string => n !== undefined);
  const hrAgentId = access.data?.agentId ?? null;
  const who = (userId: string | null, agentId: string | null) =>
    agentId
      ? agentId === hrAgentId
        ? "HR agent"
        : "A bot"
      : userId
        ? (names.get(userId) ?? "A former member")
        : "—";

  const inForce = terms.data ? currentTermsOf(terms.data, today) : null;
  const currentPay = inForce ? (inForce.basis === "invoice" ? "By invoice" : termsAmountLine(inForce)) : null;

  return (
    <div className="grid gap-4" data-testid="hr-person">
      <PersonHeader person={p} account={account} groupNames={groupNames} onEdit={() => setEditing(true)} />
      <PersonTabsNav personId={personId} current={tab} showInputs={showInputs} />
      {tab === "profile" ? (
        <ProfileTabLayout
          onboarding={<InvitePanel personId={personId} timeZone={settings.data?.timeZone} />}
          details={
            <ProfileDetails
              person={p}
              account={account}
              groupNames={groupNames}
              currentPay={currentPay}
              orgTimeZone={settings.data?.timeZone}
            />
          }
          personal={<PersonalDetails personId={personId} timeZone={settings.data?.timeZone} />}
        />
      ) : null}
      {tab === "terms" ? (
        <HrSection
          title="Terms"
          description="Pay history, oldest first. Changes are added, never overwritten."
          testId="hr-person-terms"
          bodyClassName="p-0 sm:p-0"
          action={
            <Button className={TOUCH} onClick={() => setAdding(true)}>
              <Plus />
              Add change
            </Button>
          }
        >
          {terms.isPending ? (
            <Skeleton className="m-4 h-32 sm:m-5" />
          ) : terms.isError ? (
            <HrEmptyLine>Couldn't load the terms. Reload the page to try again.</HrEmptyLine>
          ) : (
            <TermsTimeline
              rows={timelineRows(terms.data, today, (t) => who(t.createdBy, t.createdByAgentId))}
            />
          )}
          {rules.data ? (
            <RaiseRulesList rules={rules.data} groupName={(id) => groupName.get(id) ?? null} />
          ) : null}
        </HrSection>
      ) : null}
      {tab === "payments" ? (
        <HrSection title="Payments" testId="hr-person-payments" bodyClassName="p-0 sm:p-0">
          {history.isPending ? (
            <Skeleton className="m-4 h-32 sm:m-5" />
          ) : history.isError ? (
            <HrEmptyLine>Couldn't load the payments. Reload the page to try again.</HrEmptyLine>
          ) : (
            <PaymentsTable history={history.data} />
          )}
        </HrSection>
      ) : null}
      {tab === "log" ? (
        <HrSection
          title="Log"
          description="Newest first."
          testId="hr-person-log-section"
          bodyClassName="p-0 sm:p-0"
        >
          {log.isPending ? (
            <Skeleton className="m-4 h-32 sm:m-5" />
          ) : log.isError ? (
            <HrEmptyLine>Couldn't load the log. Reload the page to try again.</HrEmptyLine>
          ) : (
            <LogList
              entries={log.data}
              byName={(e) => (e.byUserId || e.byAgentId ? who(e.byUserId, e.byAgentId) : "System")}
            />
          )}
        </HrSection>
      ) : null}
      {tab === "inputs" ? (
        inputsKind ? (
          <InputsPanel
            personId={personId}
            kind={inputsKind}
            currency={start?.currency ?? "EUR"}
            today={today}
          />
        ) : (
          <Skeleton className="h-64 rounded-2xl" />
        )
      ) : null}
      <PersonEditDialog
        open={editing}
        onOpenChange={setEditing}
        person={p}
        members={members.data?.members ?? []}
        groups={groups.data ?? []}
      />
      <TermsDialog
        open={adding}
        onOpenChange={setAdding}
        personId={personId}
        personName={p.displayName}
        routes={routes.data ?? []}
        today={today}
        initialCurrency={start?.currency ?? "EUR"}
        initial={draftFrom(start)}
      />
    </div>
  );
}
