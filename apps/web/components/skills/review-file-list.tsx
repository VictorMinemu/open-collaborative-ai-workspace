"use client";

import { revealInvisible, type SkillFinding } from "@ocw/contracts";
import { ChevronRight, FileCode, File as FileIcon, FileText, RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { findingSentence } from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * 07.27 (D-27; UI-SPEC § 6.3 "Files", S2, CD-11): every file of a version under review, as source. Scripts come first
 * (under `scripts/`, then any file with a script extension), then SKILL.md, then the rest alphabetically. An expanded
 * row shows the file as numbered lines: each line through `untrustedNodes` after `revealInvisible`, so a bidi control
 * or a tag character becomes a visible chip and never reaches the markup raw, and nothing is ever parsed as HTML or
 * Markdown. Lines wrap, so nothing can hide past the right edge. A finding's line is tinted amber with a gutter mark
 * and its closed sentence under it (never the matched text).
 *
 * This is its own numbered view rather than `files/code-view.tsx` (07.25, not edited here): the review needs per-line
 * tints, line widgets and focusable lines, which `CodeView` does not take. File bodies come from the caller (the
 * files route, loaded as rows expand); binary files are never shown.
 */

/** Extensions read as scripts wherever they live (UI-SPEC § 6.3: "under `scripts/` or script extensions"). */
const SCRIPT_EXTENSION =
  /\.(?:sh|bash|zsh|fish|ksh|py|pyw|js|mjs|cjs|ts|mts|cts|rb|pl|pm|php|ps1|psm1|bat|cmd|lua|r|swift|go|rs|java|kt|scala|groovy|tcl|awk)$/i;

/** True for a file under `scripts/` or with a script extension. */
export function isScriptPath(path: string): boolean {
  return path.startsWith("scripts/") || SCRIPT_EXTENSION.test(path);
}

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** Files under `scripts/`, then other script files, then SKILL.md, then the rest; alphabetical within each group. */
export function reviewFileOrder<T extends { path: string }>(files: readonly T[]): T[] {
  const rank = (path: string) =>
    path.startsWith("scripts/") ? 0 : SCRIPT_EXTENSION.test(path) ? 1 : path === "SKILL.md" ? 2 : 3;
  return [...files].sort((a, b) => rank(a.path) - rank(b.path) || byPath(a, b));
}

/** "900 B", "12 KB", "1.4 MB" (KB rounded up, so a non-empty file never reads 0 KB). */
export function skillFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface ReviewFile {
  path: string;
  kind: "text" | "binary";
  bytes: number;
  /** How many findings the file has (the row's badge). */
  findings: number;
}

/** A file's body as the caller loaded it through the files route. */
export type ReviewFileText = { state: "loading" } | { state: "error" } | { state: "ready"; text: string };

/** A Go to line request; a new `nonce` repeats the jump to the same line. */
export interface ReviewFocus {
  path: string;
  line: number;
  nonce: number;
}

/** How long a jumped-to line stays outlined (until the next jump under reduced motion). */
const OUTLINE_MS = 2_000;

/** A stable DOM id for one line of one file. */
const lineId = (base: string, index: number, line: number) => `${base}-f${index}-l${line}`;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function ReviewFileList({
  files,
  findings,
  texts,
  expanded,
  focus,
  onToggle,
  onRetry,
}: {
  files: readonly ReviewFile[];
  findings: readonly SkillFinding[];
  texts: Readonly<Record<string, ReviewFileText>>;
  expanded: ReadonlySet<string>;
  focus: ReviewFocus | null;
  onToggle: (path: string) => void;
  /** Load a file again after an error. */
  onRetry: (path: string) => void;
}) {
  const base = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const ordered = reviewFileOrder(files);
  const [outlined, setOutlined] = useState<ReviewFocus | null>(null);
  const focusIndex = focus ? ordered.findIndex((f) => f.path === focus.path) : -1;
  const focusReady = focus ? texts[focus.path]?.state === "ready" : false;

  // Go to line: once the file is open and its text is here, scroll the line into view, focus it and outline it.
  useEffect(() => {
    if (!focus || focusIndex < 0 || !focusReady) return;
    const el = document.getElementById(lineId(base, focusIndex, focus.line));
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
    el.focus({ preventScroll: true });
    setOutlined(focus);
    if (prefersReducedMotion()) return;
    const timer = setTimeout(() => setOutlined(null), OUTLINE_MS);
    return () => clearTimeout(timer);
  }, [focus, focusIndex, focusReady, base]);

  return (
    <ul aria-label="Files" data-testid="skill-review-files" className="grid gap-1">
      {ordered.map((file, index) => {
        const script = isScriptPath(file.path);
        const panelId = `${base}-panel-${index}`;
        if (file.kind === "binary") {
          return (
            <li
              key={file.path}
              data-testid="skill-review-file"
              data-path={file.path}
              className="flex min-h-11 min-w-0 items-center gap-2 rounded-lg px-2 text-[13px]"
            >
              <span aria-hidden className="size-4 shrink-0" />
              <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate font-mono" title={file.path}>
                {file.path}
              </span>
              <span className="ml-auto shrink-0 text-muted-foreground text-xs">
                Binary file · {skillFileSize(file.bytes)} · not shown
              </span>
            </li>
          );
        }
        const open = expanded.has(file.path);
        const body = texts[file.path];
        const Icon = script ? FileCode : FileText;
        return (
          <li
            key={file.path}
            data-testid="skill-review-file"
            data-path={file.path}
            className="grid min-w-0 rounded-lg"
          >
            <button
              type="button"
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => onToggle(file.path)}
              className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-[13px] outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/40"
            >
              <ChevronRight
                aria-hidden
                className={cn(
                  "size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
                  open && "rotate-90",
                )}
              />
              <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate font-mono" title={file.path}>
                {file.path}
              </span>
              {script ? <span className="sr-only">, script</span> : null}
              {file.findings > 0 ? (
                <Badge variant="warning" className="shrink-0">
                  <TriangleAlert aria-hidden />
                  {file.findings}
                  <span className="sr-only">{file.findings === 1 ? " finding" : " findings"}</span>
                </Badge>
              ) : null}
              <span className="ml-auto shrink-0 text-muted-foreground text-xs tabular-nums">
                {skillFileSize(file.bytes)}
              </span>
            </button>
            {open ? (
              <div id={panelId} className="mt-1 mb-2 min-w-0 overflow-hidden rounded-lg border bg-background">
                {body?.state === "ready" ? (
                  <NumberedSource
                    text={body.text}
                    path={file.path}
                    findings={findings.filter((f) => f.path === file.path && f.line)}
                    idOf={(line) => lineId(base, index, line)}
                    outlined={outlined && outlined.path === file.path ? outlined.line : null}
                  />
                ) : body?.state === "error" ? (
                  <div className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-[13px]" role="alert">
                    <span>Couldn't load this file.</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-lg:h-11"
                      onClick={() => onRetry(file.path)}
                    >
                      <RefreshCw aria-hidden /> Try again
                    </Button>
                  </div>
                ) : (
                  <div aria-busy className="grid gap-2 p-3">
                    {["w-3/4", "w-1/2", "w-5/6"].map((w) => (
                      <Skeleton key={w} className={cn("h-3.5 motion-reduce:animate-none", w)} />
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The file as numbered lines. Every line is text nodes only (`untrustedNodes` over the revealed text); a finding line
 * is tinted with a gutter mark and its sentence below. Lines are focusable (`tabIndex={-1}`) so Go to line can land on
 * one.
 */
function NumberedSource({
  text,
  path,
  findings,
  idOf,
  outlined,
}: {
  text: string;
  path: string;
  findings: readonly SkillFinding[];
  idOf: (line: number) => string;
  outlined: number | null;
}) {
  const lines = revealInvisible(text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const gutter = `${String(lines.length).length}ch`;
  const byLine = new Map<number, SkillFinding[]>();
  for (const f of findings) {
    if (!f.line) continue;
    byLine.set(f.line, [...(byLine.get(f.line) ?? []), f]);
  }
  return (
    <div
      role="region"
      aria-label={`Contents of ${path}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard (axe)
      tabIndex={0}
      className="scrollbar-thin max-h-[28rem] overflow-y-auto outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset"
    >
      <div className="py-2 font-mono text-[12.5px] leading-5">
        {lines.map((line, i) => {
          const n = i + 1;
          const hits = byLine.get(n);
          return (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: a line is its position; the text never reorders
              key={i}
              id={idOf(n)}
              tabIndex={-1}
              data-line={n}
              className={cn(
                "grid grid-cols-[auto_1rem_minmax(0,1fr)] outline-none",
                hits && "bg-amber-50 dark:bg-amber-400/10",
                outlined === n && "outline-2 outline-amber-600 -outline-offset-2 dark:outline-amber-400",
              )}
            >
              <span
                aria-hidden
                style={{ minWidth: gutter }}
                className="box-content select-none pr-2 pl-3 text-right text-muted-foreground tabular-nums"
              >
                {n}
              </span>
              <span aria-hidden className="flex items-start justify-center pt-[3px]">
                {hits ? <TriangleAlert className="size-3.5 text-amber-700 dark:text-amber-400" /> : null}
              </span>
              <span className="min-w-0 whitespace-pre-wrap break-words pr-3 [overflow-wrap:anywhere]">
                {hits ? <span className="sr-only">{`Line ${n}, flagged: `}</span> : null}
                {line.length > 0 ? untrustedNodes(line) : " "}
              </span>
              {hits ? (
                <span className="col-start-3 pr-3 pb-1 font-sans text-[12px] text-amber-800 leading-4 dark:text-amber-300">
                  {hits.map((f) => findingSentence(f.code)).join(" ")}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
