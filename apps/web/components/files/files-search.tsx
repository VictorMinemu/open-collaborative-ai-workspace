"use client";

import { RotateCcw, Search } from "lucide-react";
import { type KeyboardEvent, type Ref, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import {
  type FilesSearchResult,
  type FilesTreeModel,
  searchFilesTree,
  type UploadsSearchAnswer,
} from "@/lib/files-tree";
import { cn } from "@/lib/utils";
import { filesIcon } from "./files-tree";

/**
 * The Files name search (Phase 07.25, D-04, D-45, UI-SPEC § 2.5): a combobox whose listbox replaces the tree while the
 * query is not empty. Memory and the sandbox are searched over what is loaded (the sandbox group says only opened
 * folders are), Saved over its list, In chats by the server from 2 characters (debounced 250 ms through
 * `onUploadsQuery`). Arrow Down moves into the options (`aria-activedescendant`), Enter opens, Escape goes back to the
 * field and then clears it and returns to the tree. Names render as text; `<mark>` wraps a substring of that text.
 */

export const FILES_SEARCH_DEBOUNCE_MS = 250;
const LIST_ID = "files-search-results";
const optionId = (i: number) => `files-search-option-${i}`;

export interface FilesSearchProps {
  model: FilesTreeModel;
  /** The In chats answer for the last query passed to `onUploadsQuery` (absent below 2 characters). */
  uploads?: UploadsSearchAnswer;
  /** The In chats query, debounced; `""` when the query is shorter than 2 characters. */
  onUploadsQuery: (q: string) => void;
  onOpen: (result: FilesSearchResult) => void;
  /** Escape on an empty field (or clearing it): the page returns focus to the tree's tab stop. */
  onEscape: () => void;
  inputRef?: Ref<HTMLInputElement>;
  /** Every change of the query (the page hides the tree while it is not empty). */
  onQueryChange?: (q: string) => void;
  /** Try again on a failed In chats search. */
  onUploadsRetry?: () => void;
  defaultQuery?: string;
  className?: string;
}

function Name({ name, match }: { name: string; match: FilesSearchResult["match"] }) {
  if (!match) return <>{name}</>;
  const [from, to] = match;
  return (
    <>
      {name.slice(0, from)}
      <mark className="rounded-[3px] bg-brand-soft text-foreground">{name.slice(from, to)}</mark>
      {name.slice(to)}
    </>
  );
}

export function FilesSearch({
  model,
  uploads,
  onUploadsQuery,
  onOpen,
  onEscape,
  inputRef,
  onQueryChange,
  onUploadsRetry,
  defaultQuery = "",
  className,
}: FilesSearchProps) {
  const [query, setQuery] = useState(defaultQuery);
  const [active, setActive] = useState(-1);
  const trimmed = query.trim();
  const serverQuery = trimmed.length >= 2 ? trimmed : "";

  const report = useRef(onUploadsQuery);
  report.current = onUploadsQuery;
  useEffect(() => {
    if (serverQuery === "") {
      report.current("");
      return;
    }
    const timer = setTimeout(() => report.current(serverQuery), FILES_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [serverQuery]);

  const result = useMemo(
    () => searchFilesTree(model, trimmed, serverQuery ? uploads : undefined),
    [model, trimmed, serverQuery, uploads],
  );
  const options = useMemo(() => result.groups.flatMap((g) => g.results), [result]);
  const open = trimmed !== "";
  const activeIndex = active < options.length ? active : -1;

  const change = (q: string) => {
    setQuery(q);
    setActive(-1);
    onQueryChange?.(q);
  };

  // The active option stays in view as the arrows move.
  useEffect(() => {
    if (activeIndex >= 0)
      document.getElementById(optionId(activeIndex))?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const count = options.length;
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && open && count > 0) {
      e.preventDefault();
      if (e.key === "ArrowDown") setActive(activeIndex < 0 ? 0 : (activeIndex + 1) % count);
      else setActive(activeIndex <= 0 ? count - 1 : activeIndex - 1);
    } else if (e.key === "Enter") {
      const picked = options[activeIndex];
      if (picked) {
        e.preventDefault();
        onOpen(picked);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (activeIndex >= 0) setActive(-1);
      else {
        change("");
        onEscape();
      }
    }
  };

  let index = -1;
  return (
    <div className={cn("grid min-h-0 gap-2", className)}>
      <div className="relative">
        <Search
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          ref={inputRef}
          data-testid="files-search"
          role="combobox"
          aria-label="Search file names"
          aria-expanded={open}
          aria-controls={LIST_ID}
          aria-autocomplete="list"
          aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
          placeholder="Search file names"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          className="h-9 pl-8 placeholder:text-muted-foreground max-lg:h-11 max-lg:text-base"
        />
      </div>
      <div
        id={LIST_ID}
        role="listbox"
        aria-label="File names"
        data-testid="files-search-results"
        hidden={!open}
        className="scrollbar-thin grid min-h-0 content-start gap-3 overflow-y-auto"
      >
        {open && result.empty ? (
          <p className="px-2 py-6 text-center text-[13px] text-muted-foreground">{`No file names match “${trimmed}”.`}</p>
        ) : null}
        {result.groups.map((group) => {
          const noteId = `files-search-note-${group.root}`;
          const described = group.note || group.capped;
          return (
            <div
              key={group.root}
              role="group"
              aria-label={group.label}
              aria-describedby={described ? noteId : undefined}
              className="grid gap-px"
            >
              <div
                aria-hidden
                className="px-2 pb-1 font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide"
              >
                {group.label}
              </div>
              {group.results.map((r) => {
                index += 1;
                const i = index;
                const Icon = filesIcon(r.icon);
                return (
                  <button
                    type="button"
                    key={r.id}
                    id={optionId(i)}
                    role="option"
                    aria-selected={i === activeIndex}
                    data-testid="files-search-option"
                    data-root={r.root}
                    data-ref={r.locator.ref}
                    tabIndex={-1}
                    onPointerMove={() => setActive(i)}
                    onClick={() => onOpen(r)}
                    className={cn(
                      "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm outline-none max-lg:h-11",
                      i === activeIndex
                        ? "bg-sidebar-accent text-sidebar-accent-foreground"
                        : "lg:hover:bg-muted",
                    )}
                  >
                    <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 shrink truncate">
                      <Name name={r.name} match={r.match} />
                    </span>
                    {r.folder ? (
                      <span className="min-w-0 flex-1 truncate text-muted-foreground text-xs">
                        {r.folder}
                      </span>
                    ) : null}
                    {r.badge ? (
                      <Badge
                        aria-hidden
                        data-testid={r.badge.testId}
                        variant={r.badge.tone === "warning" ? "warning" : "outline"}
                        className="ml-auto font-normal text-xs"
                      >
                        {r.badge.text}
                      </Badge>
                    ) : null}
                  </button>
                );
              })}
              {group.status === "pending" ? (
                <div className="flex h-8 items-center gap-2 px-2 text-muted-foreground text-xs max-lg:h-11">
                  <Spinner className="size-3 motion-reduce:animate-none" />
                  Searching chat files…
                </div>
              ) : null}
              {group.status === "error" ? (
                <div className="flex min-h-8 items-center gap-2 px-2 text-muted-foreground text-xs max-lg:min-h-11">
                  <span className="min-w-0 flex-1">Couldn't search your chat files.</span>
                  {onUploadsRetry ? (
                    <Button variant="ghost" size="sm" className="h-7 max-lg:h-11" onClick={onUploadsRetry}>
                      <RotateCcw />
                      Try again
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {described ? (
                <p id={noteId} className="grid gap-0.5 px-2 pt-1 text-muted-foreground text-xs">
                  {group.note ? <span>{group.note}</span> : null}
                  {group.capped ? <span>Showing the first 50. Type more to narrow it down.</span> : null}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
