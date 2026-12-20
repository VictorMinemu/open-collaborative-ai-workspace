"use client";
import { useEffect, useRef } from "react";
import { kindWords, SEARCH_KIND_ORDER, type SearchKind } from "@/lib/search-model";
import { cn } from "@/lib/utils";
import { chipClass } from "./search-filters";

export function nextKind(kind: SearchKind, key: string): SearchKind | undefined {
  const at = SEARCH_KIND_ORDER.indexOf(kind);
  const n = SEARCH_KIND_ORDER.length;
  switch (key) {
    case "Home":
      return SEARCH_KIND_ORDER[0];
    case "End":
      return SEARCH_KIND_ORDER[n - 1];
    case "ArrowUp":
    case "ArrowLeft":
      return SEARCH_KIND_ORDER[(at + n - 1) % n];
    case "ArrowDown":
    case "ArrowRight":
      return SEARCH_KIND_ORDER[(at + 1) % n];
    default:
      return undefined;
  }
}

export function KindChips({ kind, onChange }: { kind: SearchKind; onChange: (kind: SearchKind) => void }) {
  const chips = useRef<Partial<Record<SearchKind, HTMLButtonElement | null>>>({});
  useEffect(() => {
    chips.current[kind]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [kind]);
  return (
    <div
      role="radiogroup"
      aria-label="Kind"
      data-testid="search-kinds"
      className="scrollbar-thin -mx-1 flex flex-nowrap gap-2 overflow-x-auto p-1"
    >
      {SEARCH_KIND_ORDER.map((value) => (
        <button
          key={value}
          ref={(el) => {
            chips.current[value] = el;
          }}
          type="button"
          role="radio"
          aria-checked={kind === value}
          tabIndex={kind === value ? 0 : -1}
          data-testid={`search-kind-${value}`}
          className={cn(chipClass(kind === value), "shrink-0 whitespace-nowrap")}
          onClick={() => onChange(value)}
          onKeyDown={(event) => {
            const next = nextKind(value, event.key);
            if (!next) return;
            event.preventDefault();
            chips.current[next]?.focus();
            onChange(next);
          }}
        >
          {kindWords[value].label}
        </button>
      ))}
    </div>
  );
}
