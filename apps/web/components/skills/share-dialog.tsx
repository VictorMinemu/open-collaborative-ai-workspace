"use client";

import {
  type ShareSkillRequest,
  type SkillGrantLevel,
  STORE_SKILL_LIMITS,
  type UnitKind,
} from "@ocw/contracts";
import { BadgeCheck, Search, TriangleAlert, X } from "lucide-react";
import { type ReactNode, useId, useReducer, useRef, useState } from "react";
import { KindIcon } from "@/components/organization/unit-meta";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { TOUCH, WARNING_TONES } from "./save-version-dialog";

/**
 * 07.27 (D-18; UI-SPEC § 4.1; U-13, U-28): Share a personal skill. People and teams are staged first, each with a
 * level (Can use / Can edit), and nothing is sent until **Share**: one `onShare` with every staged row (C2: no notice
 * leaves before the person confirms). A version flagged as outside content replaces the picker with the U-28 sentence
 * and Mark as reviewed; at 50 grantees (a team counts once) the picker stops with the cap sentence. Already shared rows
 * come from the container (`sharedRows`: plan 22's `GrantRow`s). Names are text nodes. The server decides again.
 */

export const SHARE_CAP = STORE_SKILL_LIMITS.shareGrantees;

export interface ShareCandidate {
  kind: "user" | "unit";
  id: string;
  name: string;
  /** Teams: how many people it has. */
  memberCount?: number;
  /** Teams: the unit kind for its icon (default team). */
  unitKind?: UnitKind;
  /** People: their avatar. */
  avatarUrl?: string | null;
}

export interface StagedGrantee extends ShareCandidate {
  level: SkillGrantLevel;
}

export interface ShareStagingState {
  rows: readonly StagedGrantee[];
  /** The level the picker adds the next grantee with. */
  level: SkillGrantLevel;
}

export type ShareStagingAction =
  | { type: "stage"; grantee: ShareCandidate; level?: SkillGrantLevel }
  | { type: "unstage"; kind: "user" | "unit"; id: string }
  | { type: "level"; kind: "user" | "unit"; id: string; level: SkillGrantLevel }
  | { type: "pickLevel"; level: SkillGrantLevel }
  | { type: "reset" };

export const EMPTY_STAGING: ShareStagingState = { rows: [], level: "use" };

const same = (a: { kind: string; id: string }, b: { kind: string; id: string }) =>
  a.kind === b.kind && a.id === b.id;

/** Staging (U-13): add once, remove, change a row's level, set the picker's level, start over. */
export function shareStagingReducer(state: ShareStagingState, action: ShareStagingAction): ShareStagingState {
  switch (action.type) {
    case "stage":
      if (state.rows.some((r) => same(r, action.grantee))) return state;
      return { ...state, rows: [...state.rows, { ...action.grantee, level: action.level ?? state.level }] };
    case "unstage":
      return { ...state, rows: state.rows.filter((r) => !same(r, action)) };
    case "level":
      return { ...state, rows: state.rows.map((r) => (same(r, action) ? { ...r, level: action.level } : r)) };
    case "pickLevel":
      return { ...state, level: action.level };
    case "reset":
      return EMPTY_STAGING;
  }
}

/** The grants Share sends: each staged row's kind, id and level, in staging order. */
export function grantsOf(state: ShareStagingState): ShareSkillRequest["grants"] {
  return state.rows.map(({ kind, id, level }) => ({ kind, id, level }));
}

const LEVELS: readonly { value: SkillGrantLevel; label: string }[] = [
  { value: "use", label: "Can use" },
  { value: "edit", label: "Can edit" },
];
const LEVEL_ITEMS = LEVELS.map((l) => ({ value: l.value, label: l.label }));

const members = (n: number) => (n === 1 ? "1 person" : `${n} people`);

/** "Sales · 12 people" for a team; the name for a person. */
export function candidateLabel(c: ShareCandidate): string {
  return c.kind === "unit" && c.memberCount !== undefined ? `${c.name} · ${members(c.memberCount)}` : c.name;
}

function CandidateIcon({ c }: { c: ShareCandidate }) {
  return c.kind === "unit" ? (
    <KindIcon kind={c.unitKind ?? "team"} size="sm" />
  ) : (
    <UserAvatar name={c.name} src={c.avatarUrl ?? null} seed={c.id} className="size-6 text-[10px]" />
  );
}

function LevelSelect({
  value,
  label,
  testId,
  disabled,
  onChange,
  className,
}: {
  value: SkillGrantLevel;
  label: string;
  testId: string;
  disabled?: boolean;
  onChange: (level: SkillGrantLevel) => void;
  className?: string;
}) {
  return (
    <Select
      items={LEVEL_ITEMS}
      value={value}
      disabled={disabled}
      onValueChange={(v) => (v === "use" || v === "edit" ? onChange(v) : undefined)}
    >
      <SelectTrigger
        data-testid={testId}
        aria-label={label}
        className={cn("w-auto max-lg:h-11", className)}
      />
      <SelectContent>
        {LEVELS.map((l) => (
          <SelectItem key={l.value} value={l.value} className="max-md:min-h-11">
            <span className="grid">
              <span>{l.label}</span>
              {l.value === "edit" ? (
                <span className="text-muted-foreground text-xs">Can change it and save versions.</span>
              ) : null}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export interface ShareDialogProps {
  open: boolean;
  title: string;
  /** The version people would get came from outside content (D-12, U-28). */
  flagged: boolean;
  /** Grantees the skill already has (a team counts once). */
  grantCount: number;
  search: {
    q: string;
    onQuery: (q: string) => void;
    results: readonly ShareCandidate[];
    searching: boolean;
  };
  /** Controlled staging (the container keeps it); without it the dialog keeps its own. */
  staging?: { state: ShareStagingState; dispatch: (action: ShareStagingAction) => void };
  /** Grantees already shared with, hidden from the results ("user:<id>", "unit:<id>"). */
  sharedKeys?: readonly string[];
  /** Plan 22's `GrantRow`s, under "Already shared". */
  sharedRows?: ReactNode;
  pending: boolean;
  /** "Couldn't share the skill. Try again." or the offline sentence. */
  error?: string | null;
  onShare: (grants: ShareSkillRequest["grants"]) => void;
  onMarkReviewed: () => void;
  onOpenChange: (open: boolean) => void;
}

export function ShareDialog({
  open,
  title,
  flagged,
  grantCount,
  search,
  staging,
  sharedKeys = [],
  sharedRows,
  pending,
  error,
  onShare,
  onMarkReviewed,
  onOpenChange,
}: ShareDialogProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const listId = `skill-share-options-${uid}`;
  const capId = `skill-share-cap-${uid}`;
  const inputRef = useRef<HTMLInputElement>(null);
  const [own, ownDispatch] = useReducer(shareStagingReducer, EMPTY_STAGING);
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(0);
  if (!open) return null;

  const state = staging?.state ?? own;
  const dispatch = staging?.dispatch ?? ownDispatch;
  const full = grantCount + state.rows.length >= SHARE_CAP;
  const hidden = new Set([...sharedKeys, ...state.rows.map((r) => `${r.kind}:${r.id}`)]);
  const options = search.results.filter((c) => !hidden.has(`${c.kind}:${c.id}`));
  const showOptions =
    !full && (focused || search.q.trim() !== "") && (options.length > 0 || search.q.trim() !== "");
  const nothing = state.rows.length === 0;

  const pick = (c: ShareCandidate) => {
    dispatch({ type: "stage", grantee: c });
    search.onQuery("");
    setActive(0);
  };
  const close = () => {
    if (!staging) ownDispatch({ type: "reset" });
    onOpenChange(false);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !pending && close()}>
      <DialogContent
        data-testid="skill-share-dialog"
        initialFocus={flagged ? undefined : inputRef}
        className="sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle className="break-words">{`Share “${title}”`}</DialogTitle>
          <DialogDescription className="text-[13px]">
            Each person gets an offer to install it in their agents, Work Zone sessions and AI chats. People
            in a team you add get it too.
          </DialogDescription>
        </DialogHeader>

        {flagged ? (
          <div
            role="note"
            className={cn(
              "flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-3 py-2 text-[13px]",
              WARNING_TONES,
            )}
          >
            <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">Mark this version as reviewed before sharing it.</span>
            <Button
              type="button"
              variant="link"
              data-testid="skill-share-mark-reviewed"
              className="relative h-auto p-0 text-[13px] text-primary-text after:absolute after:-inset-3 lg:after:hidden"
              onClick={onMarkReviewed}
            >
              <BadgeCheck aria-hidden className="size-3.5" />
              Mark as reviewed
            </Button>
          </div>
        ) : (
          <div data-testid="skill-share-picker" className="grid gap-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <div className="relative min-w-0 flex-1">
                {search.searching ? (
                  <Spinner className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                ) : (
                  <Search
                    aria-hidden
                    className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
                  />
                )}
                <Input
                  ref={inputRef}
                  data-testid="skill-share-input"
                  role="combobox"
                  aria-expanded={showOptions}
                  aria-controls={listId}
                  aria-autocomplete="list"
                  aria-activedescendant={showOptions && options[active] ? `${listId}-${active}` : undefined}
                  aria-label="Add people or teams…"
                  aria-describedby={full ? capId : undefined}
                  placeholder="Add people or teams…"
                  value={search.q}
                  disabled={full || pending}
                  autoComplete="off"
                  spellCheck={false}
                  className={cn(TOUCH, "pl-8 max-lg:text-base")}
                  onFocus={() => setFocused(true)}
                  onBlur={() => setFocused(false)}
                  onChange={(e) => {
                    search.onQuery(e.currentTarget.value);
                    setActive(0);
                  }}
                  onKeyDown={(e) => {
                    if (!showOptions || options.length === 0) return;
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      const step = e.key === "ArrowDown" ? 1 : -1;
                      setActive((i) => (i + step + options.length) % options.length);
                    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      const c = options[active] ?? options[0];
                      if (c) pick(c);
                    } else if (e.key === "Escape") {
                      e.stopPropagation();
                      search.onQuery("");
                    }
                  }}
                />
              </div>
              <LevelSelect
                value={state.level}
                label="Level for the next person or team"
                testId="skill-share-level"
                disabled={full || pending}
                onChange={(level) => dispatch({ type: "pickLevel", level })}
              />
            </div>
            {showOptions ? (
              <div
                id={listId}
                role="listbox"
                aria-label="People and teams"
                className="scrollbar-thin grid max-h-48 gap-px overflow-y-auto rounded-lg border bg-popover p-1"
              >
                {options.length === 0 ? (
                  search.searching ? (
                    <div className="flex justify-center py-2 text-muted-foreground">
                      <Spinner className="size-4" />
                    </div>
                  ) : (
                    <p className="px-2 py-2 text-muted-foreground text-xs">{`No one matches “${search.q.trim()}”.`}</p>
                  )
                ) : (
                  options.map((c, i) => (
                    <button
                      key={`${c.kind}:${c.id}`}
                      id={`${listId}-${i}`}
                      type="button"
                      role="option"
                      aria-selected={i === active}
                      tabIndex={-1}
                      data-kind={c.kind}
                      className={cn(
                        "flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm outline-none md:min-h-9",
                        i === active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                      )}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setActive(i)}
                      onClick={() => pick(c)}
                    >
                      <CandidateIcon c={c} />
                      <span className="min-w-0 flex-1 truncate" title={c.name}>
                        {candidateLabel(c)}
                      </span>
                    </button>
                  ))
                )}
              </div>
            ) : null}
            {full ? (
              <p id={capId} className="text-[13px] text-muted-foreground">
                You can share a skill with up to 50 people and teams.
              </p>
            ) : null}
          </div>
        )}

        {state.rows.length > 0 ? (
          <section aria-labelledby={`${uid}-to-add`} className="grid gap-1">
            <h3
              id={`${uid}-to-add`}
              className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide"
            >
              To add
            </h3>
            <ul className="grid gap-px">
              {state.rows.map((r) => (
                <li
                  key={`${r.kind}:${r.id}`}
                  className="flex min-h-11 min-w-0 items-center gap-2 md:min-h-10"
                >
                  <CandidateIcon c={r} />
                  <span className="min-w-0 flex-1 truncate text-sm" title={r.name}>
                    {candidateLabel(r)}
                  </span>
                  <LevelSelect
                    value={r.level}
                    label={`Level for ${r.name}`}
                    testId="skill-share-row-level"
                    disabled={pending}
                    className="h-8"
                    onChange={(level) => dispatch({ type: "level", kind: r.kind, id: r.id, level })}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="skill-share-unstage"
                    aria-label={`Don't add ${r.name}`}
                    className="max-lg:size-11"
                    disabled={pending}
                    onClick={() => dispatch({ type: "unstage", kind: r.kind, id: r.id })}
                  >
                    <X aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {grantCount > 0 || sharedRows ? (
          <section aria-labelledby={`${uid}-shared`} className="grid gap-1">
            <h3
              id={`${uid}-shared`}
              className="font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide"
            >
              {`Already shared · ${grantCount} of ${SHARE_CAP}`}
            </h3>
            {sharedRows ? <ul className="grid gap-px">{sharedRows}</ul> : null}
          </section>
        ) : null}

        {error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="outline" className={TOUCH} disabled={pending} onClick={close}>
            Cancel
          </Button>
          <Button
            type="button"
            data-testid="skill-share-confirm"
            className={TOUCH}
            disabled={nothing || flagged || pending}
            onClick={() => {
              if (nothing || flagged || pending) return;
              onShare(grantsOf(state));
            }}
          >
            {pending ? <Spinner /> : null}
            Share
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
