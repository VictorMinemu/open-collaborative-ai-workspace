"use client";

import type { SkillFinding, SkillImportItemView, SkillImportView } from "@ocw/contracts";
import { ChevronDown, ShieldAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { findingSentence } from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * The import preview (07.27 D-29, D-43, U-9; UI-SPEC § 8.4): every skill found, with a checkbox. Importable skills are
 * checked by default, warnings included (the person asked, and every imported skill lands flagged as outside content);
 * blocked and conflicting skills are unchecked and disabled with their reason. The preview decides nothing: the status,
 * the block and the conflict come from the server's view, and Import sends the chosen names bound to its preview hash
 * (the container's). Names are identifiers (mono); descriptions are others' text (`UntrustedText`, one line).
 */

export const IMPORT_PREVIEW_COPY = {
  found: (n: number) => (n === 1 ? "Found 1 skill" : `Found ${n} skills`),
  from: (parts: readonly string[]) => `From ${parts.join(" · ")}`,
  importName: (name: string) => `Import ${name}`,
  files: (n: number, k: number) =>
    [n === 1 ? "1 file" : `${n} files`, k > 0 ? (k === 1 ? "1 script" : `${k} scripts`) : null]
      .filter(Boolean)
      .join(" · "),
  warnings: (n: number) => (n === 1 ? "1 warning" : `${n} warnings`),
  findingsLabel: "Scan findings",
  conflict: (name: string) => `You already have “${name}”. Rename yours first.`,
  updateTarget: (name: string) => `Saves a new version of your “${name}”.`,
  landing: "They're saved as your personal skills, marked as outside content.",
  selected: (k: number, n: number) => `${k} of ${n} selected`,
  discard: "Discard",
  apply: (k: number) => (k === 1 ? "Import 1 skill" : `Import ${k} skills`),
  applying: "Importing…",
  pickOne: "Pick at least one skill.",
  room: (r: number) => `You can have 100 skills. You have room for ${r} more.`,
} as const;

export type ImportRowStatus = "ok" | "warnings" | "blocked" | "conflict";

/** The row's status, as the server's view states it (a block always reads blocked). */
export function importRowStatus(item: SkillImportItemView): ImportRowStatus {
  if (item.blockedBy || item.status === "blocked") return "blocked";
  return item.status;
}

/** The first blocking finding of a blocked skill, when the view names no block of its own. */
function firstBlock(item: SkillImportItemView): SkillFinding | undefined {
  return item.findings.find((f) => f.severity === "block");
}

/**
 * Why a skill can't be imported (§ 8.4): a secret (its line, never its value), a program, a SKILL.md without a name or
 * description, an unknown tool, the size limits, or another blocking finding in its file's sentence.
 */
export function blockedReason(item: SkillImportItemView): string {
  const block = item.blockedBy;
  if (block?.kind === "limits") return "Can't import: over 100 files or 5 MB.";
  if (block?.kind === "frontmatter") {
    return block.reason === "missing_name" ||
      block.reason === "missing_description" ||
      block.reason === "missing_frontmatter"
      ? "Can't import: SKILL.md has no name or description."
      : "Can't import: SKILL.md's frontmatter isn't valid.";
  }
  const finding = block?.kind === "finding" ? block.finding : firstBlock(item);
  if (!finding) return "Can't import this skill.";
  switch (finding.code) {
    case "secret":
      return finding.line
        ? `Can't import: a secret on line ${finding.line} of ${finding.path}.`
        : `Can't import: a secret in ${finding.path}.`;
    case "executable":
      return `Can't import: a program (${finding.path}).`;
    case "allowed_tools_unknown":
      // The finding carries no tool name (a finding never carries matched text).
      return "Can't import: allowed-tools names a tool Tandem doesn't offer.";
    default:
      return `Can't import: ${finding.path} ${findingSentence(finding.code)}`;
  }
}

/** "{path}, line {n}: {finding}" (or "{path}: {finding}" without a line). */
function findingLine(f: SkillFinding): string {
  return `${f.path}${f.line ? `, line ${f.line}` : ""}: ${findingSentence(f.code)}`;
}

/** "From github.com/acme/skills · main · a1b2c3d" / "From skills.zip". */
function originLine(view: SkillImportView): string | null {
  const o = view.origin;
  if (!o) return null;
  const where = o.host ? [o.host, o.path].filter(Boolean).join("/") : (o.filename ?? null);
  const parts = [where, o.ref, o.commit?.slice(0, 7)].filter((p): p is string => !!p);
  return parts.length > 0 ? IMPORT_PREVIEW_COPY.from(parts) : null;
}

const TOUCH = "max-lg:h-11";
const CHECK_TARGET = "flex shrink-0 cursor-pointer items-center justify-center max-lg:-m-3 max-lg:size-11";

export function ImportSkillsPreview({
  view,
  selected,
  onToggle,
  onApply,
  onDiscard,
  room,
  updateTarget,
  busy = false,
}: {
  view: SkillImportView;
  /** The chosen names (local state in the container). */
  selected: ReadonlySet<string>;
  onToggle: (name: string, on: boolean) => void;
  onApply: () => void;
  onDiscard: () => void;
  /** How many more skills the person may have (the 100 cap); null when unknown. */
  room: number | null;
  /** Update from source (`?update=`): the person's skill this import saves a new version of. */
  updateTarget?: { id: string; name: string } | null;
  /** Import or Discard is in flight. */
  busy?: boolean;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const roomId = `import-skills-room-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const reasonId = `import-skills-reason-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  // The preview arrives after a wait: focus moves to its heading (the 07.26 import's pattern).
  useEffect(() => {
    heading.current?.focus();
  }, []);

  const isTarget = (item: SkillImportItemView) =>
    !!updateTarget && importRowStatus(item) !== "blocked" && item.conflictSkillId === updateTarget.id;
  const selectable = (item: SkillImportItemView) => {
    const status = importRowStatus(item);
    return status === "ok" || status === "warnings" || isTarget(item);
  };
  const k = view.skills.filter((s) => selectable(s) && selected.has(s.name)).length;
  const n = view.skills.length;
  const none = k === 0;
  const overRoom = room !== null && k > room;
  const origin = originLine(view);

  return (
    <section
      data-testid="import-skills-preview"
      aria-labelledby="import-skills-preview-heading"
      className="grid gap-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2
          id="import-skills-preview-heading"
          ref={heading}
          tabIndex={-1}
          className="rounded-sm font-semibold text-[15px] tracking-tight outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          {IMPORT_PREVIEW_COPY.found(n)}
        </h2>
        {origin ? (
          <p className="min-w-0 break-all font-mono text-[12px] text-muted-foreground">{origin}</p>
        ) : null}
      </div>

      <ul className="divide-y rounded-xl border bg-card shadow-xs">
        {view.skills.map((item) => (
          <ImportRow
            key={item.name}
            item={item}
            checked={selectable(item) && selected.has(item.name)}
            enabled={selectable(item) && !busy}
            target={isTarget(item)}
            onToggle={(on) => onToggle(item.name, on)}
          />
        ))}
      </ul>

      <div className="sticky bottom-0 -mx-4 grid gap-2 border-t bg-background/95 px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+12px)] backdrop-blur sm:-mx-6 sm:px-6 sm:pb-3">
        <p className="text-[12px] text-muted-foreground">{IMPORT_PREVIEW_COPY.landing}</p>
        <div className="flex flex-wrap items-center gap-2">
          <p
            role="status"
            data-testid="import-skills-selection"
            className="mr-auto font-medium text-[13px] tabular-nums max-sm:w-full"
          >
            {IMPORT_PREVIEW_COPY.selected(k, n)}
          </p>
          <Button
            type="button"
            variant="ghost"
            data-testid="import-skills-discard"
            disabled={busy}
            className={cn(TOUCH, "max-sm:w-full")}
            onClick={onDiscard}
          >
            {IMPORT_PREVIEW_COPY.discard}
          </Button>
          <Button
            type="button"
            data-testid="import-skills-apply"
            disabled={busy || none || overRoom}
            aria-describedby={none ? reasonId : overRoom ? roomId : undefined}
            className={cn(TOUCH, "max-sm:w-full")}
            onClick={onApply}
          >
            {busy ? <Spinner /> : null}
            {busy ? IMPORT_PREVIEW_COPY.applying : IMPORT_PREVIEW_COPY.apply(k)}
          </Button>
        </div>
        {none ? (
          <p id={reasonId} className="text-[12px] text-muted-foreground">
            {IMPORT_PREVIEW_COPY.pickOne}
          </p>
        ) : null}
        {room !== null ? (
          <p
            id={roomId}
            className={cn(
              "text-[12px] tabular-nums",
              overRoom ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {IMPORT_PREVIEW_COPY.room(room)}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function ImportRow({
  item,
  checked,
  enabled,
  target,
  onToggle,
}: {
  item: SkillImportItemView;
  checked: boolean;
  enabled: boolean;
  target: boolean;
  onToggle: (on: boolean) => void;
}) {
  const base = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const reasonId = `import-skill-reason-${base}`;
  const findingsId = `import-skill-findings-${base}`;
  const status = importRowStatus(item);
  const warnings = item.findings.filter((f) => f.severity === "warn");
  // Warnings are expanded by default (§ 8.4): the person reads them before importing.
  const [open, setOpen] = useState(true);
  const reason =
    status === "blocked"
      ? blockedReason(item)
      : target
        ? IMPORT_PREVIEW_COPY.updateTarget(item.name)
        : status === "conflict"
          ? IMPORT_PREVIEW_COPY.conflict(item.name)
          : null;
  const refused = status === "blocked" || (status === "conflict" && !target);

  return (
    <li
      data-testid="import-skill-row"
      data-name={item.name}
      data-status={status}
      className="grid gap-2 px-4 py-3"
    >
      <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <label className={CHECK_TARGET}>
          <input
            type="checkbox"
            checked={checked}
            disabled={!enabled}
            aria-label={IMPORT_PREVIEW_COPY.importName(item.name)}
            aria-describedby={reason ? reasonId : undefined}
            onChange={(e) => onToggle(e.currentTarget.checked)}
            className="size-4 shrink-0 accent-primary max-lg:size-5"
          />
        </label>
        <span
          className={cn(
            "min-w-0 max-w-full truncate font-mono font-semibold text-[13px]",
            refused && "text-muted-foreground",
          )}
          title={item.name}
        >
          {item.name}
        </span>
        {item.description && !refused ? (
          <span className="min-w-0 flex-[1_1_12rem] truncate text-[12px] text-muted-foreground max-sm:basis-full">
            <UntrustedText text={item.description} className="whitespace-nowrap" />
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {!refused ? (
          <span className="shrink-0 text-[12px] text-muted-foreground tabular-nums">
            {IMPORT_PREVIEW_COPY.files(item.fileCount, item.scriptCount)}
          </span>
        ) : null}
        {warnings.length > 0 && !refused ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={findingsId}
            onClick={() => setOpen((v) => !v)}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 font-medium text-[12px] text-amber-800 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:min-h-11 dark:bg-amber-400/15 dark:text-amber-300"
          >
            <ShieldAlert aria-hidden className="size-3.5" />
            {IMPORT_PREVIEW_COPY.warnings(warnings.length)}
            <ChevronDown aria-hidden className={cn("size-3.5 transition-transform", open && "rotate-180")} />
          </button>
        ) : null}
      </div>
      {reason ? (
        <p
          id={reasonId}
          className={cn(
            "pl-7 text-[12px]",
            status === "blocked" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {reason}
        </p>
      ) : null}
      {warnings.length > 0 && !refused ? (
        <ul
          id={findingsId}
          aria-label={IMPORT_PREVIEW_COPY.findingsLabel}
          hidden={!open}
          className="grid gap-1 pl-7 text-[12px] text-muted-foreground"
        >
          {warnings.map((f) => (
            <li key={`${f.code}:${f.path}:${f.line ?? 0}`} className="break-words">
              {findingLine(f)}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
