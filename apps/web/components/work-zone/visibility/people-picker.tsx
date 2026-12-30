"use client";

import type { AudienceOutsider, AudienceShare, WorkProjectPerson } from "@ocw/contracts";
import { Search, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { UserAvatar } from "@/components/ui/avatar";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  addPeopleLabel,
  inactiveLine,
  noMatchLine,
  outsiderNote,
  ownerRowName,
  PICK_PERSON_HINT,
  type PlaceContext,
  shareBlockedLine,
  shareConfirm,
} from "@/lib/session-visibility";
import { cn } from "@/lib/utils";

export interface PickerPerson extends WorkProjectPerson {
  /** Still has project access (someone who left stays stored but grants nothing, §1.5). */
  active: boolean;
}

export interface PeopleSearch {
  q: string;
  onQuery: (q: string) => void;
  /** The API's matches (people with project access only); undefined while nothing was asked yet. */
  results: readonly WorkProjectPerson[] | undefined;
  searching: boolean;
  /** ADR-0199: matching colleagues without the project, and how they get it (the API's answer for this viewer). */
  outside?: readonly AudienceOutsider[] | undefined;
  share?: AudienceShare | undefined;
}

/**
 * The People picker (UI-SPEC §1.3), under the People row: the owner first (always sees it), then the chosen people
 * with a remove button, then one search field restricted by the API to people with project access, whose options
 * render inline (never an overlay, so nothing clips inside the popover or the sheet). Every pick and remove applies at
 * once (the panel saves it); nobody chosen yet shows the hint and saves nothing. Colleagues without the project are
 * found too (ADR-0199): on the viewer's own computer picking one asks, in place, before the project is shared with them;
 * elsewhere the list says who can let them in. The combobox markup is the AI-chat
 * share picker's (`share-people.tsx`), without teams or "Everyone".
 */
export function PeoplePicker({
  owner,
  chosen,
  place,
  search,
  busy,
  sheet,
  onPick,
  onRemove,
  onShare,
  addPeopleHref,
  draft = false,
  initialOpen = false,
  initialSharing = null,
}: {
  owner: { userId: string; name: string | null; viewerIsOwner: boolean };
  chosen: readonly PickerPerson[];
  place: PlaceContext;
  search: PeopleSearch;
  /** The person whose change is being saved. */
  busy: string | null;
  sheet: boolean;
  onPick: (p: WorkProjectPerson) => void;
  onRemove: (userId: string) => void;
  /** Shares the project with this person and adds them, after the confirmation. False = it failed. */
  onShare?: ((p: WorkProjectPerson) => Promise<boolean>) | undefined;
  /** The team project's page, for a viewer who may add people to it. */
  addPeopleHref?: string | undefined;
  /** The session does not exist yet: only the project is shared now. */
  draft?: boolean;
  /** Tests render the option list and the confirmation without focus. */
  initialOpen?: boolean;
  initialSharing?: WorkProjectPerson | null;
}) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(initialOpen);
  const [active, setActive] = useState(0);
  const taken = new Set([owner.userId, ...chosen.map((p) => p.userId)]);
  const [sharing, setSharing] = useState(initialSharing);
  const share = search.share;
  const blocked = share ? shareBlockedLine(share, place) : null;
  const eligible = (search.results ?? []).filter((p) => !taken.has(p.userId));
  const outside = (search.outside ?? []).filter((p) => !taken.has(p.userId));
  const canShare = share?.kind === "folder" && !!onShare;
  const options: Array<WorkProjectPerson & { outsider?: true }> = [
    ...eligible,
    ...(canShare ? outside.filter((p) => p.canOpen).map((p) => ({ ...p, outsider: true as const })) : []),
  ];
  // People who can't be picked here are only shown for a typed name, with the reason.
  const others = search.q.trim() === "" ? [] : canShare ? outside.filter((p) => !p.canOpen) : outside;
  // Nothing to show for an empty field with nobody left to add; a typed name that matches nobody says so.
  const showOptions =
    open && !sharing && search.results !== undefined && (options.length > 0 || search.q.trim() !== "");
  const label = addPeopleLabel(place);
  const anyActive = chosen.some((p) => p.active);

  const pick = (p: WorkProjectPerson & { outsider?: true }) => {
    if (p.outsider) {
      setOpen(false);
      setSharing(p);
      return;
    }
    onPick(p);
    search.onQuery("");
    setActive(0);
  };

  return (
    <div data-testid="people-picker" className="grid min-w-0 gap-1 pr-4 pb-2 pl-16">
      <ul aria-label="People who can see it" className="grid min-w-0 gap-px">
        <li className="flex min-h-11 min-w-0 items-center gap-2 px-1.5 md:min-h-9">
          <UserAvatar name={owner.name ?? "Owner"} seed={owner.userId} className="size-6 text-[10px]" />
          <span className="min-w-0 flex-1 truncate text-sm" title={owner.name ?? undefined}>
            {ownerRowName({ ownerName: owner.name, viewerIsOwner: owner.viewerIsOwner })}
          </span>
          <span className="shrink-0 text-muted-foreground text-xs">Owner</span>
        </li>
        {chosen.map((p) =>
          p.active ? (
            <li
              key={p.userId}
              data-user-id={p.userId}
              className="flex min-h-11 min-w-0 items-center gap-2 px-1.5 md:min-h-9"
            >
              <UserAvatar name={p.name} src={p.avatarUrl} seed={p.userId} className="size-6 text-[10px]" />
              <span className="min-w-0 flex-1 truncate text-sm" title={p.name}>
                {p.name}
              </span>
              <RemoveButton
                name={p.name}
                busy={busy === p.userId}
                onClick={() => onRemove(p.userId)}
                id={p.userId}
              />
            </li>
          ) : (
            <li
              key={p.userId}
              data-testid="visibility-inactive"
              data-user-id={p.userId}
              className="flex min-h-11 min-w-0 items-center gap-2 px-1.5 md:min-h-9"
            >
              <UserAvatar
                name={p.name}
                src={p.avatarUrl}
                seed={p.userId}
                className="size-6 text-[10px] opacity-50 grayscale"
              />
              <span className="grid min-w-0 flex-1 leading-tight">
                <span
                  className="truncate text-muted-foreground text-sm line-through decoration-muted-foreground/40"
                  title={p.name}
                >
                  {p.name}
                </span>
                <span className="truncate text-muted-foreground text-xs">
                  {inactiveLine("person", place.projectName)}
                </span>
              </span>
              <RemoveButton
                name={p.name}
                busy={busy === p.userId}
                onClick={() => onRemove(p.userId)}
                id={p.userId}
              />
            </li>
          ),
        )}
      </ul>
      <div className="flex min-w-0 items-center gap-1.5 rounded-lg border bg-background px-2 focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/25 dark:bg-input/25">
        {search.searching ? (
          <Spinner className="ml-0.5 size-4 text-muted-foreground" />
        ) : (
          <Search aria-hidden className="ml-0.5 size-4 shrink-0 text-muted-foreground" />
        )}
        <input
          ref={inputRef}
          data-testid="people-input"
          role="combobox"
          aria-expanded={showOptions}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showOptions && options[active] ? `${listId}-${active}` : undefined}
          aria-label={label}
          placeholder={label}
          value={search.q}
          onChange={(e) => {
            setSharing(null);
            search.onQuery(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={(e) => {
            setOpen(true);
            // A phone's keyboard covers the lower half of the sheet: keep the field in view (§1.6).
            const el = e.currentTarget;
            if (sheet) window.setTimeout(() => el.scrollIntoView({ block: "nearest" }), 300);
          }}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && open) {
              // The first Escape closes the options; the next one closes the panel.
              if (showOptions) {
                e.stopPropagation();
                setOpen(false);
              }
              return;
            }
            if (!showOptions || options.length === 0) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const step = e.key === "ArrowDown" ? 1 : -1;
              setActive((i) => (i + step + options.length) % options.length);
            } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              const p = options[active] ?? options[0];
              if (p) pick(p);
            }
          }}
          autoComplete="off"
          spellCheck={false}
          className={cn(
            "min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground/70",
            sheet ? "h-11 text-base" : "h-9 text-sm max-md:h-11 max-md:text-base",
          )}
        />
      </div>
      {showOptions ? (
        <div
          id={listId}
          role="listbox"
          aria-label={label}
          className="scrollbar-thin grid max-h-48 gap-px overflow-y-auto rounded-lg border bg-popover p-1"
        >
          {options.length === 0 && others.length === 0 ? (
            search.searching ? (
              <div className="flex justify-center py-2 text-muted-foreground">
                <Spinner className="size-4" />
              </div>
            ) : (
              <p className="px-2 py-2 text-muted-foreground text-xs">
                {noMatchLine(place, search.q, search.outside !== undefined)}
              </p>
            )
          ) : (
            options.map((p, i) => (
              <button
                key={p.userId}
                id={`${listId}-${i}`}
                type="button"
                role="option"
                aria-selected={i === active}
                data-testid={`people-option-${p.userId}`}
                tabIndex={-1}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(p)}
                className={cn(
                  "flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left outline-none transition-colors hover:bg-accent md:min-h-9",
                  i === active && "bg-accent/70",
                )}
              >
                <UserAvatar name={p.name} src={p.avatarUrl} seed={p.userId} className="size-6 text-[10px]" />
                <PersonName name={p.name} note={p.outsider ? outsiderNote(place, true) : null} />
              </button>
            ))
          )}
          {others.map((p) => (
            <div
              key={p.userId}
              role="option"
              aria-disabled="true"
              aria-selected={false}
              tabIndex={-1}
              data-testid={`people-outside-${p.userId}`}
              className="flex min-h-11 w-full min-w-0 items-center gap-2 px-2 md:min-h-9"
            >
              <UserAvatar
                name={p.name}
                src={p.avatarUrl}
                seed={p.userId}
                className="size-6 text-[10px] opacity-60"
              />
              <PersonName name={p.name} note={outsiderNote(place, p.canOpen)} muted />
            </div>
          ))}
        </div>
      ) : null}
      {others.length > 0 && blocked ? (
        <div data-testid="people-share-blocked" className="grid justify-items-start gap-0.5 px-1.5">
          <p className="text-muted-foreground text-xs leading-snug">{blocked}</p>
          {share?.kind === "team" && share.canAdd && addPeopleHref ? (
            <Link
              href={addPeopleHref}
              // The field's blur would close the list, and this line with it, before the click lands.
              onMouseDown={(e) => e.preventDefault()}
              className={cn(buttonVariants({ variant: "link", size: "sm" }), "h-8 px-0 text-xs max-md:h-11")}
            >
              Open {place.projectName}
            </Link>
          ) : null}
        </div>
      ) : null}
      {sharing && onShare ? (
        <ShareProjectConfirm
          person={sharing}
          place={place}
          draft={draft}
          onCancel={() => {
            setSharing(null);
            inputRef.current?.focus();
          }}
          onConfirm={async () => {
            if (!(await onShare(sharing))) return;
            setSharing(null);
            search.onQuery("");
            setActive(0);
          }}
        />
      ) : null}
      {anyActive || sharing ? null : (
        <p className="px-1.5 text-muted-foreground text-xs">{PICK_PERSON_HINT}</p>
      )}
    </div>
  );
}

function PersonName({ name, note, muted }: { name: string; note: string | null; muted?: boolean }) {
  return (
    <span className="grid min-w-0 flex-1 leading-tight">
      <span className={cn("truncate text-sm", muted && "text-muted-foreground")} title={name}>
        {name}
      </span>
      {note ? <span className="truncate text-muted-foreground text-xs">{note}</span> : null}
    </span>
  );
}

/**
 * Before a project is shared from here (ADR-0199): what exactly the person gets, and one button. It takes the focus as a
 * group, so the Enter that picked the person never confirms too.
 */
function ShareProjectConfirm({
  person,
  place,
  draft,
  onCancel,
  onConfirm,
}: {
  person: WorkProjectPerson;
  place: PlaceContext;
  draft: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const copy = shareConfirm(person.name, place, draft);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would nest a second legend in the choices' fieldset.
    <div
      ref={ref}
      role="group"
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-text`}
      data-testid="share-project-confirm"
      className="-ml-12 grid gap-2 rounded-lg border bg-muted/50 p-3 text-xs leading-snug outline-none"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || busy) return;
        e.stopPropagation();
        onCancel();
      }}
    >
      <p id={`${id}-title`} className="break-words font-semibold text-sm">
        {copy.title}
      </p>
      <div id={`${id}-text`} className="grid gap-2 text-muted-foreground">
        <p>{copy.intro}</p>
        <ul className="grid list-disc gap-1 pl-4">
          {copy.gets.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p>{copy.outro}</p>
        {copy.note ? <p>{copy.note}</p> : null}
      </div>
      <div className="flex flex-wrap justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="max-md:h-11"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          className="max-md:h-11"
          disabled={busy}
          data-testid="share-project-confirm-button"
          onClick={async () => {
            setBusy(true);
            try {
              await onConfirm();
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? <Spinner className="size-3.5" /> : null}
          {copy.confirm}
        </Button>
      </div>
    </div>
  );
}

function RemoveButton({
  id,
  name,
  busy,
  onClick,
}: {
  id: string;
  name: string;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      data-testid={`people-remove-${id}`}
      aria-label={`Remove ${name}`}
      onClick={onClick}
      className="text-muted-foreground max-md:size-11"
    >
      {busy ? <Spinner className="size-3" /> : <X />}
    </Button>
  );
}
