"use client";

import type { FolderFile } from "@ocw/contracts";
import type {
  FolderComparison,
  FolderComparisonFile,
  FolderComparisonItem,
} from "@ocw/contracts/folder-native";
import { CheckCircle2, FileText, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, useId, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { changeLabels, changeName, decisionLabel } from "./folder-conflict";
import type { Decisions } from "./review-api";

export function ComparisonRows({
  preview,
  current,
  onSelect,
  choices,
}: {
  preview: FolderComparison;
  current: string;
  onSelect: (id: string) => void;
  choices: Decisions;
}) {
  const list = useRef<HTMLUListElement>(null);
  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const total = preview.items.length;
    const next =
      event.key === "ArrowDown"
        ? Math.min(total - 1, index + 1)
        : event.key === "ArrowUp"
          ? Math.max(0, index - 1)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? total - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    const item = preview.items[next];
    if (!item) return;
    onSelect(item.itemId);
    list.current?.children[next]?.querySelector("button")?.focus();
  }
  return (
    <ul
      aria-label="Returned files"
      ref={list}
      className="scrollbar-thin max-h-[23dvh] min-w-0 divide-y overflow-auto rounded-lg border md:max-h-[52dvh]"
    >
      {preview.items.map(({ change, itemId, status }, i) => {
        const choice = choices.get(itemId);
        const alert = status === "conflict" || status === "withheld";
        const label = (
          {
            applied: "Already applied",
            kept: "Kept local",
            conflict: "Conflict",
            withheld: "Withheld",
            ready: "",
          } as const
        )[status];
        const Icon = alert ? TriangleAlert : choice || label ? CheckCircle2 : FileText;
        return (
          <li key={itemId} className="min-w-0">
            <button
              type="button"
              className={cn(
                "grid min-h-11 w-full min-w-0 gap-1 p-2 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                itemId === current && "bg-muted",
              )}
              onKeyDown={(e) => move(e, i)}
              aria-current={itemId === current ? "true" : undefined}
              tabIndex={itemId === current ? 0 : -1}
              onClick={() => onSelect(itemId)}
            >
              <span className="inline-flex flex-wrap items-center gap-1 text-[13px]">
                <Icon className="size-4 shrink-0" aria-hidden />
                {changeLabels[change.kind]}
                {label ? " · " + label : ""}
              </span>
              <code className="wrap-anywhere block min-w-0 text-[13px] leading-5">{changeName(change)}</code>
              {choice ? <span className="wrap-anywhere text-[13px]">{decisionLabel(choice)}</span> : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Mark the changed span between shared boundary lines. This stays linear
 * even for thousands of empty lines, and leaves the original text inert. */
function marked(text: string, other: string | null, marker: string) {
  if (text === other || text === "") return text;
  let first = 0,
    end = text.length;
  if (other !== null) {
    while (first < text.length && first < other.length && text[first] === other[first]) first++;
    first = first ? text.lastIndexOf("\n", first - 1) + 1 : 0;
    let j = other.length;
    while (end > first && j > first && text[end - 1] === other[j - 1]) {
      end--;
      j--;
    }
    if ((end !== 0 && text[end - 1] !== "\n") || (j !== 0 && other[j - 1] !== "\n")) {
      const newline = text.indexOf("\n", end);
      end = newline < 0 ? text.length : newline + 1;
    }
  }
  if (end <= first) return text;
  const until = text[end - 1] === "\n" ? end - 1 : end;
  return (
    text.slice(0, first) +
    marker +
    " " +
    text.slice(first, until).replaceAll("\n", "\n" + marker + " ") +
    text.slice(until)
  );
}
function mode(file: FolderFile) {
  return "0" + file.mode.toString(8);
}
export function ReviewPanes({ item, file }: { item: FolderComparisonItem; file: FolderComparisonFile }) {
  const [wrapped, setWrapped] = useState(true);
  const [index, setIndex] = useState(0);
  const group = useRef<HTMLDivElement>(null);
  const id = useId();
  const panes = useMemo(() => {
    const { base, saved, returned, destination } = file;
    const values: [string, FolderFile | null, string | null, string | null, string][] = [
      ["Base", item.change.before, base, base !== returned ? returned : saved, "−"],
      ["Saved locally", item.saved, saved, base, "+"],
      ["Returned", item.change.after, returned, base, "+"],
    ];
    if (item.change.kind === "renamed")
      values.push(["Destination", item.destination, destination, null, "+"]);
    return values.map(([title, meta, text, other, sign]) => ({
      title,
      meta,
      text,
      display: text === null ? "" : marked(text, other, sign),
    }));
  }, [file, item]);
  function move(e: KeyboardEvent<HTMLButtonElement>) {
    const n = panes.length;
    const target =
      e.key === "ArrowRight"
        ? (index + 1) % n
        : e.key === "ArrowLeft"
          ? (index + n - 1) % n
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? n - 1
              : null;
    if (target === null) return;
    e.preventDefault();
    setIndex(target);
    group.current?.querySelectorAll("button")[target]?.focus();
  }
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] text-muted-foreground">
          − Base lines · + Saved or returned lines in the changed section
        </span>
        <Button
          className="min-h-11"
          variant="outline"
          aria-pressed={wrapped}
          onClick={() => setWrapped((w) => !w)}
        >
          Wrap lines
        </Button>
      </div>
      <div ref={group} role="tablist" aria-label="File versions" className="flex flex-wrap gap-1 md:hidden">
        {panes.map(({ title }, i) => (
          <button
            key={title}
            type="button"
            role="tab"
            id={id + "-tab-" + i}
            aria-controls={id + "-" + i}
            tabIndex={i === index ? 0 : -1}
            aria-selected={i === index}
            onClick={() => setIndex(i)}
            onKeyDown={move}
            className="min-h-11 rounded-md border px-2 text-[13px] focus-visible:ring-2 focus-visible:ring-ring aria-selected:bg-muted"
          >
            {title}
          </button>
        ))}
      </div>
      <div className={cn("grid min-w-0 gap-2", panes.length === 4 ? "md:grid-cols-2" : "md:grid-cols-3")}>
        {panes.map(({ title, meta, display, text }, i) => (
          <section
            key={title}
            id={id + "-" + i}
            aria-label={title}
            className={cn("min-w-0 rounded-lg border", i !== index && "hidden md:block")}
          >
            <h4 className="px-2 pt-2 font-medium">{title}</h4>
            <p className="px-2 pb-2 text-[13px] text-muted-foreground">
              {meta ? "Mode " + mode(meta) + " · " + meta.bytes + " bytes" : "File absent"}
              {text ? (text.endsWith("\n") ? " · Final newline" : " · No final newline") : null}
            </p>
            {text === null ? null : (
              <div
                role="region"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users need to scroll long comparison text.
                tabIndex={0}
                aria-label={title + " text"}
                className={cn(
                  "scrollbar-thin max-h-[32dvh] min-h-24 overflow-auto rounded-b-lg border-t bg-muted/40 p-2 font-mono text-[13px] leading-5 focus-visible:ring-2 focus-visible:ring-ring",
                  wrapped ? "wrap-anywhere whitespace-pre-wrap" : "whitespace-pre",
                )}
              >
                <pre className="whitespace-[inherit]">{display || "(Empty file)"}</pre>
              </div>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
