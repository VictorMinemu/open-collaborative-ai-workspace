"use client";

import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Input } from "@/components/ui/input";

/** Secondary tool lists start closed. Native disclosure keeps the user's choice across data refreshes. */
export function ToolDisclosure({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <details className="group/tools min-w-0 rounded-lg border bg-card">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 font-medium text-[13px] outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground motion-safe:transition-transform group-open/tools:rotate-90"
        />
        <span className="min-w-0 wrap-anywhere">{label}</span>
      </summary>
      {children}
    </details>
  );
}

/** Search only the displayed source. Callers keep grant calculations independent of this filter. */
export function useToolSearch<T>(tools: readonly T[], source: string, describe: (item: T) => string) {
  const [value, setValue] = useState("");
  const searchable = tools.length >= 8;
  const query = searchable ? value.trim().toLowerCase() : "";
  const results = query ? tools.filter((tool) => describe(tool).toLowerCase().includes(query)) : tools;
  return {
    results,
    filtering: !!query,
    search: searchable ? (
      <div className="px-3 py-2">
        <Input
          type="search"
          aria-label={`Search ${source} tools`}
          placeholder="Search tools"
          value={value}
          onChange={(event) => setValue(event.currentTarget.value)}
          className="placeholder:text-muted-foreground max-lg:h-11 max-lg:text-base"
        />
        <p role="status" className="mt-1 text-muted-foreground text-xs empty:mt-0">
          {query
            ? results.length
              ? `${results.length} of ${tools.length} tools`
              : "No matches. Try another name."
            : null}
        </p>
      </div>
    ) : null,
  };
}
