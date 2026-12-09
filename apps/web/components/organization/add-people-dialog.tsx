"use client";

import { type AddUnitMemberOutcome, type Member, ROLE_LABELS, type UnitKind } from "@ocw/contracts";
import { Check, Search, UserPlus } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useAddUnitMembers } from "@/lib/org-queries";
import { useMembers } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { KIND_META, type UnitNode } from "./unit-meta";

/** "Add people" (nothing chosen) · "Add 1 person" · "Add {n} people". */
export function addPeopleLabel(n: number): string {
  if (n === 0) return "Add people";
  return n === 1 ? "Add 1 person" : `Add ${n} people`;
}

/** A new selection with `userId` toggled; the others untouched (the selection is independent of the search). */
export function toggleSelection(selected: ReadonlySet<string>, userId: string): ReadonlySet<string> {
  const next = new Set(selected);
  if (next.has(userId)) next.delete(userId);
  else next.add(userId);
  return next;
}

const addable = (m: Member, existing: readonly string[]) =>
  m.status === "active" && !existing.includes(m.userId);

/** Active organization members not yet in the unit, by name, matching the search on name or email. */
export function addPeopleCandidates(
  members: readonly Member[],
  existing: readonly string[],
  query: string,
): Member[] {
  const q = query.trim().toLowerCase();
  return members
    .filter((m) => addable(m, existing))
    .filter((m) => !q || m.displayName.toLowerCase().includes(q) || (m.email ?? "").toLowerCase().includes(q))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/** The dialog description; a project adds that its people see its sessions (UI-SPEC § 5.1). */
export function addPeopleDescription(projectNote?: string): string {
  const base = "They join as members. A lead or admin can make someone a lead afterwards.";
  return projectNote ? `${base} They also see ${projectNote}'s sessions.` : base;
}

/** Why one person was not added, in plain words (`AddUnitMemberOutcome.code`). */
function refusalReason(code: string | undefined, kind: UnitKind): string {
  switch (code) {
    case "already_member":
      return `already in this ${KIND_META[kind].label.toLowerCase()}`;
    case "not_a_member":
      return "no longer in the organization";
    case "forbidden_lead":
    case "lead_requires_role":
    case "forbidden":
      return "not allowed";
    default:
      return "the server refused";
  }
}

const andList = (names: readonly string[]) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * The batch's outcome in one sentence (R10): "Added 2 people to Marketing", "Added Leo Park to Marketing", or, when
 * someone was refused, "Added 1. Couldn't add Mia Chen: already in this team." (people grouped by reason).
 */
export function summarizeAddResults(
  results: readonly AddUnitMemberOutcome[],
  namesById: ReadonlyMap<string, string>,
  unit: { name: string; kind: UnitKind },
): string {
  const nameOf = (userId: string) => namesById.get(userId) ?? "someone";
  const added = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  if (failed.length === 0) {
    const [only] = added;
    return added.length === 1 && only
      ? `Added ${nameOf(only.userId)} to ${unit.name}`
      : `Added ${added.length} people to ${unit.name}`;
  }
  const byReason = new Map<string, string[]>();
  for (const f of failed) {
    const reason = refusalReason(f.code, unit.kind);
    byReason.set(reason, [...(byReason.get(reason) ?? []), nameOf(f.userId)]);
  }
  const why = [...byReason].map(([reason, names]) => `${andList(names)}: ${reason}`).join("; ");
  return `${added.length > 0 ? `Added ${added.length}. ` : ""}Couldn't add ${why}.`;
}

/**
 * Add people to a unit (07.22 WZE-05, UI-SPEC § 4.3): choose several, add them in one request. The same dialog for
 * Settings › Organization, the team page and the project page. A partial failure keeps the refused people chosen and
 * says why; the API decides each person.
 */
export function AddPeopleDialog({
  open,
  onOpenChange,
  unit,
  existing,
  projectNote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  unit: UnitNode;
  existing: readonly string[];
  /** The project's name when the unit is a project: its people also see its sessions. */
  projectNote?: string | undefined;
}) {
  const members = useMembers();
  const add = useAddUnitMembers(unit.id);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [alert, setAlert] = useState<string | null>(null);

  // Every opening starts fresh: no search, nobody chosen, no old message (Escape keeps nothing).
  useEffect(() => {
    if (open) {
      setQuery("");
      setSelected(new Set());
      setAlert(null);
    }
  }, [open]);

  const all = members.data?.members;
  // Someone who joined meanwhile (or left the organization) drops out of the selection.
  const chosen = useMemo(() => {
    if (!all) return selected;
    const ok = new Set(all.filter((m) => addable(m, existing)).map((m) => m.userId));
    return new Set([...selected].filter((id) => ok.has(id)));
  }, [all, existing, selected]);
  const candidates = addPeopleCandidates(all ?? [], existing, query);
  const anyoneLeft = (all ?? []).some((m) => addable(m, existing));

  function submit() {
    const ids = [...chosen];
    if (ids.length === 0) return;
    setAlert(null);
    add.mutate(ids, {
      onSuccess: ({ results }) => {
        const names = new Map((all ?? []).map((m) => [m.userId, m.displayName]));
        const summary = summarizeAddResults(results, names, unit);
        const refused = results.filter((r) => !r.ok).map((r) => r.userId);
        if (refused.length === 0) {
          toast.success(summary);
          onOpenChange(false);
          return;
        }
        setSelected(new Set(refused));
        setAlert(summary);
      },
      onError: (err) => toast.error(errorMessage(err)),
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="add-people-dialog" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="break-words">Add people to {unit.name}</DialogTitle>
          <DialogDescription>{addPeopleDescription(projectNote)}</DialogDescription>
        </DialogHeader>
        <AddPeopleView
          unitName={unit.name}
          candidates={candidates}
          anyoneLeft={anyoneLeft}
          loading={members.isLoading}
          query={query}
          onQueryChange={setQuery}
          selected={chosen}
          onToggle={(userId) => {
            setSelected((s) => toggleSelection(s, userId));
            setAlert(null);
          }}
          onClear={() => setSelected(new Set())}
          alert={alert}
          pending={add.isPending}
          onSubmit={submit}
          onCancel={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

export interface AddPeopleViewProps {
  unitName: string;
  /** The people shown for the current search (`addPeopleCandidates`). */
  candidates: readonly Member[];
  /** Someone can still be added at all (otherwise "Everyone is already in …"). */
  anyoneLeft: boolean;
  loading: boolean;
  query: string;
  onQueryChange: (q: string) => void;
  selected: ReadonlySet<string>;
  onToggle: (userId: string) => void;
  onClear: () => void;
  /** A partial failure, shown inline until the selection changes. */
  alert: string | null;
  pending: boolean;
  onSubmit: () => void;
  onCancel: () => void;
}

/** The dialog body over its state (search, checkbox rows, count, alert, footer), so it renders in a unit test. */
export function AddPeopleView({
  unitName,
  candidates,
  anyoneLeft,
  loading,
  query,
  onQueryChange,
  selected,
  onToggle,
  onClear,
  alert,
  pending,
  onSubmit,
  onCancel,
}: AddPeopleViewProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const n = selected.size;

  // ↓ from the search moves to the first row; Tab then walks the rows (independent checkboxes, not a radio group).
  function onSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "ArrowDown") return;
    const first = listRef.current?.querySelector<HTMLButtonElement>('[data-testid="add-person"]');
    if (first) {
      e.preventDefault();
      first.focus();
    }
  }

  return (
    <>
      <div className="grid gap-2">
        <div className="relative">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            placeholder="Search by name or email"
            aria-label="Search people"
            data-testid="add-people-search"
            autoComplete="off"
            className="h-10 pl-9 max-md:h-11 max-md:text-base"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={onSearchKeyDown}
          />
        </div>
        <p
          aria-live="polite"
          className="min-h-5 text-muted-foreground text-xs"
          data-testid="add-people-count"
        >
          {n > 0 ? (
            <>
              {n} selected ·{" "}
              <button
                type="button"
                onClick={onClear}
                className="rounded font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40 max-md:inline-flex max-md:min-h-11 max-md:min-w-11 max-md:items-center max-md:justify-center"
              >
                Clear
              </button>
            </>
          ) : null}
        </p>
      </div>
      <DialogBody className="-mt-3 min-h-40">
        {loading ? (
          <div className="grid gap-1">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-2 py-2">
                <Skeleton className="size-4 rounded-[4px]" />
                <Skeleton className="size-9 rounded-full" />
                <Skeleton className="h-3.5 w-40" />
              </div>
            ))}
          </div>
        ) : candidates.length === 0 ? (
          <p className="px-2 py-10 text-center text-muted-foreground text-sm">
            {anyoneLeft ? `No one matches “${query.trim()}”` : `Everyone is already in ${unitName}`}
          </p>
        ) : (
          <ul ref={listRef} className="grid gap-0.5" aria-label="People you can add">
            {candidates.map((m) => {
              const checked = selected.has(m.userId);
              return (
                <li key={m.userId}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    aria-label={`${m.displayName}, ${ROLE_LABELS[m.role]}`}
                    data-testid="add-person"
                    data-user-id={m.userId}
                    onClick={() => onToggle(m.userId)}
                    className={cn(
                      "flex min-h-12 w-full items-center gap-3 rounded-lg px-2 py-2 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/40",
                      checked && "bg-brand-soft/40",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input transition-colors",
                        checked && "border-primary bg-primary text-primary-foreground",
                      )}
                    >
                      {checked ? <Check className="size-3" strokeWidth={3} /> : null}
                    </span>
                    <UserAvatar name={m.displayName} src={m.avatarUrl} seed={m.userId} className="size-9" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-sm">{m.displayName}</span>
                      <span className="block truncate text-muted-foreground text-xs">
                        {ROLE_LABELS[m.role]}
                        {m.email ? ` · ${m.email}` : ""}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </DialogBody>
      {alert ? (
        <p
          role="alert"
          data-testid="add-people-alert"
          className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[13px] text-destructive"
        >
          {alert}
        </p>
      ) : null}
      {n === 0 ? (
        <p id="add-people-hint" className="-mt-2 text-muted-foreground text-xs md:sr-only">
          Choose at least one person
        </p>
      ) : null}
      <DialogFooter>
        <Button variant="outline" className="max-md:h-11" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          data-testid="add-people-submit"
          className="max-md:h-11"
          disabled={n === 0 || pending}
          aria-describedby={n === 0 ? "add-people-hint" : undefined}
          onClick={onSubmit}
        >
          {pending ? <Spinner /> : <UserPlus />}
          {addPeopleLabel(n)}
        </Button>
      </DialogFooter>
    </>
  );
}
