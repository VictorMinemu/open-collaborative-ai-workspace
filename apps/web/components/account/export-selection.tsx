"use client";

import type { PersonalExportCategory as Category, PersonalExportChoices } from "@ocw/contracts";
import { Check, ListFilter } from "lucide-react";
import { useEffect, useState } from "react";
import { formatBytes } from "@/components/chat/attachments/files";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import {
  categoryName,
  chooseSources,
  type ExportChoices,
  exportSelection,
  initialCategories,
} from "@/lib/personal-export-queries";
import { cn } from "@/lib/utils";

const details: Record<Category, string> = {
  memory: "Your personal Markdown notes",
  files: "Saved documents and private uploads you wrote",
  tasks: "Private task states and dates, without conversations",
  skills: "Your personal skill files in their original folders",
};

function Toggle({
  active,
  disabled,
  toggle,
  label,
  detail,
}: {
  active: boolean;
  disabled: boolean;
  toggle: () => void;
  label: string;
  detail: string;
}) {
  return (
    <button
      type="button"
      className={cn(
        "flex min-h-11 min-w-0 items-start gap-3 rounded-lg border p-3 text-left max-md:py-2 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-60",
        active ? "border-primary/40 bg-primary/5" : "hover:bg-muted/60",
      )}
      aria-pressed={active}
      disabled={disabled}
      onClick={toggle}
    >
      <span
        aria-hidden
        className={cn(
          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border",
          active ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background",
        )}
      >
        {active ? <Check className="size-3" /> : null}
      </span>
      <span className="min-w-0">
        <bdi className="block wrap-anywhere font-medium">{label}</bdi>
        <span className="mt-0.5 block text-muted-foreground text-xs leading-4 md:leading-5">{detail}</span>
      </span>
    </button>
  );
}

type PickerProps = {
  selected: ExportChoices;
  select: (choices: ExportChoices) => void;
  busy: boolean;
  onDenied?: () => void;
};
function EligibleSources({
  category,
  selected,
  select,
  busy,
  onDenied,
}: PickerProps & { category: Category }) {
  const [page, setPage] = useState<PersonalExportChoices | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const cursor = history.at(-1) ?? null;
  useEffect(() => {
    const controller = new AbortController();
    setPage(null);
    setFailed(false);
    void chooseSources(category, history.at(-1) ?? null, controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setPage(response);
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        if (isApiError(e, 401) || isApiError(e, 403)) onDenied?.();
        setFailed(true);
      });
    return () => controller.abort();
  }, [category, history, onDenied]);
  const count = selected.filter((s) => s.category === category).length;
  return (
    <section
      aria-label={`Choose ${categoryName[category]}`}
      className="grid min-w-0 gap-2 rounded-lg border p-3"
    >
      <h3 className="text-sm font-medium">
        {categoryName[category]} <span className="text-muted-foreground font-normal">· {count} selected</span>
      </h3>
      {failed ? (
        <div role="alert">
          Items are unavailable.{" "}
          <Button variant="outline" className="max-lg:min-h-11" onClick={() => setHistory((h) => [...h])}>
            Try again
          </Button>
        </div>
      ) : !page ? (
        <p role="status">Checking eligible items…</p>
      ) : page.items.length === 0 ? (
        <p>No eligible items on this page.</p>
      ) : (
        page.items.map((item) => {
          const active = selected.some((s) => s.id === item.id);
          return (
            <Toggle
              key={item.id}
              label={item.label}
              detail={formatBytes(item.bytes)}
              active={active}
              disabled={busy}
              toggle={() =>
                select(
                  active
                    ? selected.filter((s) => s.id !== item.id)
                    : [...selected, { category, id: item.id }],
                )
              }
            />
          );
        })
      )}
      {page && (cursor || page.nextCursor) ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            disabled={!cursor || busy}
            className="max-lg:min-h-11"
            onClick={() => setHistory((h) => h.slice(0, -1))}
          >
            Previous
          </Button>
          <span>Page {history.length + 1}</span>
          <Button
            variant="outline"
            disabled={!page.nextCursor || busy}
            className="max-lg:min-h-11"
            onClick={() => {
              if (page.nextCursor) setHistory([...history, page.nextCursor]);
            }}
          >
            Next
          </Button>
        </div>
      ) : null}
    </section>
  );
}

type SelectionProps = Omit<PickerProps, "selected" | "select"> & {
  categories: Category[];
  update: (categories: Category[]) => void;
  selected: ExportChoices | null;
  select: (selection: ExportChoices | null) => void;
  limited: boolean;
  onRequest: () => void;
};
export function ExportSelection({
  categories,
  update,
  selected,
  select,
  busy,
  limited,
  onRequest,
  onDenied,
}: SelectionProps) {
  const chooseAll = () => select(null);
  return (
    <div className="grid min-w-0 gap-3 md:gap-4">
      <p>
        Choose eligible items you own now. Restricted data, secrets and other people’s work are omitted. If an
        item changes, you may need to prepare a new copy.
      </p>
      {limited ? (
        <div role="alert" className="rounded-lg border border-amber-500/50 bg-amber-500/5 p-3">
          <h3 className="font-medium">Choose fewer categories or items</h3>
          <p className="mt-1">This selection exceeds a limit. Reduce it to prepare a ZIP.</p>
        </div>
      ) : null}
      <fieldset className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
        <legend className="mb-2 font-medium">Include in your copy</legend>
        {initialCategories().map((category) => {
          const active = categories.includes(category);
          return (
            <Toggle
              key={category}
              label={categoryName[category]}
              detail={details[category]}
              active={active}
              disabled={busy}
              toggle={() => {
                update(active ? categories.filter((c) => c !== category) : [...categories, category]);
                if (selected && active) select(selected.filter((item) => item.category !== category));
              }}
            />
          );
        })}
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          className="max-lg:min-h-11"
          disabled={busy || !categories.length}
          onClick={selected ? chooseAll : () => select([])}
        >
          <ListFilter aria-hidden />
          {selected ? "Include all eligible items" : "Choose individual items"}
        </Button>
        {selected ? <span className="text-muted-foreground text-xs">{selected.length} selected</span> : null}
      </div>
      {selected ? (
        <div className="grid min-w-0 gap-2">
          <p>Pick at least one item in each selected category.</p>
          {categories.map((category) => (
            <EligibleSources
              key={category}
              category={category}
              selected={selected}
              select={select}
              busy={busy}
              {...(onDenied ? { onDenied } : {})}
            />
          ))}
        </div>
      ) : null}
      <div className="grid gap-1 text-muted-foreground text-xs leading-4 md:leading-5">
        <p>
          ZIP with a JSON manifest. Up to 10,000 entries including the manifest, 16 MiB per item and 512 MiB
          total. Smaller workspace limits still apply.
        </p>
        <p>
          Prepare one copy at a time, up to twice an hour. You’ll have 24 hours to download it in this
          session.
        </p>
      </div>
      <div>
        <Button
          disabled={busy || !exportSelection(categories, selected)}
          className="max-lg:min-h-11"
          onClick={onRequest}
        >
          Prepare ZIP
        </Button>
      </div>
    </div>
  );
}
