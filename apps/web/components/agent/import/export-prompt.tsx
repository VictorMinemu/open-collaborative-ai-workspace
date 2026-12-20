"use client";

import { EXPORT_PROMPT } from "@ocw/contracts";
import { Copy, CopyCheck } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  IMPORT_SENTENCES,
  PROMPT_LANGUAGE_KEY,
  type PromptLanguage,
  promptLanguageOf,
} from "@/lib/import-model";

/** The session's stored choice, or null where there is no sessionStorage (the server, private modes that refuse it). */
function storedLanguage(): string | null {
  try {
    return globalThis.sessionStorage?.getItem(PROMPT_LANGUAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

const browserLanguage = () => globalThis.navigator?.language;

/** The choice when sessionStorage refuses it (held until the page reloads). */
let memory: PromptLanguage | null = null;

const listeners = new Set<() => void>();

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

/** Remembers the person's choice for the session (§ 4.4) and tells every prompt on the page. */
export function setPromptLanguage(language: PromptLanguage): void {
  try {
    globalThis.sessionStorage?.setItem(PROMPT_LANGUAGE_KEY, language);
  } catch {
    // Storage refused: the choice holds until the page reloads.
    memory = language;
  }
  for (const l of listeners) l();
}

const snapshot = (): PromptLanguage => promptLanguageOf(browserLanguage(), storedLanguage() ?? memory);

/**
 * The prompt's language: the session's choice, else the browser's (`es*` → Español). The server snapshot reads the same
 * (the server's own `navigator` when it has one), so a hydration never mismatches and the client then shows its own.
 */
export function usePromptLanguage(): PromptLanguage {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * The export prompt (D-16, UI-SPEC § 4.4): OCW's own words in English or Spanish, read-only and selectable, with Copy
 * prompt ("Copied" for 2 s; a failure toasts how to copy it by hand). The text is the contract's binding copy.
 */
export function ExportPrompt() {
  const language = usePromptLanguage();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const text = EXPORT_PROMPT[language];

  const copy = () => {
    const clip = globalThis.navigator?.clipboard;
    if (!clip) {
      toast.error(IMPORT_SENTENCES.copyFailed);
      return;
    }
    clip.writeText(text).then(
      () => {
        setCopied(true);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 2000);
      },
      () => toast.error(IMPORT_SENTENCES.copyFailed),
    );
  };

  return (
    <div className="min-w-0 rounded-xl border bg-card">
      <div className="flex min-h-11 flex-wrap items-center gap-2 border-b px-3 py-1.5">
        <span className="min-w-0 flex-[1_1_12rem] font-medium text-[13px]">
          {IMPORT_SENTENCES.promptTitle}
        </span>
        <Tabs value={language} onValueChange={(v) => setPromptLanguage(v === "es" ? "es" : "en")}>
          <TabsList
            className="max-lg:h-auto"
            aria-label={IMPORT_SENTENCES.promptLanguage}
            data-testid="export-prompt-language"
          >
            <TabsTrigger className="max-lg:min-h-11" value="en">
              English
            </TabsTrigger>
            <TabsTrigger className="max-lg:min-h-11" value="es">
              Español
            </TabsTrigger>
          </TabsList>
        </Tabs>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="export-prompt-copy"
          className="max-lg:h-11"
          onClick={copy}
        >
          {copied ? <CopyCheck aria-hidden /> : <Copy aria-hidden />}
          {copied ? IMPORT_SENTENCES.copied : IMPORT_SENTENCES.copyPrompt}
        </Button>
      </div>
      <pre
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable read-only region the keyboard must reach (§ 4.4)
        tabIndex={0}
        role="region"
        aria-label={IMPORT_SENTENCES.promptRegion}
        data-testid="export-prompt"
        lang={language}
        className="scrollbar-thin max-h-64 overflow-y-auto whitespace-pre-wrap break-words px-3 py-3 font-sans text-[13px] leading-5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        {text}
      </pre>
    </div>
  );
}
