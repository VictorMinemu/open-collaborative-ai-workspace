"use client";

import {
  type AgentCard,
  AgentCardProfileRefusal,
  type AgentCardProfileView,
  type AgentCardStatus,
  hasInvisible,
  PROFILE_SECTIONS,
  type ProfileCardState,
  type ProfileSaveResponse,
  revealInvisible,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Check, CircleCheck, FolderOpen, Hourglass, KeyRound, Pencil, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { type ReactNode, type Ref, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { CARD_ACTIONS } from "@/components/chat/agent-card-styles";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { useUpdateAgent } from "@/lib/bots-queries";
import { decideCard, refreshCard } from "@/lib/card-queries";
import { clockFormat } from "@/lib/clock";
import { filesPath } from "@/lib/file-refs";
import { usePersonalScopeId, useProfileSave } from "@/lib/onboarding-queries";
import { useMe, useMembers } from "@/lib/queries";
import { formatProfileSize, PROFILE_LIMIT_KB } from "@/lib/text-file-adapter";
import { cn } from "@/lib/utils";
import { ProfileEditDialog, type ProfileEditSaved } from "./profile-edit-dialog";

export { formatProfileSize };

/**
 * 07.26 (D-06, D-07, D-09, D-61; UI-SPEC § 2.1–2.3): the body of the platform-owned `profile` card. The frame (kind
 * row, title, pill) is the Agent Card's (plan 32 mounts this body and takes the pill from `profilePillOf`). Every value
 * the model wrote (the sections, the suggested name) renders as plain text through `UntrustedText`, never Markdown
 * (C1). Only the person the profile is for (`card.approval.requestedForUserId`) gets the buttons; the API decides
 * again. Save is one tap through the profile route; the rename is a second, separate owner act through the existing
 * `PATCH /agents/:id`, only after the save succeeded and only while the box is checked (reconciliation 1, D-09).
 */

/** How long "Already decided" replaces the footer before the card shows the server's state (07.24 mechanism). */
export const PROFILE_ALREADY_MS = 3_000;
const OFFLINE_TEXT = "You're offline. Try again when you're back online.";
const SAVE_FAILED = "Couldn't save your profile. Try again.";
const NOT_NOW_FAILED = "Couldn't save that. Try again.";

/** The editor's blocking tones (text-file-editor.tsx `BLOCKING`). */
const BLOCKING =
  "border-red-200 bg-red-50 text-red-800 dark:border-red-400/25 dark:bg-red-400/10 dark:text-red-300";
const WARNING =
  "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200";
/** Every footer button: full width on phones, 44 px below 1024 (UI-SPEC § 2.1 Layout). */
const ACT = "max-sm:w-full max-lg:h-11";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const decidedFmt = clockFormat("en", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** The state the card shows, as `data-state` spells it. */
export type ProfileShownState = "pending" | "saved" | "not-saved" | "expired" | "stale" | "blocked";

/** A pending (or blocked) card past its expiry reads expired before the server's job marks it. */
function effectiveState(
  view: Pick<AgentCardProfileView, "state" | "expiresAt">,
  now: number,
): ProfileCardState {
  const open = view.state === "pending" || view.state === "blocked" || view.state === "stale";
  return open && new Date(view.expiresAt).getTime() <= now ? "expired" : view.state;
}

/** The onboarding stage's root (not the hero's fog, which shares `data-fog-stage`). */
const ONBOARDING_STAGE = '[data-testid="onboarding-stage"]';
/** The onboarding stage is open (35-18): its completion moment, not a toast, confirms a Save made there. */
const onOnboardingStage = () =>
  typeof document !== "undefined" && document.querySelector(ONBOARDING_STAGE) !== null;

export function profileShownState(
  view: Pick<AgentCardProfileView, "state" | "expiresAt" | "refusal">,
  now: number,
): ProfileShownState {
  const state = effectiveState(view, now);
  if (state === "not_saved") return "not-saved";
  if (state === "pending" && view.refusal) return "blocked";
  return state;
}

/** "Expires in 14 days" / "Expires in 1 day"; within a day "Expires in 5 h" (at least 1 h). */
export function profileExpiresIn(iso: string, now: number): string {
  const left = new Date(iso).getTime() - now;
  if (left <= DAY) return `Expires in ${Math.max(1, Math.round(left / HOUR))} h`;
  const days = Math.max(1, Math.round(left / DAY));
  return `Expires in ${days} ${days === 1 ? "day" : "days"}`;
}

/** What the viewer's own Save just learned (a content refusal or a newer version), until the server's copy says it. */
export type ProfileLocal = { stale?: boolean; refusal?: AgentCardProfileView["refusal"] } | null;

/**
 * The view to show: the server's, with `local` laid over it while the server still says pending. The frame's pill and
 * the body both read it, so they never disagree (07.26-35).
 */
export function withProfileLocal(view: AgentCardProfileView, local: ProfileLocal): AgentCardProfileView {
  if (!local || view.state !== "pending") return view;
  return {
    ...view,
    ...(local.stale ? { state: "stale" as const } : {}),
    ...(local.refusal ? { refusal: local.refusal } : {}),
  };
}

/** The frame's pill (UI-SPEC § 2.1 Kind row), for plan 32. */
export function profilePillOf(
  view: Pick<AgentCardProfileView, "state" | "expiresAt" | "refusal">,
  isOwner: boolean,
  now: number,
): { status: AgentCardStatus; label: string } {
  switch (profileShownState(view, now)) {
    case "saved":
      return { status: "succeeded", label: "Saved" };
    case "not-saved":
      return { status: "cancelled", label: "Not saved" };
    case "expired":
      return { status: "info", label: "Expired" };
    case "stale":
      return { status: "pending", label: "Changed" };
    case "blocked":
      return { status: "failed", label: "Needs a fix" };
    default:
      return { status: "pending", label: isOwner ? "Waiting for you" : "Waiting" };
  }
}

const headingOf = (key: string) => PROFILE_SECTIONS.find((s) => s.key === key)?.heading ?? key;

/** "Nova" at the start of a sentence; a missing name reads "Your agent" there and "your agent" inside one. */
const sentenceStart = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Which footer act is in flight. */
export type ProfileBusy = "save" | "not_now" | null;

export interface ProfileCardViewProps {
  view: AgentCardProfileView;
  /** The agent's current name. */
  agentName: string;
  /** The person the profile is for, by name ("Only {owner} can save this profile."). */
  ownerName: string;
  isOwner: boolean;
  busy: ProfileBusy;
  /** A lost race: "Already decided" replaces the footer for 3 s. */
  already: boolean;
  renameChecked: boolean;
  /** Open in Docs once saved (the owner's PROFILE.md), null while its scope is unknown. */
  openHref: string | null;
  now: number;
  /** Focus lands here after a decision made in this card. */
  decidedRef?: Ref<HTMLDivElement> | undefined;
  /**
   * WR-02: a tainted proposal shows every line unclamped, and Save and Edit wait until the owner ticks "I've read every
   * line of this profile" (`onReadAll`). Ignored for an untainted proposal.
   */
  readAll?: boolean;
  onReadAll?: (checked: boolean) => void;
  onSave: () => void;
  onEdit: () => void;
  onNotNow: () => void;
  onRename: (checked: boolean) => void;
}

/** The card's body for a given state (pure: rendered as is by tests, driven by `ProfileCard`). */
export function ProfileCardView(props: ProfileCardViewProps) {
  const { view, agentName, ownerName, isOwner, busy, already, renameChecked, openHref, now, decidedRef } =
    props;
  const shown = profileShownState(view, now);
  const refusalId = useId();
  const readAllId = useId();
  const invisibleId = useId();
  const open = shown === "pending" || shown === "blocked" || shown === "stale";
  // WR-02: outside content may hide in any line, so a tainted proposal is never clamped, and Save and Edit wait for the
  // owner's explicit "read every line"; hidden characters are revealed and block one-tap Save (Edit removes them).
  const gated = view.tainted && open && isOwner;
  const mustRead = gated && !props.readAll;
  const hidden =
    gated &&
    (Object.values(view.sections).some((t) => typeof t === "string" && hasInvisible(t)) ||
      (view.agentName !== null && view.agentName !== undefined && hasInvisible(view.agentName)));
  const proposedName =
    view.agentName && view.agentName !== agentName ? revealInvisible(view.agentName) : null;
  const disabled = busy !== null;
  const Agent = sentenceStart(agentName);

  const sections = PROFILE_SECTIONS.flatMap(({ key, heading }) => {
    const text = view.sections[key];
    return text ? [{ key, heading, text: revealInvisible(text) }] : [];
  });

  let refusal: ReactNode = null;
  if (open && view.refusal?.kind === "secret") {
    refusal = (
      <div
        id={refusalId}
        role="alert"
        data-testid="profile-card-secret"
        className={cn(
          "flex min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-4",
          BLOCKING,
        )}
      >
        <KeyRound aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          This looks like a secret in “<UntrustedText text={headingOf(view.refusal.section)} />
          ”. Remove it with Edit, then save.
        </span>
      </div>
    );
  } else if (open && view.refusal?.kind === "size") {
    refusal = (
      <div
        id={refusalId}
        role="alert"
        data-testid="profile-card-size"
        className={cn(
          "flex min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-4",
          BLOCKING,
        )}
      >
        <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          This profile is {formatProfileSize(view.refusal.bytes)}, over the {PROFILE_LIMIT_KB} KB limit.
          Shorten it with Edit, then save.
        </span>
      </div>
    );
  }

  if (open && hidden && !refusal) {
    refusal = (
      <div
        id={invisibleId}
        role="alert"
        data-testid="profile-card-invisible"
        className={cn(
          "flex min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-4",
          BLOCKING,
        )}
      >
        <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          This profile has hidden characters, shown as ⟨U+…⟩. Remove them with Edit, then save.
        </span>
      </div>
    );
  }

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
  } else if (shown === "saved") {
    const by = isOwner ? "you" : (view.decided?.by ?? ownerName);
    footer = (
      <div className={CARD_ACTIONS}>
        <div
          ref={decidedRef}
          tabIndex={-1}
          data-testid="profile-card-decided"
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
        {isOwner && openHref ? (
          <Link
            href={openHref}
            data-testid="profile-card-open"
            className={cn(buttonVariants({ variant: "outline", size: "sm" }), ACT, "@[26rem]:ml-auto")}
          >
            <FolderOpen aria-hidden />
            Open in Docs
          </Link>
        ) : null}
      </div>
    );
  } else if (shown === "not-saved" || shown === "expired") {
    footer = (
      <div className={CARD_ACTIONS}>
        <div
          ref={decidedRef}
          tabIndex={-1}
          className="flex min-w-0 items-start gap-1.5 text-[13px] text-muted-foreground leading-5 outline-none"
        >
          {shown === "expired" ? <Hourglass aria-hidden className="mt-0.5 size-3.5 shrink-0" /> : null}
          {shown === "expired"
            ? "Not saved in time. Type /profile to go through it again."
            : "Not saved. Type /profile to go through it again."}
        </div>
      </div>
    );
  } else if (isOwner) {
    // DOM order Save, Edit, Not now (the phone's stack); from @[26rem] Edit sits at the start, Not now + Save at the end.
    footer = (
      <div data-testid="profile-card-actions" className={CARD_ACTIONS}>
        {gated ? (
          <div
            id={readAllId}
            data-testid="profile-card-read-gate"
            className={cn(
              "grid min-w-0 basis-full gap-1.5 rounded-lg border px-3 py-2 text-xs leading-4",
              WARNING,
            )}
          >
            <span className="flex min-w-0 items-start gap-2">
              <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{Agent} wrote this after reading outside content.</span>
            </span>
            <label className="flex min-w-0 cursor-pointer items-center gap-2 text-[13px] text-foreground max-lg:min-h-11">
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-primary"
                checked={!!props.readAll}
                disabled={disabled}
                onChange={(e) => props.onReadAll?.(e.target.checked)}
              />
              <span className="min-w-0 break-words">I've read every line of this profile</span>
            </label>
          </div>
        ) : null}
        {shown === "stale" ? null : (
          <Button
            size="sm"
            className={cn(ACT, "@[26rem]:order-3")}
            disabled={disabled || !!view.refusal || mustRead || hidden}
            aria-describedby={
              view.refusal ? refusalId : hidden ? invisibleId : mustRead ? readAllId : undefined
            }
            onClick={props.onSave}
            data-testid="profile-card-save"
          >
            {busy === "save" ? <Spinner /> : <Check aria-hidden />}
            {busy === "save" ? "Saving…" : "Save"}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          className={cn(ACT, "@[26rem]:order-1")}
          disabled={disabled || mustRead}
          aria-describedby={mustRead ? readAllId : undefined}
          onClick={props.onEdit}
          data-testid="profile-card-edit"
        >
          <Pencil aria-hidden />
          Edit
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className={cn(ACT, "@[26rem]:order-2 @[26rem]:ml-auto")}
          disabled={disabled}
          onClick={props.onNotNow}
          data-testid="profile-card-not-now"
        >
          {busy === "not_now" ? <Spinner /> : null}
          {view.origin === "memory_review" ? "Dismiss" : "Not now"}
        </Button>
      </div>
    );
  }

  return (
    <div data-testid="profile-card" data-state={shown} className="grid min-w-0">
      <div className="grid min-w-0 gap-3 px-3.5 pb-3.5">
        {view.tainted ? (
          <p
            role="note"
            data-testid="profile-card-outside"
            className={cn(
              "flex min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-4",
              WARNING,
            )}
          >
            <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 break-words">
              {Agent} wrote this after reading outside content. Check every line before you save.
            </span>
          </p>
        ) : null}

        {open && isOwner && proposedName ? (
          <div data-testid="profile-card-rename" className="grid min-w-0 gap-1 rounded-lg border px-3 py-2">
            <dl className="grid min-w-0 gap-0.5">
              <dt className="text-[11.5px] text-muted-foreground">Name for me</dt>
              <dd className="min-w-0 font-semibold text-[13.5px] leading-5">
                <UntrustedText text={proposedName} />
              </dd>
            </dl>
            <label className="flex min-w-0 cursor-pointer items-center gap-2 text-[13px] max-lg:min-h-11">
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-primary"
                checked={renameChecked}
                disabled={disabled}
                onChange={(e) => props.onRename(e.target.checked)}
              />
              <span className="min-w-0 break-words">
                Rename me to «<UntrustedText text={proposedName} />» when you save
              </span>
            </label>
          </div>
        ) : null}

        {view.origin === "memory_review" ? (
          <p className="text-muted-foreground text-xs">From your own sent messages</p>
        ) : null}
        <dl data-testid="profile-card-sections" className="grid min-w-0 gap-2.5">
          {sections.map((s) => (
            <div key={s.key} className="grid min-w-0 gap-0.5">
              <dt className="text-[11.5px] text-muted-foreground">{s.heading}</dt>
              <dd className="min-w-0 text-[13.5px] leading-5">
                <UntrustedText text={s.text} clampLines={view.tainted ? undefined : 4} />
              </dd>
            </div>
          ))}
        </dl>

        {refusal}

        {open && shown === "stale" ? (
          <p
            data-testid="profile-card-stale"
            className={cn(
              "flex min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-4",
              WARNING,
            )}
          >
            <TriangleAlert aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 break-words">
              Your profile changed since {agentName} wrote this. Edit to choose what to keep.
            </span>
          </p>
        ) : null}

        {open && !already ? (
          <p className="text-[12px] text-muted-foreground">
            {isOwner
              ? `Saved only for you. ${Agent} reads it in your chats with it. ${profileExpiresIn(view.expiresAt, now)}.`
              : `Only ${ownerName} can save this profile.`}
          </p>
        ) : null}
      </div>
      {footer}
    </div>
  );
}

/** The current time, re-read every minute while `live` (the footer's countdown and the expiry). */
function useClock(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const t = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, [live]);
  return live ? now : Date.now();
}

/** `error.details[key]` when the API sent an object with it. */
function detailOf(details: unknown, key: string): unknown {
  return details && typeof details === "object" ? (details as Record<string, unknown>)[key] : undefined;
}

/** A save refused for its content (07.26-23): the refusal to show until the card's own copy says it. */
function refusalOf(err: unknown): AgentCardProfileView["refusal"] | null {
  if (!isApiError(err) || err.status !== 422) return null;
  const parsed =
    err.code === "secret_detected"
      ? AgentCardProfileRefusal.safeParse({
          kind: "secret",
          section: detailOf(err.details, "section"),
          lines: detailOf(err.details, "lines"),
        })
      : err.code === "profile_too_large"
        ? AgentCardProfileRefusal.safeParse({ kind: "size", bytes: detailOf(err.details, "bytes") })
        : null;
  return parsed?.success ? parsed.data : null;
}

/**
 * The profile card, wired: who the viewer is, the owner's name, Save (then the rename), Not now, Edit, the 3 s "Already
 * decided" and focus. `agent` is the card's author ({ id, name }); null only while it is unknown (no buttons need it
 * but the rename and Open in Docs).
 */
export function ProfileCard({
  messageId,
  card,
  view,
  agent,
  local: frameLocal,
  onLocal,
}: {
  messageId: string;
  card: AgentCard;
  view: AgentCardProfileView;
  agent: { id: string; name: string } | null;
  /** With `onLocal`, the frame holds what this viewer's Save learned (its pill reads it too); else the card does. */
  local?: ProfileLocal;
  onLocal?: (local: ProfileLocal) => void;
}) {
  const qc = useQueryClient();
  const link = card.approval ?? null;
  const meId = useMe({ enabled: false }).data?.user.id ?? null;
  const ownerId = link?.requestedForUserId ?? null;
  const isOwner = meId !== null && meId === ownerId;
  const members = useMembers().data?.members;
  const ownerName = members?.find((m) => m.userId === ownerId)?.displayName ?? "the person it's for";
  const agentName = agent?.name ?? "your agent";

  const save = useProfileSave(messageId);
  const updateAgent = useUpdateAgent();
  const [busy, setBusy] = useState<ProfileBusy>(null);
  const [already, setAlready] = useState(false);
  const [renameChecked, setRenameChecked] = useState(true);
  const [editOpen, setEditOpen] = useState(false);
  // What this viewer's own act just learned, until the card's copy from the server catches up.
  const [ownLocal, setOwnLocal] = useState<ProfileLocal>(null);
  const local = onLocal ? (frameLocal ?? null) : ownLocal;
  const setLocal = onLocal ?? setOwnLocal;
  const [savedScope, setSavedScope] = useState<string | null>(null);
  const listedScope = usePersonalScopeId(isOwner ? agent?.id : null);

  const shownView = withProfileLocal(view, local);
  const now = useClock(
    shownView.state === "pending" || shownView.state === "blocked" || shownView.state === "stale",
  );
  const shown = profileShownState(shownView, now);

  // WR-02: a tainted proposal's Save and Edit wait for the owner's explicit "read every line".
  const [readAll, setReadAll] = useState(false);

  const scopeId = savedScope ?? listedScope;
  const openHref = agent && scopeId ? filesPath(agent.id, "memory", `${scopeId}/PROFILE.md`) : null;

  // Focus moves to the decided block once the server took a decision made in this card (UI-SPEC § 2.2).
  const decidedRef = useRef<HTMLDivElement>(null);
  const focusAfter = useRef(false);
  const decided = shown === "saved" || shown === "not-saved" || already;
  useEffect(() => {
    if (focusAfter.current && decided) {
      focusAfter.current = false;
      decidedRef.current?.focus();
    }
  }, [decided]);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const showAlready = () => {
    setAlready(true);
    focusAfter.current = true;
    void refreshCard(qc, messageId);
    timer.current = setTimeout(() => {
      timer.current = null;
      setAlready(false);
      void refreshCard(qc, messageId);
    }, PROFILE_ALREADY_MS);
  };

  /** The rename after a saved profile: only a different, non-empty name; the toast names it only when it took. */
  const renameThenToast = async (result: ProfileSaveResponse, name: string | null) => {
    setSavedScope(result.scopeId);
    focusAfter.current = true;
    const next = name?.trim() ?? "";
    // WR-02: a name with hidden characters (from outside content) is never applied.
    if (agent && next && next !== agent.name && hasInvisible(next)) {
      toast.success("Profile saved. The name had hidden characters, so I kept mine.");
      return;
    }
    if (agent && next && next !== agent.name) {
      try {
        await updateAgent.mutateAsync({ id: agent.id, body: { name: next } });
        toast.success(`Profile saved. I'm now called ${next}.`);
        return;
      } catch {
        // The profile is saved; the name stays as it was.
      }
    }
    // On the onboarding stage the completion moment says it ("Profile saved. Opening the chat."): no second toast.
    if (!onOnboardingStage()) toast.success("Profile saved.");
  };

  const onSave = async () => {
    if (!link || busy) return;
    setBusy("save");
    try {
      const result = await save.mutateAsync({
        approvalId: link.id,
        body: { baseVersion: shownView.baseVersion },
      });
      await renameThenToast(result, renameChecked ? view.agentName : null);
    } catch (err) {
      if (isApiError(err, 409) && err.code === "already_decided") {
        showAlready();
      } else if (
        view.origin === "memory_review" &&
        (isApiError(err, 404) || (isApiError(err, 409) && err.code === "memory_version_conflict"))
      ) {
        toast.error("This suggestion is unavailable. Check for a new review.");
        void refreshCard(qc, messageId);
      } else if (isApiError(err, 409) && err.code === "memory_version_conflict") {
        setLocal({ stale: true });
        void refreshCard(qc, messageId);
      } else {
        const refusal = refusalOf(err);
        if (refusal) {
          setLocal({ refusal });
          void refreshCard(qc, messageId);
        } else {
          toast.error(isApiError(err) && err.isNetwork ? OFFLINE_TEXT : SAVE_FAILED);
        }
      }
    } finally {
      setBusy(null);
    }
  };

  const onNotNow = async () => {
    if (!link || busy) return;
    setBusy("not_now");
    try {
      await decideCard(qc, messageId, { outcome: "denied", actionHash: link.actionHash });
      focusAfter.current = true;
      void refreshCard(qc, messageId);
    } catch (err) {
      if (
        isApiError(err, 409) &&
        (err.code === "approval_already_decided" || err.code === "already_decided")
      ) {
        showAlready();
      } else {
        toast.error(isApiError(err) && err.isNetwork ? OFFLINE_TEXT : NOT_NOW_FAILED);
      }
    } finally {
      setBusy(null);
    }
  };

  const onEditSaved = ({ result, name }: ProfileEditSaved) => {
    setEditOpen(false);
    void refreshCard(qc, messageId);
    void renameThenToast(result, name);
  };

  return (
    <>
      <ProfileCardView
        view={shownView}
        agentName={agentName}
        ownerName={ownerName}
        isOwner={isOwner && !!link}
        busy={busy}
        already={already}
        renameChecked={renameChecked}
        openHref={openHref}
        now={now}
        decidedRef={decidedRef}
        readAll={readAll}
        onReadAll={setReadAll}
        onSave={() => void onSave()}
        onEdit={() => setEditOpen(true)}
        onNotNow={() => void onNotNow()}
        onRename={setRenameChecked}
      />
      {isOwner && link && agent ? (
        <ProfileEditDialog
          open={editOpen}
          onOpenChange={setEditOpen}
          approvalId={link.id}
          agent={agent}
          // The name field starts on the proposed name only while the card's rename box is checked.
          view={renameChecked ? shownView : { ...shownView, agentName: null }}
          startInConflict={shown === "stale"}
          onSaved={onEditSaved}
        />
      ) : null}
    </>
  );
}
