"use client";

import type { TableSheet } from "@ocw/contracts";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Eye,
  EyeOff,
  Search,
} from "lucide-react";
import { type KeyboardEvent, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  columnName,
  type displayRows,
  markMatch,
  numericValue,
  rowsAsTsv,
  type TableSort,
} from "@/lib/table-model";
import { cn } from "@/lib/utils";

type View = ReturnType<typeof displayRows>;
export async function copyText(value: string, message = "Copied.") {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(message);
  } catch {
    toast.error("Couldn't copy. Select the text and copy it instead.");
  }
}

export function SheetTabs({
  sheets,
  index,
  onChange,
}: {
  sheets: TableSheet[];
  index: number;
  onChange: (index: number) => void;
}) {
  const [show, setShow] = useState(false);
  const all = sheets.map((sheet, i) => ({ sheet, i }));
  const visible = all.filter((row) => !row.sheet.hidden);
  const hidden = all.filter((row) => row.sheet.hidden);
  if (!hidden.length && visible.length <= 1) return null;
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1 border-b px-2" data-testid="table-sheets">
      <Tabs value={index} onValueChange={(v) => onChange(Number(v))} variant="underline" className="flex-1">
        <TabsList aria-label="Sheets">
          {[...visible, ...(show ? hidden : [])].map(({ sheet, i }) => (
            <TabsTrigger
              value={i}
              key={sheet.name}
              title={sheet.name}
              data-testid="table-sheet"
              data-index={i}
              data-hidden={sheet.hidden}
              className={cn("max-w-48 gap-1 text-[13px]", sheet.hidden && "text-muted-foreground")}
            >
              {sheet.hidden ? <EyeOff className="size-3" /> : null}
              <span className="truncate">{sheet.name}</span>
              {sheet.hidden ? <span className="sr-only">, hidden</span> : null}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {hidden.length ? (
        <Button
          variant="ghost"
          size="sm"
          className="max-lg:h-11"
          data-testid="table-show-hidden"
          aria-pressed={show}
          onClick={() => {
            if (show && sheets[index]?.hidden) onChange(visible[0]?.i ?? -1);
            else if (!show && !visible.length) onChange(hidden[0]?.i ?? -1);
            setShow(!show);
          }}
        >
          {show ? <Eye /> : <EyeOff />}
          <span className="max-sm:sr-only">{show ? "Hide hidden sheets" : "Show hidden sheets"}</span> (
          {hidden.length})
        </Button>
      ) : null}
    </div>
  );
}

export function TableToolbar({
  view,
  filter,
  setFilter,
  header,
  setHeader,
  first,
}: {
  view: View;
  filter: string;
  setFilter: (text: string) => void;
  header: boolean;
  setHeader: (on: boolean) => void;
  first?: string[] | undefined;
}) {
  const headerId = useId();
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2"
      data-testid="table-toolbar"
    >
      <div className="relative min-w-0 flex-1 basis-40 max-sm:basis-full md:max-w-xs">
        <Search
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          className="h-8 pl-8 max-lg:h-11 max-lg:text-base"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter rows"
          placeholder="Filter rows"
          data-testid="table-filter"
        />
      </div>
      <span className="text-muted-foreground text-xs tabular-nums" role="status" data-testid="table-count">
        {view.count}
      </span>
      <label htmlFor={headerId} className="ml-auto flex items-center gap-2 text-[13px] max-lg:min-h-11">
        <Switch
          id={headerId}
          data-testid="table-header-switch"
          checked={header}
          onCheckedChange={setHeader}
          aria-label="First row is the header"
        />
        <span className="max-sm:hidden">First row is the header</span>
        <span className="sm:hidden">Header</span>
      </label>
      <Button
        type="button"
        data-testid="table-copy-rows"
        aria-label="Copy the rows on this page"
        size="sm"
        variant="outline"
        className="max-lg:h-11 max-sm:size-11"
        disabled={!view.page.length}
        onClick={() =>
          void copyText(
            rowsAsTsv(view.page, header ? first : undefined),
            "Copied " + view.page.length + " rows.",
          )
        }
      >
        <Copy />
        <span className="max-sm:sr-only">Copy rows</span>
      </Button>
    </div>
  );
}

export function TablePager({ view, onPage }: { view: View; onPage: (page: number) => void }) {
  const { offset, page, index, pages, total } = view;
  const nav = (target: number, title: string, icon: React.ReactNode, wide = false) => (
    <Button
      key={title}
      size="icon-sm"
      variant="ghost"
      className={cn("max-lg:size-11", wide && "max-sm:hidden")}
      aria-label={title}
      disabled={target < 0 || target >= pages || target === index}
      onClick={() => onPage(target)}
    >
      {icon}
    </Button>
  );
  return (
    <div
      data-testid="table-pager"
      className="flex h-11 shrink-0 items-center justify-between border-t px-3 tabular-nums max-lg:h-14"
    >
      <span className="text-muted-foreground text-xs">
        <span className="max-sm:hidden">Rows </span>
        {offset + 1}–{offset + page.length} of {total.toLocaleString("en-US")}
      </span>
      {pages > 1 ? (
        <div className="flex items-center gap-1 text-[13px]">
          {nav(0, "First", <ChevronsLeft />, true)}
          {nav(index - 1, "Previous", <ChevronLeft />)}Page {index + 1} of {pages}
          {nav(index + 1, "Next", <ChevronRight />)}
          {nav(pages - 1, "Last", <ChevronsRight />, true)}
        </div>
      ) : null}
    </div>
  );
}

type ActiveCell = { row: number; col: number };
function CellPopover({
  anchor,
  onClose,
  label,
  value,
}: {
  anchor: HTMLElement;
  onClose: () => void;
  label: string;
  value: string;
}) {
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <PopoverContent
        data-testid="table-cell-popover"
        anchor={anchor}
        className="w-80 max-w-[calc(100vw-2rem)] space-y-2 p-3"
        aria-label={label}
      >
        <p className="text-muted-foreground text-xs">{label}</p>
        <p className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-[13px] leading-5">
          {value}
        </p>
        <Button size="sm" variant="ghost" onClick={() => void copyText(value)}>
          <Copy />
          Copy
        </Button>
      </PopoverContent>
    </Popover>
  );
}

function MarkedCell({ value, filter }: { value: string; filter: string }) {
  const parts = filter ? markMatch(value, filter) : null;
  return parts ? (
    <>
      {parts[0]}
      <mark className="rounded-[3px] bg-brand-soft text-foreground">{parts[1]}</mark>
      {parts[2]}
    </>
  ) : (
    <>{value}</>
  );
}

interface GridProps {
  name: string;
  sheet: TableSheet;
  view: View;
  filter: string;
  header: boolean;
  sort: TableSort;
  onSort: (n: number) => void;
}

export function DataGrid({ name, sheet, view, filter, header, sort, onSort }: GridProps) {
  const grid = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<ActiveCell>({ row: 0, col: 0 });
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const columns = useMemo(
    () =>
      Array.from({ length: sheet.columns }, (_, index) => {
        const sample = sheet.rows
          .slice(header ? 1 : 0, 101)
          .map((row) => row[index] ?? "")
          .filter(Boolean);
        const title = header ? sheet.rows[0]?.[index] || columnName(index) : columnName(index);
        const numeric =
          !!sample.length &&
          sample.filter((value) => numericValue(value) !== null).length / sample.length >= 0.8;
        const width = Math.max(
          64,
          Math.min(384, Math.max(4 + title.length, ...sample.map((s) => s.length)) * 7.5 + 28),
        );
        return { title, index, numeric, width };
      }),
    [sheet, header],
  );
  const value = view.page[active.row]?.values[active.col] ?? "";
  function keyDown(e: KeyboardEvent<HTMLTableCellElement>) {
    const { row, col } = active;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
      e.preventDefault();
      void copyText(value);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      setAnchor(e.currentTarget);
      return;
    }
    const next: Record<string, [number, number]> = {
      ArrowUp: [row - 1, col],
      ArrowDown: [row + 1, col],
      ArrowLeft: [row, col - 1],
      ArrowRight: [row, col + 1],
      Home: [row, 0],
      End: [row, columns.length - 1],
    };
    const pos = next[e.key];
    if (!pos) return;
    e.preventDefault();
    grid.current?.querySelector<HTMLElement>('[data-coord="' + pos.join("-") + '"]')?.focus();
  }
  return (
    <div
      ref={grid}
      className="scrollbar-thin relative min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain"
    >
      <table
        // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: interactive WAI-ARIA grid with roving focus and keyboard navigation.
        role="grid"
        aria-label={sheet.name + " in " + name}
        aria-rowcount={view.total + 1}
        aria-colcount={columns.length + 1}
        data-testid="table-grid"
        className="w-max min-w-full table-fixed border-separate border-spacing-0 text-left text-[13px] leading-5"
      >
        <thead className="sticky top-0 z-20 bg-muted dark:bg-card">
          <tr>
            <th
              scope="col"
              className="sticky left-0 z-30 w-12 border-r border-b bg-muted max-sm:w-10 dark:bg-card"
            >
              <span className="sr-only">Row</span>
            </th>
            {columns.map(({ title, index, width, numeric }) => {
              const direction = sort?.column === index ? sort.direction : "none";
              const Icon =
                direction === "ascending" ? ArrowUp : direction === "descending" ? ArrowDown : ArrowUpDown;
              return (
                <th
                  key={index}
                  scope="col"
                  aria-sort={direction}
                  className="border-r border-b"
                  style={{ width }}
                >
                  <button
                    type="button"
                    data-testid="table-sort"
                    data-col={index}
                    onClick={() => onSort(index)}
                    className={cn(
                      "group flex h-9 w-full items-center gap-1 px-3 font-semibold max-lg:h-11",
                      numeric && "justify-end",
                      !header && "font-mono text-muted-foreground text-xs",
                    )}
                  >
                    <span className="truncate">{title}</span>
                    <Icon
                      className={cn(
                        "size-3 shrink-0",
                        direction === "none" &&
                          "text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100",
                      )}
                    />
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {view.page.map(({ number, values }, row) => (
            <tr key={number} aria-rowindex={view.offset + row + 2} className="hover:bg-muted/40">
              <th
                scope="row"
                className="sticky left-0 z-10 w-12 border-r border-b bg-card pr-2 text-right font-normal font-mono text-muted-foreground text-xs tabular-nums max-sm:w-10"
              >
                {number}
              </th>
              {columns.map(({ index: col, numeric, width }) => {
                const selected = active.row === row && active.col === col;
                return (
                  <td
                    key={col}
                    // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: keyboard-selectable cells inside the ARIA grid.
                    role="gridcell"
                    data-coord={row + "-" + col}
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    onFocus={() => setActive({ row, col })}
                    onKeyDown={keyDown}
                    onDoubleClick={(event) => setAnchor(event.currentTarget)}
                    style={{ width, maxWidth: width }}
                    className={cn(
                      "h-8 cursor-default truncate border-r border-b border-border/60 px-3 outline-none max-lg:h-11",
                      numeric && "text-right tabular-nums",
                      selected && "ring-2 ring-ring/60 ring-inset",
                    )}
                  >
                    <MarkedCell value={values[col] ?? ""} filter={filter} />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {anchor ? (
        <CellPopover
          anchor={anchor}
          value={value}
          label={(columns[active.col]?.title ?? "") + " · row " + view.page[active.row]?.number}
          onClose={() => {
            setAnchor(null);
            anchor.focus();
          }}
        />
      ) : null}
    </div>
  );
}
