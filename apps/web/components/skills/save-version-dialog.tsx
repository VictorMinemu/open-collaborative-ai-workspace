"use client";

import type { SkillFinding } from "@ocw/contracts";
import { ShieldX } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { describedBy, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  type AnySkillScope,
  bumpVersion,
  findingSentence,
  refusalText,
  scopeKey,
  type VersionBump,
} from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * 07.27 (D-04, D-13, D-59; UI-SPEC § 2.5; U-7, U-10): Save a new version. The person's working copy becomes one
 * version with one changelog: the bump is Patch / Minor / Major (never free text, U-10; the next version comes from
 * `bumpVersion`), "What changed" is required from the second version, and one sentence says who the new version
 * changes things for (S3). Presentational: the container sends the save and passes back what the server answered
 * (blocking findings, a cap, an error). Findings show a code's sentence, a path and a line, never a value (T-0727-23-I).
 */

/** The editor's refusal tones (`text-file-editor.tsx` BLOCKING / WARNING), for strips outside the editor. */
export const BLOCKING_TONES =
  "border-red-200 bg-red-50 text-red-800 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300";
export const WARNING_TONES =
  "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200";

/** 44 px controls below 1024 (UI-SPEC "Touch"). */
export const TOUCH = "max-lg:h-11";

/** How many blocking findings the strip lists before "and {n} more". */
export const BLOCKED_SHOWN = 5;

const SAY_WHAT_CHANGED = "Say in a few words what changed.";
const CHANGELOG_MIN = 3;
const CHANGELOG_MAX = 200;

/** "What changed" is required (3–200 characters, trimmed) from the second version on (D-04). */
export function changelogError(text: string, firstVersion: boolean): string | null {
  if (firstVersion) return null;
  return text.trim().length < CHANGELOG_MIN ? SAY_WHAT_CHANGED : null;
}

/** Sentences that already name what they are about (`allowed-tools …`, `SKILL.md is …`): no path in front. */
const SELF_NAMED = /^(?:allowed-tools|SKILL\.md)\b/u;

/**
 * One blocking finding as a line of the strip (§ 2.5): "A secret on line 12 of scripts/send.sh." · "scripts/tool is a
 * program. Programs can't be part of a skill." · "allowed-tools names a tool OCW doesn't offer: shell.". With
 * `skillMdLabel` (the New skill form: "Instructions"), a finding in `SKILL.md` reads "{label}, line {n}: {finding}".
 * Only the code, the path, the line and a tool name go in: a finding never carries the matched text.
 */
export function blockedFindingLine(
  finding: SkillFinding,
  opts: { skillMdLabel?: string; tool?: string | null } = {},
): string {
  const sentence = findingSentence(finding.code, { tool: opts.tool ?? null });
  if (opts.skillMdLabel && finding.path === "SKILL.md") {
    const where = finding.line ? `${opts.skillMdLabel}, line ${finding.line}` : opts.skillMdLabel;
    const what = finding.code === "secret" ? "a secret (never shown)." : sentence;
    return `${where}: ${what}`;
  }
  if (finding.code === "secret") {
    return finding.line
      ? `A secret on line ${finding.line} of ${finding.path}.`
      : `A secret in ${finding.path}.`;
  }
  return SELF_NAMED.test(sentence) ? sentence : `${finding.path} ${sentence}`;
}

/**
 * The red strip of blocking findings (`role="alert"`): at most five lines, each a link-button
 * that opens that file at that line, then "and {n} more". Shared with the New skill form.
 */
export function BlockedFindings({
  findings,
  skillMdLabel,
  onOpenFinding,
  className,
}: {
  findings: readonly SkillFinding[];
  skillMdLabel?: string;
  onOpenFinding?: (path: string, line: number | null) => void;
  className?: string;
}) {
  const shown = findings.slice(0, BLOCKED_SHOWN);
  const more = findings.length - shown.length;
  return (
    <div
      role="alert"
      data-testid="save-version-blocked"
      className={cn("grid gap-1.5 rounded-lg border px-3 py-2.5 text-[13px]", BLOCKING_TONES, className)}
    >
      <p className="flex items-center gap-1.5 font-semibold">
        <ShieldX aria-hidden className="size-3.5 shrink-0" />
        This version can't be saved:
      </p>
      <ul className="grid gap-0.5 pl-5">
        {shown.map((f) => {
          const line = blockedFindingLine(f, skillMdLabel ? { skillMdLabel } : {});
          return (
            <li key={`${f.code}:${f.path}:${f.line ?? 0}`} className="min-w-0">
              {onOpenFinding ? (
                <Button
                  type="button"
                  variant="link"
                  data-testid="save-version-finding"
                  data-path={f.path}
                  className="h-auto max-w-full justify-start whitespace-normal p-0 text-left font-normal text-[13px] text-inherit underline underline-offset-2 max-lg:min-h-11 max-lg:w-full"
                  onClick={() => onOpenFinding(f.path, f.line ?? null)}
                >
                  {line}
                </Button>
              ) : (
                <span className="break-words">{line}</span>
              )}
            </li>
          );
        })}
      </ul>
      {more > 0 ? <p className="pl-5">and {more} more</p> : null}
    </div>
  );
}

export interface SaveVersionFile {
  path: string;
  /** Lines added and removed in a modified text file; null until read (or for a file read in pages, or a binary). */
  added: number | null;
  removed: number | null;
  status: "added" | "modified" | "deleted" | "renamed";
}

export interface SaveVersionDialogProps {
  open: boolean;
  title: string;
  /** The version the working copy started from ("1.3.0"). */
  baseVersion: string;
  /** No version exists yet: "What changed" is optional. */
  firstVersion: boolean;
  scope: AnySkillScope;
  /** People other than the viewer who installed this personal skill. */
  sharedInstalls: number;
  /** Team, company and project skills: the stable version everyone else stays on (default: `baseVersion`). */
  candidateNote?: { stable: string };
  files: readonly SaveVersionFile[];
  pending: boolean;
  /** The server's blocking findings (422); the dialog stays open. */
  blocked?: readonly SkillFinding[] | null;
  capRefusal?: "skill_version_cap" | "skill_cap_reached" | "too_big" | null;
  /** "Couldn't save the version. Try again." or the offline sentence. */
  error?: string | null;
  /** Tests and a reopened dialog start with this text. */
  initialChangelog?: string;
  onConfirm: (save: { bump: VersionBump; changelog: string }) => void;
  onOpenFinding: (path: string, line: number | null) => void;
  onClose: () => void;
}

const BUMPS: readonly { value: VersionBump; label: string }[] = [
  { value: "patch", label: "Patch" },
  { value: "minor", label: "Minor" },
  { value: "major", label: "Major" },
];

const plural = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);

/** The S3 sentence: who the new version changes things for. */
export function saveVersionSentence(scope: AnySkillScope, sharedInstalls: number, stable: string): string {
  if (scopeKey(scope) === "personal") {
    return sharedInstalls > 0
      ? `It becomes the version your agents use from the next turn, and the version for the ${plural(sharedInstalls, "person", "people")} you shared it with.`
      : "It becomes the version your agents use from the next turn.";
  }
  return `It becomes a candidate. People trying new versions get it; everyone else stays on ${stable} until it's promoted.`;
}

function fileChange(f: SaveVersionFile): string {
  if (f.status === "added") return "(new)";
  if (f.status === "deleted") return "(deleted)";
  if (f.status === "renamed") return "(renamed)";
  if (f.added === null || f.removed === null) return "";
  return `(+${f.added} −${f.removed})`;
}

function capSentence(cap: NonNullable<SaveVersionDialogProps["capRefusal"]>): string {
  return cap === "too_big" ? "This skill is over 5 MB. Remove some files." : refusalText(cap);
}

export function SaveVersionDialog({
  open,
  title,
  baseVersion,
  firstVersion,
  scope,
  sharedInstalls,
  candidateNote,
  files,
  pending,
  blocked,
  capRefusal,
  error,
  initialChangelog = "",
  onConfirm,
  onOpenFinding,
  onClose,
}: SaveVersionDialogProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const changelogId = `save-version-changelog-${uid}`;
  const changelogRef = useRef<HTMLInputElement>(null);
  const [bump, setBump] = useState<VersionBump>("patch");
  const [changelog, setChangelog] = useState(initialChangelog);
  const [tried, setTried] = useState(false);
  if (!open) return null;

  const next = bumpVersion(baseVersion, bump);
  const invalid = changelogError(changelog, firstVersion);
  const shownError = tried ? (invalid ?? undefined) : undefined;
  const save = () => {
    if (pending) return;
    setTried(true);
    if (invalid) return;
    onConfirm({ bump, changelog: changelog.trim() });
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !pending && onClose()}>
      <DialogContent data-testid="save-version-dialog" initialFocus={changelogRef} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Save a new version</DialogTitle>
          <DialogDescription className="break-words text-[13px]">{title}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <div className="grid gap-2">
            <span className="font-medium text-sm">Version</span>
            <div className="flex flex-wrap items-center gap-3">
              <Tabs
                value={bump}
                onValueChange={(v) => setBump(v as VersionBump)}
                data-testid="save-version-bump"
              >
                <TabsList aria-label="Kind of change">
                  {BUMPS.map((b) => (
                    <TabsTrigger key={b.value} value={b.value} disabled={pending}>
                      {b.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
              <span aria-hidden className="text-muted-foreground">
                →
              </span>
              <span className="font-mono font-semibold text-sm" data-testid="save-version-next">
                {next}
              </span>
            </div>
          </div>
          <FormField id={changelogId} label="What changed" error={shownError}>
            <Input
              ref={changelogRef}
              id={changelogId}
              data-testid="save-version-changelog"
              value={changelog}
              maxLength={CHANGELOG_MAX}
              required={!firstVersion}
              disabled={pending}
              aria-invalid={!!shownError}
              aria-describedby={describedBy(changelogId, shownError)}
              autoComplete="off"
              className={cn(TOUCH, "max-lg:text-base")}
              onChange={(e) => setChangelog(e.currentTarget.value)}
            />
          </FormField>
          {files.length > 0 ? (
            <p className="text-muted-foreground text-xs">
              {plural(files.length, "file changed", "files changed")}:{" "}
              {files.map((f, i) => (
                <span key={f.path}>
                  {i > 0 ? <span aria-hidden> · </span> : null}
                  <span className="break-all font-mono">{f.path}</span> {fileChange(f)}
                </span>
              ))}
            </p>
          ) : null}
          <p className="text-[13px]">
            {saveVersionSentence(scope, sharedInstalls, candidateNote?.stable ?? baseVersion)}
          </p>
          {blocked && blocked.length > 0 ? (
            <BlockedFindings findings={blocked} onOpenFinding={onOpenFinding} />
          ) : null}
          {capRefusal ? (
            <p role="alert" className={cn("rounded-lg border px-3 py-2 text-[13px]", BLOCKING_TONES)}>
              {capSentence(capRefusal)}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-[13px] text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" className={TOUCH} disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              data-testid="save-version-confirm"
              className={TOUCH}
              disabled={pending}
              onClick={save}
            >
              {pending ? <Spinner /> : null}
              {pending ? "Saving…" : "Save version"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
