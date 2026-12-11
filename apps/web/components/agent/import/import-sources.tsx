"use client";

import { IMPORT_SOURCES, type ImportSource } from "@ocw/contracts";
import {
  ClipboardPaste,
  FileArchive,
  type LucideIcon,
  MessageSquareText,
  MessagesSquare,
} from "lucide-react";
import { useRef } from "react";
import { IMPORT_SENTENCES } from "@/lib/import-model";
import { cn } from "@/lib/utils";

/** The four source cards (UI-SPEC § 4.2), in the page's order; no vendor logos (CD-11). */
export const SOURCE_CARDS: Readonly<Record<ImportSource, { icon: LucideIcon; title: string; line: string }>> =
  {
    idem: { icon: FileArchive, title: "IDEM", line: "Its ZIP export" },
    chatgpt: { icon: MessagesSquare, title: "ChatGPT", line: "Its data export (ZIP)" },
    claude: { icon: MessageSquareText, title: "Claude", line: "Its data export (ZIP)" },
    paste: { icon: ClipboardPaste, title: "Another assistant", line: "Paste its answer" },
  };

/** idem, chatgpt, claude, paste (§ 4.2's order, not the contract's; the test checks it lists every source). */
export const SOURCE_ORDER: readonly ImportSource[] = ["idem", "chatgpt", "claude", "paste"];

/** `?source=` as a source, or null for anything else (URL state is untrusted). */
export function sourceOf(value: string | null): ImportSource | null {
  return value !== null && (IMPORT_SOURCES as readonly string[]).includes(value)
    ? (value as ImportSource)
    : null;
}

/** The source's icon tile (`size-9 rounded-lg bg-muted`, or `size-8` in Past imports). */
export function SourceTile({ source, small = false }: { source: ImportSource; small?: boolean }) {
  const Icon = SOURCE_CARDS[source].icon;
  return (
    <span
      aria-hidden
      className={cn(
        "flex shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground",
        small ? "size-8" : "size-9",
      )}
    >
      <Icon className="size-4" />
    </span>
  );
}

/**
 * Where are you coming from? (§ 4.2): one radio group of four cards (the MCP dialog's radio-card markup). Native radios
 * give the arrow keys (move and choose) and Space; `onChoose` says whether the choice came from the keyboard, so the
 * page moves focus to step 2's heading only then (Interaction contract).
 */
export function ImportSources({
  value,
  onChoose,
}: {
  value: ImportSource | null;
  onChoose: (source: ImportSource, viaKeyboard: boolean) => void;
}) {
  const pointer = useRef(false);
  return (
    <fieldset className="grid gap-3">
      <legend className="sr-only">{IMPORT_SENTENCES.sourcesLegend}</legend>
      <div
        role="radiogroup"
        aria-label={IMPORT_SENTENCES.sourcesLegend}
        className="grid gap-3 sm:grid-cols-2"
      >
        {SOURCE_ORDER.map((source) => {
          const card = SOURCE_CARDS[source];
          const selected = value === source;
          return (
            <label
              key={source}
              data-testid="import-source"
              data-source={source}
              onPointerDown={() => {
                pointer.current = true;
              }}
              className={cn(
                "flex cursor-pointer items-center gap-3 rounded-xl border bg-card p-4 text-left outline-none transition-colors hover:bg-accent/40 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/40 max-lg:min-h-14",
                selected && "border-primary ring-2 ring-primary/30",
              )}
            >
              <input
                type="radio"
                name="import-source"
                value={source}
                checked={selected}
                onChange={() => {
                  const viaKeyboard = !pointer.current;
                  pointer.current = false;
                  onChoose(source, viaKeyboard);
                }}
                className="sr-only"
              />
              <SourceTile source={source} />
              <span className="grid min-w-0 gap-0.5">
                <span className="font-semibold text-sm">{card.title}</span>
                <span className="text-[12px] text-muted-foreground">{card.line}</span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
