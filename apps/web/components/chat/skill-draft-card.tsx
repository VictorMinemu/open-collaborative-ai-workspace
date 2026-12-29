"use client";

import {
  type AgentCardStatus,
  revealInvisible,
  type SkillDraftCardState,
  type SkillDraftCardView,
} from "@ocw/contracts";
import {
  ArrowUpRight,
  Check,
  CircleCheck,
  GitCompareArrows,
  Hourglass,
  KeyRound,
  Pencil,
  ShieldX,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import Link from "next/link";
import { type ReactNode, type Ref, useId, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { CARD_ACTIONS } from "@/components/chat/agent-card-styles";
import { Markdown } from "@/components/markdown/markdown";
import { findingLine } from "@/components/skills/findings-list";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { clockFormat } from "@/lib/clock";
import { findingSentence } from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * 07.27 (D-11, D-12, D-14; UI-SPEC § 7, U-17, U-18): the body of the platform-owned `skill_draft` card, the pure
 * counterpart of `ProfileCardView`. The Agent Card frame draws the kind row ("Skill", `Puzzle`), the pill
 * (`skillCardPill`) and the title (`skillCardTitle`: "New skill: {title}" / "Update to {title}"); this body shows the
 * outside-content line, the facts, the Preview / Source toggle, the files, the update's diff entry, the warnings, the
 * S3 line and Save · Edit · Discard. Plan 34 mounts it and wires the decision.
 *
 * Text the agent wrote (description, changelog, file text) renders only through `UntrustedText`; the body previews
 * through the shared `<Markdown variant="document">` (no raw HTML, `safeUrl` links) or shows as source with every
 * hidden character revealed. Only the asker gets buttons; the server's `skill.save` decision decides regardless.
 */

/** How long "Already decided" replaces the footer before the card shows the server's state (07.24 mechanism). */
export const SKILL_CARD_ALREADY_MS = 3_000;

const BLOCKING =
  "border-red-200 bg-red-50 text-red-800 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300";
const WARNING =
  "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200";
const STRIP = "flex min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-4";
/** Every footer button: full width on phones, 44 px below 1024 (UI-SPEC § 7 Layout). */
const ACT = "max-sm:w-full max-lg:h-11";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FILES_SHOWN = 3;
const WARNINGS_SHOWN = 3;

const decidedFmt = clockFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** An open card (pending, blocked, stale) past its expiry reads expired before the server's job marks it. */
export function skillCardShownState(
  view: Pick<SkillDraftCardView, "state" | "expiresAt">,
  now: number,
): SkillDraftCardState {
  const open = view.state === "pending" || view.state === "blocked" || view.state === "stale";
  return open && new Date(view.expiresAt).getTime() <= now ? "expired" : view.state;
}

/** The frame's pill (UI-SPEC § 7 Kind row); "Waiting" for anyone but the asker. */
export function skillCardPill(
  state: SkillDraftCardState,
  isAsker = true,
  undone = false,
): { status: AgentCardStatus; label: string } {
  if (undone) return { status: "cancelled", label: "Undone" };
  switch (state) {
    case "saved":
      return { status: "succeeded", label: "Saved" };
    case "discarded":
      return { status: "cancelled", label: "Discarded" };
    case "expired":
      return { status: "info", label: "Expired" };
    case "stale":
      return { status: "pending", label: "Changed" };
    case "blocked":
      return { status: "failed", label: "Needs a fix" };
    default:
      return { status: "pending", label: isAsker ? "Waiting for you" : "Waiting" };
  }
}

/** The frame's title: "New skill: {title}" / "Update to {title}" / "Your copy of {title}". */
export function skillCardTitle(view: Pick<SkillDraftCardView, "mode" | "title" | "copy">): string {
  if (view.copy) return `Your copy of ${view.title}`;
  return view.mode === "update" ? `Update to ${view.title}` : `New skill: ${view.title}`;
}

/**
 * "Expires in 14 days" / "Expires in 1 day"; within a day "Expires in 5 h" (at least 1 h). Days round to the nearest
 * one, like the approval card's timer: a draft posted a moment ago reads "14 days", as it lasts 14 days.
 */
function expiresIn(iso: string, now: number): string {
  const left = new Date(iso).getTime() - now;
  if (left <= DAY) return `Expires in ${Math.max(1, Math.round(left / HOUR))} h`;
  const days = Math.max(1, Math.round(left / DAY));
  return `Expires in ${days} ${days === 1 ? "day" : "days"}`;
}

/** "Nova" at the start of a sentence. */
const sentenceStart = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** ADR-0160: what an undone change left behind. */
export function skillUndoneText(view: Pick<SkillDraftCardView, "mode" | "copy" | "current">): string {
  if (view.mode === "update") return `Undone. Version ${view.current?.version ?? "before"} is in use again.`;
  return view.copy ? "Undone. The original skill applies again." : "Undone. The skill was removed.";
}

export interface SkillDraftCardProps {
  view: SkillDraftCardView;
  /** The agent that drafted it. */
  agentName: string;
  /** The person who asked for it, by name ("Only {asker} can save this skill."). */
  askerName: string;
  isAsker: boolean;
  busy: "save" | "discard" | null;
  /** A lost race: "Already decided" replaces the footer for 3 s (the caller's timer, `SKILL_CARD_ALREADY_MS`). */
  already: boolean;
  now: number;
  /** Focus lands here after a decision made in this card. */
  decidedRef?: Ref<HTMLDivElement> | undefined;
  onSave: () => void;
  onEdit: () => void;
  onDiscard: () => void;
  /** ADR-0160: takes the saved change back. */
  onUndo?: (() => void) | undefined;
  undoing?: boolean;
  /** Update mode's Show changes: the caller opens `SkillDraftDiffDialog` with the draft's files. */
  onShowChanges?: () => void;
  /** Preview (default) or Source first. */
  defaultMode?: "preview" | "source";
}

/** Why Save cannot run as the draft is: the strip's words and its look. */
function blockedStrip(
  view: SkillDraftCardView,
  agent: string,
): { tone: "red" | "amber"; icon: "key" | "shield" | "alert"; text: string } | null {
  const b = view.blocked;
  if (!b) return null;
  if (b.code === "secret") {
    const where = b.path ? ` in ${b.path}${b.line ? `, line ${b.line}` : ""}` : "";
    return {
      tone: "red",
      icon: "key",
      text: `This draft has what looks like a secret${where}. Ask ${agent} to remove it, or use Edit.`,
    };
  }
  if (b.code === "name_taken") {
    return {
      tone: "amber",
      icon: "alert",
      text: `You already have a skill named “${view.name}”. Edit to rename it, or ask ${agent} to update that skill.`,
    };
  }
  if (b.code === "cap_reached") {
    return { tone: "amber", icon: "alert", text: "You have 100 skills. Delete or archive one, then save." };
  }
  const where = b.path ? `${b.path}${b.line ? `, line ${b.line}` : ""}: ` : "";
  return {
    tone: "red",
    icon: "shield",
    text: `This draft can't be saved: ${where}${findingSentence(b.code)} Ask ${agent} to fix it, or use Edit.`,
  };
}

export function SkillDraftCard(props: SkillDraftCardProps) {
  const { view, agentName, askerName, isAsker, busy, already, now, decidedRef } = props;
  const ids = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const shown = skillCardShownState(view, now);
  const open = shown === "pending" || shown === "blocked" || shown === "stale";
  const disabled = busy !== null;
  const Agent = sentenceStart(agentName);
  const update = view.mode === "update" && view.current !== null;
  const [mode, setMode] = useState<"preview" | "source">(props.defaultMode ?? "preview");
  const [bodyOpen, setBodyOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [warningsOpen, setWarningsOpen] = useState(false);

  const strip = open && shown !== "stale" ? blockedStrip(view, Agent) : null;
  const stripId = `${ids}-blocked`;
  const bodyId = `${ids}-body`;
  const filesId = `${ids}-files`;
  const warnings = view.findings;
  const shownWarnings = warningsOpen ? warnings : warnings.slice(0, WARNINGS_SHOWN);

  let footer: ReactNode = null;
  if (already) {
    footer = (
      <div className={CARD_ACTIONS}>
        <div
          ref={decidedRef}
          tabIndex={-1}
          className="flex min-h-8 items-center gap-1.5 font-medium text-[13px] text-foreground outline-none"
        >
          <CircleCheck aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          Already decided
        </div>
      </div>
    );
  } else if (shown === "saved" && view.undone) {
    footer = (
      <div className={CARD_ACTIONS}>
        <div
          ref={decidedRef}
          tabIndex={-1}
          data-testid="skill-card-undone"
          className="flex min-w-0 items-start gap-1.5 text-[13px] text-muted-foreground leading-5 outline-none"
        >
          <Undo2 aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          {skillUndoneText(view)}
        </div>
      </div>
    );
  } else if (shown === "saved") {
    const by = isAsker ? "you" : (view.decided?.by ?? askerName);
    footer = (
      <div className={CARD_ACTIONS}>
        <div
          ref={decidedRef}
          tabIndex={-1}
          data-testid="skill-card-decided"
          className="grid min-w-0 basis-full gap-1 outline-none @[26rem]:basis-auto"
        >
          <p className="flex min-w-0 items-start gap-1.5 font-medium text-[13px] text-emerald-800 leading-5 dark:text-emerald-300">
            <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words">
              {view.decided?.edited ? `Saved by ${by} with changes` : `Saved by ${by}`}
              {view.decided ? (
                <time
                  dateTime={view.decided.at}
                  className="whitespace-nowrap font-normal text-muted-foreground text-xs"
                >
                  {" "}
                  · {decidedFmt.format(new Date(view.decided.at))}
                </time>
              ) : null}
            </span>
          </p>
        </div>
        {isAsker && view.mayUndo && props.onUndo ? (
          <Button
            size="sm"
            variant="ghost"
            className={cn(ACT, "@[26rem]:ml-auto")}
            disabled={props.undoing}
            onClick={props.onUndo}
            data-testid="skill-card-undo"
          >
            {props.undoing ? <Spinner /> : <Undo2 aria-hidden />}
            Undo
          </Button>
        ) : null}
        {isAsker && view.skillId ? (
          <Link
            href={`/skills/${view.skillId}`}
            data-testid="skill-card-open"
            className={cn(
              buttonVariants({ variant: "outline", size: "sm" }),
              ACT,
              !view.mayUndo && "@[26rem]:ml-auto",
            )}
          >
            <ArrowUpRight aria-hidden />
            Open skill
          </Link>
        ) : null}
      </div>
    );
  } else if (shown === "discarded" || shown === "expired") {
    footer = (
      <div className={CARD_ACTIONS}>
        <div
          ref={decidedRef}
          tabIndex={-1}
          className="flex min-w-0 items-start gap-1.5 text-[13px] text-muted-foreground leading-5 outline-none"
        >
          {shown === "expired" ? <Hourglass aria-hidden className="mt-0.5 size-3.5 shrink-0" /> : null}
          {shown === "expired"
            ? `Not saved in time. Ask ${agentName} to draft it again.`
            : `Discarded. Ask ${agentName} again any time.`}
        </div>
      </div>
    );
  } else if (isAsker) {
    // DOM order Save, Edit, Discard (the phone's stack); from @[26rem] Edit sits at the start, Discard + Save at the end.
    footer = (
      <div data-testid="skill-card-actions" className={CARD_ACTIONS}>
        {shown === "stale" ? null : (
          <Button
            size="sm"
            className={cn(ACT, "@[26rem]:order-3")}
            disabled={disabled || strip !== null}
            aria-describedby={strip ? stripId : undefined}
            onClick={props.onSave}
            data-testid="skill-card-save"
          >
            {busy === "save" ? <Spinner /> : <Check aria-hidden />}
            {busy === "save" ? "Saving…" : "Save"}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          className={cn(ACT, "@[26rem]:order-1")}
          disabled={disabled}
          onClick={props.onEdit}
          data-testid="skill-card-edit"
        >
          <Pencil aria-hidden />
          Edit
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className={cn(ACT, "@[26rem]:order-2 @[26rem]:ml-auto")}
          disabled={disabled}
          onClick={props.onDiscard}
          data-testid="skill-card-discard"
        >
          {busy === "discard" ? <Spinner /> : null}
          Discard
        </Button>
      </div>
    );
  }

  const StripIcon = strip?.icon === "shield" ? ShieldX : TriangleAlert;

  return (
    <div data-testid="skill-card" data-state={shown} data-mode={view.mode} className="grid min-w-0">
      <div className="grid min-w-0 gap-3 px-3.5 pb-3.5">
        {view.outsideContent ? (
          <p role="note" data-testid="skill-card-outside" className={cn(STRIP, WARNING)}>
            <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 break-words">
              {Agent} wrote this after reading outside content. Check every line before you save.
            </span>
          </p>
        ) : null}

        <dl data-testid="skill-card-facts" className="grid min-w-0 gap-2.5">
          <div className="grid min-w-0 gap-0.5">
            <dt className="text-[11.5px] text-muted-foreground">Name</dt>
            <dd className="min-w-0 break-all font-mono text-[13px] leading-5">{view.name}</dd>
          </div>
          <div className="grid min-w-0 gap-0.5">
            <dt className="text-[11.5px] text-muted-foreground">Description</dt>
            <dd className="min-w-0 text-[13.5px] leading-5">
              <UntrustedText text={revealInvisible(view.description)} clampLines={3} />
            </dd>
          </div>
          {update && view.current ? (
            <>
              <div className="grid min-w-0 gap-0.5">
                <dt className="text-[11.5px] text-muted-foreground">Version</dt>
                <dd className="min-w-0 font-mono text-[13px] leading-5">
                  {view.current.version} → {view.next}
                </dd>
              </div>
              {view.changelog ? (
                <div className="grid min-w-0 gap-0.5">
                  <dt className="text-[11.5px] text-muted-foreground">What changed</dt>
                  <dd className="min-w-0 text-[13.5px] leading-5">
                    <UntrustedText text={revealInvisible(view.changelog)} clampLines={3} />
                  </dd>
                </div>
              ) : null}
            </>
          ) : null}
        </dl>

        <div className="grid min-w-0 gap-2">
          <Tabs value={mode} onValueChange={(next) => setMode(next === "source" ? "source" : "preview")}>
            <TabsList
              aria-label="Show the skill as"
              data-testid="skill-card-mode"
              className="h-8 max-lg:h-11"
            >
              <TabsTrigger value="preview" className="h-7 text-[12.5px] max-lg:h-9">
                Preview
              </TabsTrigger>
              <TabsTrigger value="source" className="h-7 text-[12.5px] max-lg:h-9">
                Source
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div
            id={bodyId}
            className={cn(
              "relative min-w-0 overflow-hidden rounded-lg border bg-background px-3 py-2 transition-[max-height] duration-150 motion-reduce:transition-none",
              !bodyOpen && "max-h-72",
            )}
          >
            {mode === "preview" ? (
              <Markdown text={view.body} variant="document" />
            ) : (
              <UntrustedText
                text={revealInvisible(view.body)}
                mono
                className="block text-[12px] leading-[18px]"
              />
            )}
            {bodyOpen ? null : (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-background to-transparent"
              />
            )}
          </div>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto min-h-6 justify-self-start px-0 max-lg:min-h-11"
            aria-expanded={bodyOpen}
            aria-controls={bodyId}
            onClick={() => setBodyOpen((v) => !v)}
          >
            {bodyOpen ? "Show less" : "Show all"}
          </Button>
        </div>

        {view.files.length > 0 ? (
          <div data-testid="skill-card-files" className="grid min-w-0 gap-1.5">
            <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-muted-foreground">
              <span>
                {view.files.length} {view.partial ? "changed " : ""}
                {view.files.length === 1 ? "file" : "files"}
              </span>
              {view.files.slice(0, FILES_SHOWN).map((f) => (
                <span key={f.path} className="min-w-0 break-all font-mono">
                  <span aria-hidden>· </span>
                  {f.path}
                </span>
              ))}
              {view.files.length > FILES_SHOWN ? (
                <span>and {view.files.length - FILES_SHOWN} more</span>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-xs max-lg:h-11 max-lg:min-w-11"
                aria-expanded={filesOpen}
                aria-controls={filesId}
                onClick={() => setFilesOpen((v) => !v)}
              >
                {filesOpen ? "Hide" : "Show"}
              </Button>
            </p>
            {filesOpen ? (
              <ul id={filesId} aria-label="Files" className="grid min-w-0 gap-2">
                {view.files.map((f) => (
                  <li key={f.path} className="grid min-w-0 gap-1 rounded-lg border px-3 py-2">
                    <span className="min-w-0 break-all font-mono text-[12px]">{f.path}</span>
                    {f.text !== undefined ? (
                      <UntrustedText
                        text={revealInvisible(f.text)}
                        mono
                        clampLines={20}
                        className="text-[12px]"
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {update && view.current ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <p className="min-w-0 text-[13px]">
              <span className="font-medium">Changes from {view.current.version}</span>
              {view.changedFiles !== null ? (
                <span className="text-muted-foreground">
                  {" · "}
                  {view.changedFiles} {view.changedFiles === 1 ? "file changed" : "files changed"}
                </span>
              ) : null}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs max-lg:h-11"
              onClick={props.onShowChanges}
              data-testid="skill-card-diff"
            >
              <GitCompareArrows aria-hidden />
              Show changes
            </Button>
          </div>
        ) : null}

        {warnings.length > 0 ? (
          <div data-testid="skill-card-warnings" className={cn(STRIP, WARNING, "grid gap-1")}>
            <p className="flex min-w-0 items-start gap-2 font-medium">
              <TriangleAlert aria-hidden className="size-4 shrink-0" />
              {warnings.length === 1 ? "1 thing to check:" : `${warnings.length} things to check:`}
            </p>
            <ul className="grid min-w-0 gap-0.5 pl-6">
              {shownWarnings.map((f) => (
                <li key={`${f.code}:${f.path}:${f.line ?? 0}`} className="min-w-0 [overflow-wrap:anywhere]">
                  {findingLine(f)}
                </li>
              ))}
            </ul>
            {warnings.length > WARNINGS_SHOWN ? (
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto min-h-6 justify-self-start px-0 pl-6 text-xs max-lg:min-h-11"
                aria-expanded={warningsOpen}
                onClick={() => setWarningsOpen((v) => !v)}
              >
                {warningsOpen ? "Show less" : `and ${warnings.length - WARNINGS_SHOWN} more`}
              </Button>
            ) : null}
          </div>
        ) : null}

        {strip?.icon === "key" ? (
          <div id={stripId} role="alert" data-testid="skill-card-secret" className={cn(STRIP, BLOCKING)}>
            <KeyRound aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{strip.text}</span>
          </div>
        ) : strip ? (
          <div
            id={stripId}
            role="alert"
            data-testid="skill-card-blocked"
            className={cn(STRIP, strip.tone === "red" ? BLOCKING : WARNING)}
          >
            <StripIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{strip.text}</span>
          </div>
        ) : null}

        {open && shown === "stale" ? (
          <p data-testid="skill-card-stale" className={cn(STRIP, WARNING)}>
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 break-words">
              «{view.title}» changed since {agentName} drafted this. Edit to choose what to keep.
            </span>
          </p>
        ) : null}

        {open && !already ? (
          <p className="text-[12px] text-muted-foreground">
            {isAsker
              ? update
                ? `Saves ${view.next} of «${view.title}». Your agents use it from the next turn. ${expiresIn(view.expiresAt, now)}.`
                : `Saved only for you. You can share it later. ${expiresIn(view.expiresAt, now)}.`
              : `Only ${askerName} can save this skill.`}
          </p>
        ) : null}
      </div>
      {footer}
    </div>
  );
}
