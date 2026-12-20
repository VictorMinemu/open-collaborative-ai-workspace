"use client";
import { ChevronDown, ChevronRight, Copy } from "lucide-react";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatJson, type JsonValue, jsonPath } from "@/lib/json-model";
import { cn } from "@/lib/utils";
import { copyText } from "./table-parts";

type Item = {
  path: string;
  key: string;
  value: JsonValue;
  level: number;
  parent?: string;
  expanded?: boolean;
  count?: number;
  more?: number;
};
const step = 100;
function flatten(value: JsonValue, toggles: Map<string, boolean>, limits: Map<string, number>) {
  const rows: Item[] = [];
  function walk(item: Item) {
    rows.push(item);
    if (item.value === null || typeof item.value !== "object") return;
    const array = Array.isArray(item.value);
    const keys = Object.keys(item.value);
    item.count = keys.length;
    item.expanded = toggles.get(item.path) ?? item.level <= 2;
    if (!item.expanded) return;
    const limit = limits.get(item.path) ?? step;
    for (const key of keys.slice(0, limit)) {
      walk({
        parent: item.path,
        level: item.level + 1,
        key,
        path: jsonPath(item.path, array ? Number(key) : key),
        value: (item.value as Record<string, JsonValue>)[key]!,
      });
    }
    if (keys.length > limit)
      rows.push({
        key: "",
        path: item.path + "[more]",
        parent: item.path,
        level: item.level + 1,
        value: null,
        more: Math.min(step, keys.length - limit),
      });
  }
  walk({ value, key: "$", path: "$", level: 1 });
  return rows;
}

function JsonSummary({ item }: { item: Item }) {
  const { value, count } = item;
  const [show, setShow] = useState(false);
  if (count !== undefined) {
    const array = Array.isArray(value);
    return (
      <>
        <span className="text-muted-foreground">{array ? "[]" : "{}"}</span>
        <span className="ml-2 font-sans text-muted-foreground text-xs">
          {count} {array ? (count === 1 ? "item" : "items") : count === 1 ? "key" : "keys"}
        </span>
      </>
    );
  }
  if (typeof value === "string") {
    const long = value.length > 500;
    return (
      <>
        <span className="whitespace-pre-wrap break-words text-emerald-800 dark:text-emerald-300">
          {JSON.stringify(long && !show ? value.slice(0, 500) + "…" : value)}
        </span>
        {long ? (
          <button
            type="button"
            data-testid="json-show-all"
            className="ml-2 font-sans text-xs underline max-lg:min-h-11"
            onClick={(e) => {
              e.stopPropagation();
              setShow(!show);
            }}
          >
            {show ? "Show less" : "Show all"}
          </button>
        ) : null}
      </>
    );
  }
  return <span className={typeof value === "number" ? "" : "text-muted-foreground"}>{String(value)}</span>;
}

function JsonPathBar({ item }: { item: Item }) {
  const raw = typeof item.value === "string" ? item.value : formatJson(item.value, false);
  return (
    <div data-testid="json-path-bar" className="flex min-h-11 shrink-0 items-center gap-2 border-t px-3">
      <span
        className="min-w-0 flex-1 truncate text-left font-mono text-muted-foreground text-xs [direction:rtl] [unicode-bidi:plaintext]"
        title={item.path}
      >
        {item.path}
      </span>
      <Button
        data-testid="json-copy-path"
        size="sm"
        variant="ghost"
        aria-label="Copy path"
        onClick={() => void copyText(item.path, "Path copied.")}
        className="max-lg:min-h-11 max-sm:size-11"
      >
        <Copy />
        <span className="max-sm:sr-only">Copy path</span>
      </Button>
      <Button
        data-testid="json-copy-value"
        size="sm"
        variant="ghost"
        disabled={raw === null}
        aria-label="Copy value"
        onClick={() => void copyText(raw ?? "", "Value copied.")}
        className="max-lg:min-h-11 max-sm:size-11"
      >
        <Copy />
        <span className="max-sm:sr-only">Copy value</span>
      </Button>
    </div>
  );
}

export function JsonTree({ name, value }: { name: string; value: JsonValue }) {
  const tree = useRef<HTMLDivElement>(null);
  const [toggles, setToggles] = useState(new Map<string, boolean>());
  const [limits, setLimits] = useState(new Map<string, number>());
  const [current, setCurrent] = useState<string | null>(null);
  const rows = useMemo(() => flatten(value, toggles, limits), [value, toggles, limits]);
  const selected = rows.find((row) => row.path === current);
  function toggle(item: Item) {
    if (item.more && item.parent) {
      const parent = item.parent;
      setLimits((prev) => new Map(prev).set(parent, (prev.get(parent) ?? step) + step));
      setCurrent(parent);
    } else if (item.count !== undefined) setToggles((prev) => new Map(prev).set(item.path, !item.expanded));
  }
  function keydown(event: KeyboardEvent, index: number, item: Item) {
    if (event.currentTarget !== event.target) return;
    const focus = (i: number) =>
      tree.current?.querySelector<HTMLElement>('[data-index="' + i + '"]')?.focus();
    switch (event.key) {
      case "Enter":
      case " ":
        toggle(item);
        break;
      case "ArrowUp":
        focus(index - 1);
        break;
      case "ArrowDown":
        focus(index + 1);
        break;
      case "Home":
        focus(0);
        break;
      case "End":
        focus(rows.length - 1);
        break;
      case "ArrowRight":
        if (item.count !== undefined && !item.expanded) toggle(item);
        else if (item.expanded) focus(index + 1);
        break;
      case "ArrowLeft":
        if (item.expanded) toggle(item);
        else focus(rows.findIndex((r) => r.path === item.parent));
        break;
      default:
        return;
    }
    event.preventDefault();
  }
  return (
    <>
      <div
        ref={tree}
        role="tree"
        aria-label={name + " as a tree"}
        data-testid="json-tree"
        className="scrollbar-thin min-h-0 min-w-0 flex-1 overflow-auto p-2 font-mono text-[13px] leading-5"
      >
        {rows.map((row, index) => {
          const Icon = row.expanded ? ChevronDown : ChevronRight;
          return (
            <div
              key={row.path}
              role="treeitem"
              data-testid={row.more ? "json-show-more" : "json-node"}
              data-index={index}
              data-path={row.path}
              tabIndex={row === (selected ?? rows[0]) ? 0 : -1}
              aria-expanded={row.expanded}
              aria-level={row.level}
              aria-selected={row === selected}
              onFocus={() => setCurrent(row.path)}
              onClick={(event) => {
                event.currentTarget.focus();
                toggle(row);
              }}
              onKeyDown={(event) => keydown(event, index, row)}
              style={{ paddingLeft: Math.min(10, row.level - 1) * 16 + 4 }}
              className={cn(
                "flex min-h-7 cursor-pointer items-start gap-1 rounded-sm py-1 pr-2 outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 max-lg:min-h-11 max-lg:py-3",
                row === selected && "bg-muted",
              )}
            >
              {row.count !== undefined ? (
                <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              ) : (
                <span className="w-4 shrink-0" />
              )}
              {row.more ? (
                <span className="text-primary underline">Show {row.more} more</span>
              ) : (
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <span>{row.key}: </span>
                  <JsonSummary item={row} />
                </span>
              )}
            </div>
          );
        })}
      </div>
      {selected && !selected.more ? <JsonPathBar item={selected} /> : null}
    </>
  );
}
