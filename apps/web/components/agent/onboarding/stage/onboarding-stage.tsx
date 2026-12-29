"use client";

import type { ConnectLanguage, Message, OnboardingStatus, PersonalAgent, PersonTour } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw, WifiOff } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Composer, type ComposerApi } from "@/components/chat/composer";
import { useDirectChatLive } from "@/components/chat/use-direct-chat-live";
import { useDirectChatSend } from "@/components/chat/use-direct-chat-send";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useMediaQuery } from "@/hooks/use-media-query";
import { markAgentChatRead } from "@/lib/agent-queries";
import { useBotQueue } from "@/lib/bot-queue-queries";
import { useOnboarding } from "@/lib/onboarding-queries";
import { useMe } from "@/lib/queries";
import { leaveTourHandover, shouldOfferTour } from "@/lib/tour-handover";
import type { Dictation } from "@/lib/use-dictation";
import { cn } from "@/lib/utils";
import { agentChatPath } from "../../model";
import { FogBackground } from "../fog-background";
import { FogOrb } from "../onboarding-hero";
import { StageCompletion } from "./stage-completion";
import { StageConversationSheet } from "./stage-conversation-sheet";
import { STAGE_COPY, type StageCopyKey, stageLanguage } from "./stage-copy";
import {
  COMPLETION,
  type StageState,
  stageGuard,
  stageState,
  stageTransition,
  stageView,
} from "./stage-model";
import { StageProgress } from "./stage-progress";
import { plainText, type StageEcho, StageStep } from "./stage-step";
import { StageTopBar } from "./stage-top-bar";
import { StageVoiceLead, useStageTyping } from "./stage-voice";

/**
 * Phase 35 (D-01, D-02, D-03, D-05; UI-SPEC § 1): the onboarding stage at `/agent/<botId>/welcome`. The interview is
 * the agent's own conversation: the stage reads `GET /agents/:id/onboarding` for its status and conversation, receives
 * the conversation's frames through `useDirectChatLive` and sends through `useDirectChatSend` with the chat's own
 * `Composer`, so whatever is answered here is in the chat after Exit, and nothing here is a second interview path. The
 * agent's latest message is the lead, large on the hero fog; the lead is model output, rendered only by the shared
 * `Markdown` (no raw HTML, `safeUrl` links). Every word sits on the top bar, the panel or the composer (33's O1).
 *
 * Routing (§ 1.7) is `stageGuard` once the row is read and `stageTransition` on every later change: a row that is done,
 * skipped or absent replaces to the agent's chat, a 404 (`null`, the onboarding route's answer to anyone but the owner)
 * to `/agent`, and a skip while open (always a system end: the stage has no skip of its own, D-16) to the chat with the
 * "ended" toast. Exit is `router.push("/chat")`, Team chat, with the row still `running` (D-17). Plan 07 (D-03, D-04,
 * D-05) composes the step (`StageStep`: earlier lines, lead, echo, typing and activity lines, cards through
 * `AgentCardView`, routines), the top bar with the
 * unlabelled progress line and the "View conversation" drawer. Plan 10 (D-06, D-11; § 2.3) plays the completion
 * moment on `complete` instead of replacing at once: the step and composer leave in the same frame (`data-phase=
 * "settle"`, the clouds pause in place because the live tree, fog included, stays mounted), `data-leaving` at 300 ms,
 * and at 900 ms the one-shot tour hand-over (only when `me.tour` is null) and the replace to the chat. The trigger is
 * the refetched row's status, never a frame or a click, so a Save in another tab plays the same moment.
 */
type Copy = Record<StageCopyKey, string>;

/** Fills `{agent}`, `{n}` and `{text}` in one pass; a value is plain text and is never re-read as a placeholder. */
export function fill(template: string, vars: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{([a-z]+)\}/g, (whole, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : whole,
  );
}

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

const browserOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;

/** The browser's own connection, live (§ 1.7: realtime reconnecting alone shows nothing). */
function useBrowserOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, browserOnline, browserOnline);
}

/** True once `active` has held for `ms` without a break (the waiting state's slow sentence). */
function useAfter(active: boolean, ms: number): boolean {
  const [after, setAfter] = useState(false);
  useEffect(() => {
    setAfter(false);
    if (!active) return;
    const timer = window.setTimeout(() => setAfter(true), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);
  return after;
}

/** The completion the stage observed, as the live part renders it (§ 2.3). */
export interface StageCompletionView {
  /** `me.tour` was null: the body says the tour comes next, and the hand-over is left before the replace. */
  tourNext: boolean;
  /** Focus was in the profile card (its Save) when the change arrived. */
  focusHeading: boolean;
  /** From `COMPLETION.leaveAtMs`: the stage fades (never under reduced motion). */
  leaving: boolean;
}

/**
 * Whether a row change observed on the stage is the completion, and whether it hands the tour over (D-11): only
 * `running → done`; a system end (`skipped`) or a first read of a finished row is never one (T-35-10-02).
 */
export function completionFor({
  before,
  after,
  tour,
}: {
  before: OnboardingStatus | null | undefined;
  after: OnboardingStatus | null | undefined;
  /** `me.tour`: null = no stored tour; undefined = unknown (an older server), which offers none. */
  tour: PersonTour | null | undefined;
}): { offerTour: boolean } | null {
  if (stageTransition({ before, after }) !== "complete") return null;
  return { offerTour: shouldOfferTour({ before, after, tour }) };
}

/**
 * The completion's timeline (§ 2.3): `onLeave` at 300 ms (skipped under reduced motion), then at 900 ms the tour
 * hand-over for (viewer, conversation) when offered and `onReplace`. Returns the cancel for an unmount.
 */
export function startCompletion({
  viewer,
  conversationId,
  offerTour,
  reduced,
  onLeave,
  onReplace,
}: {
  viewer: string;
  conversationId: string;
  offerTour: boolean;
  reduced: boolean;
  onLeave: () => void;
  onReplace: () => void;
}): () => void {
  const timers: ReturnType<typeof setTimeout>[] = [];
  if (!reduced) timers.push(setTimeout(onLeave, COMPLETION.leaveAtMs));
  timers.push(
    setTimeout(() => {
      if (offerTour && viewer) leaveTourHandover({ viewer, conversationId });
      onReplace();
    }, COMPLETION.replaceAtMs),
  );
  return () => {
    for (const t of timers) clearTimeout(t);
  };
}

const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/** A card on the stage (the profile card's Save lives in one). */
const CARD = '[data-testid="stage-card"]';

const SLOW_AFTER_MS = 60_000;
/** Below 1024 every control is a 44 px target (UI-SPEC § Breakpoints). */
const TOUCH = "max-lg:h-11";
const STEP_IN = "motion-safe:animate-[ocw-stage-in_500ms_ease-out_both]";

/** The stage's fog box; below 640 the violet cloud comes down to the panel and the blue one up behind its lower half. */
const STAGE_FOG =
  "absolute inset-0 -z-10 max-sm:[&_[data-cloud=violet]]:top-[17%]! max-sm:[&_[data-cloud=blue]]:bottom-[8%]!";

/** The step copy `StageStep` reads. */
const stepCopy = (copy: Copy) => ({
  earlier: copy.earlier,
  echo: copy.echo,
  echoFailed: copy.echoFailed,
  echoRetry: copy.echoRetry,
  typing: copy.typing,
});

/** Exit's target (D-17): Team chat, which every member can open; the interview stays `running`. */
export const STAGE_EXIT_HREF = "/chat";

export function OnboardingStage({ agent, isDesktop }: { agent: PersonalAgent; isDesktop: boolean }) {
  const lang = stageLanguage();
  const copy = STAGE_COPY[lang];
  const router = useRouter();
  const row = useOnboarding(agent.id);
  const online = useBrowserOnline();
  const me = useMe({ enabled: false }).data;
  // The highest progress value shown in this visit: the line never moves back, even across a remount (§ 1.3).
  const highest = useRef(0);

  // `undefined` = not read yet; `null` (the whole state) = the route's 404; a state with `status: null` = no row.
  const notFound = row.data === null;
  const status: OnboardingStatus | null | undefined =
    row.data === undefined ? undefined : (row.data?.status ?? null);
  const conversationId = row.data?.conversationId ?? null;
  const chatId = conversationId ?? agent.dmId;
  const chatHref = chatId ? agentChatPath(agent.id, chatId) : "/agent";

  // § 2.3: the last focus inside the stage was on a card control (a Save the browser blurred when it disabled it).
  const cardFocus = useRef(false);
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      cardFocus.current = e.target instanceof Element && e.target.closest(CARD) !== null;
    };
    document.addEventListener("focusin", onFocus);
    return () => document.removeEventListener("focusin", onFocus);
  }, []);

  // The completion is decided in the render that first sees `done` (React's "previous render" pattern), so the live
  // tree is never swapped for the loading frame: the step leaves and the clouds pause in the same frame, with no jump.
  const [completion, setCompletion] = useState<Omit<StageCompletionView, "leaving">>();
  const [leaving, setLeaving] = useState(false);
  const [prevStatus, setPrevStatus] = useState(status);
  if (status !== prevStatus) {
    setPrevStatus(status);
    const plan = completion ? null : completionFor({ before: prevStatus, after: status, tour: me?.tour });
    if (plan) {
      const active = typeof document === "undefined" ? null : document.activeElement;
      const inCard = active && active !== document.body ? active.closest(CARD) !== null : cardFocus.current;
      setCompletion({ tourNext: plan.offerTour, focusHeading: inCard });
    }
  }

  const seen = useRef<OnboardingStatus | null | undefined>(undefined);
  const completing = useRef(false);
  const cancelCompletion = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelCompletion.current?.(), []);
  useEffect(() => {
    // Once the completion plays, its own timeline replaces; nothing else may route (the guard would replace at once).
    if (completing.current) return;
    if (status === undefined && !notFound) return;
    const before = seen.current;
    seen.current = status;
    const change = stageTransition({ before, after: status });
    if (change === "complete" && conversationId) {
      completing.current = true;
      const offerTour =
        completion?.tourNext ?? completionFor({ before, after: status, tour: me?.tour })?.offerTour ?? false;
      cancelCompletion.current = startCompletion({
        viewer: me?.user.id ?? "",
        conversationId,
        offerTour,
        reduced: prefersReducedMotion(),
        onLeave: () => setLeaving(true),
        onReplace: () => router.replace(chatHref),
      });
      return;
    }
    if (change === "ended") {
      toast(copy.endedToast);
      router.replace(chatHref);
      return;
    }
    const guard = stageGuard({
      status,
      notFound,
      botId: agent.id,
      conversationId,
      dmId: agent.dmId,
    });
    if (guard.kind === "replace") router.replace(guard.href);
  }, [
    status,
    notFound,
    conversationId,
    agent.id,
    agent.dmId,
    chatHref,
    copy.endedToast,
    router,
    completion,
    me?.tour,
    me?.user.id,
  ]);

  // The drawer and the live part's report live here, beside the one top bar they feed (35-18: the frame never changes
  // tree between loading, live and error, so focus on Exit survives the interview's arrival).
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerButton = useRef<HTMLButtonElement>(null);
  const [chrome, setChrome] = useState<StageChrome | null>(null);
  const [chromeFor, setChromeFor] = useState(conversationId);
  if (chromeFor !== conversationId) {
    // Another conversation (a restart): its live part reports afresh, and the drawer closes.
    setChromeFor(conversationId);
    setChrome(null);
    setDrawerOpen(false);
  }

  const live = status === "running" || completion !== undefined;
  const unavailable = agent.status === "error" || agent.status === "disabled";
  let body: ReactNode;
  let state: StageState;
  if (unavailable) {
    state = "error";
    body = (
      <StageBody copy={copy} offline={!online} state={state}>
        <div data-testid="stage-unavailable" className="flex flex-col items-start gap-6">
          <p className="text-base leading-relaxed text-pretty">
            {fill(copy.unavailable, { agent: agent.name })}
          </p>
          <Link href={chatHref} className={cn(buttonVariants(), TOUCH)}>
            {copy.openChat}
          </Link>
        </div>
      </StageBody>
    );
  } else if (row.isError) {
    state = "error";
    body = (
      <StageBody copy={copy} offline={!online} state={state}>
        <StageLoadError copy={copy} chatHref={chatHref} retry={() => void row.refetch()} />
      </StageBody>
    );
  } else if (!live || !conversationId) {
    // Loading, or about to be replaced by the guard: the skeleton, never a flash of the step.
    state = "loading";
    body = (
      <StageBody copy={copy} offline={!online} state={state} busy composer={<IdleComposer copy={copy} />} />
    );
  } else {
    state = chrome?.state ?? "loading";
    body = (
      <StageLive
        key={conversationId}
        agent={agent}
        conversationId={conversationId}
        chatHref={chatHref}
        lang={lang}
        online={online}
        isDesktop={isDesktop}
        drawer={{ open: drawerOpen, setOpen: setDrawerOpen, buttonRef: drawerButton }}
        onChrome={setChrome}
        completion={
          completion
            ? { tourNext: completion.tourNext, focusHeading: completion.focusHeading, leaving }
            : null
        }
      />
    );
  }
  const liveChrome = !unavailable && !row.isError && live && conversationId ? chrome : null;

  return (
    <StageFrame
      state={state}
      phase={completion ? "settle" : "drift"}
      leaving={completion !== undefined && leaving}
      agentName={agent.name}
      copy={copy}
      onExit={() => router.push(STAGE_EXIT_HREF)}
      highest={highest}
      done={status === "done"}
      progress={liveChrome?.progress ?? 0}
      onOpenConversation={liveChrome?.canOpenConversation && !completion ? () => setDrawerOpen(true) : null}
      conversationOpen={drawerOpen && !completion}
      conversationRef={drawerButton}
    >
      {body}
    </StageFrame>
  );
}

/** What the live part tells the stage's one top bar and root (35-18): its state, the progress, a readable drawer. */
export interface StageChrome {
  state: StageState;
  /** `stageView().progress`. */
  progress: number;
  /** The conversation is read: "View conversation" opens the drawer. */
  canOpenConversation: boolean;
}

/** The drawer, held by the stage beside its top bar's button (focus returns to `buttonRef` on close). */
export interface StageDrawer {
  open: boolean;
  setOpen: (open: boolean) => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}

/**
 * The stage once the conversation is known: the panel with the step (or the completion block while it plays), the
 * composer, the drawer and the live region, inside the stage's one `StageFrame`. It reports its state, the progress and
 * whether the drawer can open through `onChrome`, before paint, so the top bar is the same node from loading to live
 * (exported for tests).
 */
export function StageLive({
  agent,
  conversationId,
  chatHref,
  lang,
  online,
  isDesktop,
  drawer,
  onChrome,
  completion = null,
}: {
  agent: PersonalAgent;
  conversationId: string;
  chatHref: string;
  lang: ConnectLanguage;
  online: boolean;
  isDesktop: boolean;
  drawer: StageDrawer;
  onChrome: (chrome: StageChrome) => void;
  completion?: StageCompletionView | null;
}) {
  const copy = STAGE_COPY[lang];
  const qc = useQueryClient();
  const meQ = useMe({ enabled: false });
  const meId = meQ.data?.user.id ?? "";
  // The Agent section's read cursor (Pitfall 5): messages read on the stage are read in the chat list too.
  const markRead = useCallback(
    (seq: number) => markAgentChatRead(qc, conversationId, seq),
    [qc, conversationId],
  );
  const { messages, typers, live, markReadNow } = useDirectChatLive({
    conversationId,
    agentId: agent.id,
    meId,
    markRead,
  });
  const typing = typers.some((t) => t.kind === "agent" && t.id === agent.id);
  const queue = useBotQueue(conversationId, meId, !!meId, typing);
  const composerApi = useRef<ComposerApi | null>(null);
  // The chat's own send path with no extras: no quote, no context tray, no attached file (35-02's hand-off).
  const { pending, send, retry } = useDirectChatSend({ conversationId, composerApi, markReadNow, queue });
  const wide = useMediaQuery("(min-width: 1024px)");
  const sheetSide = useMediaQuery("(min-width: 640px)", true);
  const drawerOpen = drawer.open;
  const setDrawerOpen = drawer.setOpen;
  const composerWrap = useRef<HTMLDivElement>(null);
  const leadEl = useRef<HTMLDivElement | null>(null);

  const list = messages.data?.messages;
  const view = useMemo(
    () => stageView<Message>(list ?? [], { meId, agentId: agent.id, status: "running" }),
    [list, meId, agent.id],
  );
  const lastSeq = list?.at(-1)?.seq ?? 0;
  useEffect(() => {
    if (lastSeq > 0 && document.visibilityState === "visible") markReadNow(lastSeq);
  }, [lastSeq, markReadNow]);

  // A first turn that posts only a card is a step, not the empty state; so is the owner's first message before a reply.
  const state = stageState({
    loading: messages.isPending,
    error: messages.isError,
    completing: completion !== null,
    // The owner's stored, unanswered message shows as the echo, never "is getting ready" (35-18).
    waiting: view.waiting && view.cards.length === 0 && pending.length === 0 && view.echo === null,
    typing,
  });
  // The echo: the latest message still sending (or failed) here, else the persisted one nothing has answered yet.
  const sending = pending.at(-1);
  const echo: StageEcho | null = sending
    ? { body: sending.body, failed: sending.failed, onRetry: () => retry(sending) }
    : view.echo
      ? { body: view.echo.body, failed: false }
      : null;
  const activity = live.find((row) => row.agentId === agent.id)?.phrase ?? null;

  // The top bar and the root are the stage's (35-18): report what they show, before paint.
  const canOpenConversation = messages.data !== undefined;
  useLayoutEffect(() => {
    onChrome({ state, progress: view.progress, canOpenConversation });
  }, [onChrome, state, view.progress, canOpenConversation]);

  // § Accessibility: each new lead is announced once, "{agent}: {plain text}", never again on a re-render.
  const leadId = view.lead?.id ?? null;
  const announced = useRef<{ id: string | null; text: string }>({ id: null, text: "" });
  if (view.lead && announced.current.id !== view.lead.id) {
    announced.current = { id: view.lead.id, text: `${agent.name}: ${plainText(view.lead.body)}` };
  }

  // § 1.5: from 1024 px a new lead gives the composer focus back, only when focus was in it or on the body (never
  // taken from a card control, the drawer or a link); below 1024 never. The mount is the composer's own autoFocus.
  const seenLead = useRef(leadId);
  useEffect(() => {
    if (seenLead.current === leadId) return;
    seenLead.current = leadId;
    if (!wide || !isDesktop || drawerOpen) return;
    const active = document.activeElement;
    if (active === document.body || (active && composerWrap.current?.contains(active)))
      composerApi.current?.focus();
  }, [leadId, wide, isDesktop, drawerOpen]);

  // § 1.5 at mount: from 1024 px the composer takes focus once it can be used, only when focus is free (on the body or
  // already in it), never from Exit or another top-bar control (the composer's own autoFocus took it from them).
  const composerReady = state !== "loading" && state !== "error" && completion === null && online;
  const mountFocus = useRef(false);
  useEffect(() => {
    if (mountFocus.current || !composerReady) return;
    mountFocus.current = true;
    if (!wide || !isDesktop || drawerOpen) return;
    const active = document.activeElement;
    if (active === null || active === document.body || composerWrap.current?.contains(active))
      composerApi.current?.focus();
  }, [composerReady, wide, isDesktop, drawerOpen]);

  // § 1.5: below 640 px focusing the composer brings the lead's last line just above it.
  useEffect(() => {
    const el = composerWrap.current;
    if (!el) return;
    const onFocus = () => {
      if (window.matchMedia("(min-width: 640px)").matches) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      leadEl.current?.scrollIntoView({ block: "end", behavior: reduced ? "auto" : "smooth" });
    };
    el.addEventListener("focusin", onFocus);
    return () => el.removeEventListener("focusin", onFocus);
  });
  const slow = useAfter(state === "waiting", SLOW_AFTER_MS);

  // D-19 (35-25): voice first while dictation is on, by the composer's own rule; the composer decides when it shows.
  // "I'd rather type" is remembered for this interview; the field it reveals takes focus once it is shown.
  const [typed, chooseTyping] = useStageTyping(agent.id, conversationId);
  const focusField = useRef(false);
  useEffect(() => {
    if (!typed || !focusField.current) return;
    focusField.current = false;
    composerApi.current?.focus();
  }, [typed]);
  const voiceLead = useMemo(
    () => ({
      active: !typed,
      placeholder: copy.voicePlaceholder,
      render: (dictation: Dictation) => (
        <StageVoiceLead
          dictation={dictation}
          copy={copy}
          onType={() => {
            focusField.current = true;
            chooseTyping();
          }}
        />
      ),
    }),
    [copy, typed, chooseTyping],
  );

  let content: ReactNode = null;
  if (completion) {
    content = (
      <StageCompletion
        heading={fill(copy.completionHeading, { agent: agent.name })}
        body={completion.tourNext ? copy.completionBodyTour : copy.completionBody}
        status={copy.completionStatus}
        focusHeading={completion.focusHeading}
      />
    );
  } else if (state === "error") {
    content = <StageLoadError copy={copy} chatHref={chatHref} retry={() => void messages.refetch()} />;
  } else if (state === "waiting") {
    content = <StageWaiting name={agent.name} lang={lang} slow={slow} />;
  } else if (state !== "loading") {
    content = (
      <StageStep
        view={view}
        agentId={agent.id}
        agentName={agent.name}
        copy={stepCopy(copy)}
        typing={typing}
        activity={activity}
        echo={echo}
        running
        onOpenConversation={() => setDrawerOpen(true)}
        leadRef={leadEl}
      />
    );
  }

  return (
    <>
      <StageBody
        copy={copy}
        offline={!online}
        state={state}
        busy={state === "loading"}
        composer={
          state === "error" || completion ? null : (
            <div ref={composerWrap}>
              <Composer
                privateAgent
                placeholder={copy.placeholder}
                voiceLead={voiceLead}
                candidates={[]}
                mentions={false}
                conversationId={conversationId}
                apiRef={composerApi}
                senderId={meId}
                disabled={state === "loading" || !online}
                mode={queue.mode}
                onSend={(body, _ids, files, marker) => send(body, files, marker)}
                footer={null}
              />
            </div>
          )
        }
      >
        {content}
      </StageBody>
      <p data-testid="stage-announce" aria-live="polite" className="sr-only">
        {announced.current.text}
      </p>
      <StageConversationSheet
        open={drawerOpen && !completion}
        onOpenChange={setDrawerOpen}
        agentName={agent.name}
        lang={lang}
        wide={sheetSide}
        messages={list ?? []}
        pending={pending}
        me={{ id: meId, name: meQ.data?.user.name ?? "" }}
        typers={typers}
        live={live}
        queue={queue}
        onRetry={retry}
        finalFocus={drawer.buttonRef}
      />
    </>
  );
}

export interface StageFrameProps {
  state: StageState;
  /** `settle` while the completion plays: the clouds pause and the glow brightens (the `ocw-stage` block). */
  phase?: "drift" | "settle";
  /** The completion's fade, from 300 ms. */
  leaving?: boolean;
  agentName: string;
  copy: Copy;
  onExit: () => void;
  /** The highest progress value shown in this visit (the stage's ref). */
  highest: { current: number };
  done: boolean;
  /** `stageView().progress`; 0 before the conversation is read. */
  progress?: number;
  onOpenConversation?: (() => void) | null;
  conversationOpen?: boolean;
  conversationRef?: Ref<HTMLButtonElement>;
  /** The state's own part: a `StageBody` (panel and answer box), with the drawer and the live region when live. */
  children?: ReactNode;
}

/**
 * The § 1.1 root: hero fog, glow layer, sr-only title and the one top bar, then the state's own part. The stage renders
 * exactly one, at one tree position, for loading, live and error (35-18), so nothing in the top bar is ever replaced.
 */
export function StageFrame({
  state,
  phase = "drift",
  leaving = false,
  agentName,
  copy,
  onExit,
  highest,
  done,
  progress = 0,
  onOpenConversation = null,
  conversationOpen = false,
  conversationRef,
  children,
}: StageFrameProps) {
  return (
    <section
      aria-labelledby="stage-title"
      data-testid="onboarding-stage"
      data-state={state}
      data-phase={phase}
      data-leaving={leaving ? "" : undefined}
      data-fog-stage=""
      className="ocw-stage relative isolate flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {/* Below 640 the column is a tall portrait box and 33's hero clouds sit at its top and bottom edges, leaving the
          panel on a near-black band in dark mode: the stage moves two clouds toward the middle (placement only; the
          tokens and the `.ocw-fog` block are 33's, unchanged). */}
      <FogBackground variant="hero" className={STAGE_FOG} />
      <div className="ocw-stage__glow" aria-hidden="true" />
      <h2 id="stage-title" className="sr-only">
        {copy.title}
      </h2>
      <StageTopBar
        agentName={agentName}
        exitText={copy.exit}
        exitLabel={copy.exitLabel}
        onExit={onExit}
        conversationText={copy.conversation}
        onOpenConversation={onOpenConversation}
        conversationOpen={conversationOpen}
        conversationRef={conversationRef}
        progress={
          <StageProgress
            value={progress}
            done={done}
            highest={highest}
            label={copy.progressLabel}
            valueText={done ? copy.progressDone : copy.progressRunning}
          />
        }
      />
      {children}
    </section>
  );
}

/** The panel under the top bar (with the offline line, the skeleton while busy) and the answer box under it. */
function StageBody({
  copy,
  offline,
  state,
  busy = false,
  composer,
  children,
}: {
  copy: Copy;
  offline: boolean;
  /** The state the panel shows, also on the root (the stage's own read of it, synchronous). */
  state: StageState;
  busy?: boolean;
  composer?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-4 sm:px-6 sm:pt-8 lg:px-8 lg:pt-12">
        <div className="mx-auto flex min-h-full w-full max-w-[42rem] flex-col justify-center pb-4">
          <div
            data-testid="stage-panel"
            data-state={state}
            aria-busy={busy ? "true" : undefined}
            className={cn(
              "rounded-3xl border border-white/60 bg-(--fog-panel) p-5 shadow-(--shadow-raised) sm:p-6 lg:p-8 dark:border-white/10",
              STEP_IN,
            )}
          >
            {offline ? (
              <p
                role="status"
                data-testid="stage-offline"
                className="mb-4 flex items-center gap-2 text-sm text-muted-foreground"
              >
                <WifiOff className="size-4 shrink-0" aria-hidden="true" />
                {copy.offline}
              </p>
            ) : null}
            {busy ? <StageLoading copy={copy} /> : children}
          </div>
        </div>
      </div>
      {composer ? (
        <div className="shrink-0 px-3 pb-[max(12px,env(safe-area-inset-bottom))] sm:px-6 sm:pb-6">
          <div className="mx-auto w-full max-w-[42rem]">{composer}</div>
        </div>
      ) : null}
    </>
  );
}

/** The answer box before the conversation is known: the same composer, disabled. */
function IdleComposer({ copy }: { copy: Copy }) {
  return (
    <Composer
      privateAgent
      placeholder={copy.placeholder}
      candidates={[]}
      mentions={false}
      disabled
      onSend={() => {}}
      footer={null}
    />
  );
}

function StageLoading({ copy }: { copy: Copy }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="sr-only">{copy.loading}</span>
      <Skeleton className="h-8 w-full rounded-lg bg-foreground/8" />
      <Skeleton className="h-8 w-[92%] rounded-lg bg-foreground/8" />
      <Skeleton className="h-8 w-[60%] rounded-lg bg-foreground/8" />
    </div>
  );
}

/** The stage's empty state (§ 1.7 `waiting`): the agent is provisioning or its first turn is not posted yet. */
export function StageWaiting({ name, lang, slow }: { name: string; lang: ConnectLanguage; slow: boolean }) {
  const copy = STAGE_COPY[lang];
  return (
    <div data-testid="stage-waiting" className="flex flex-col items-start gap-4">
      <FogOrb />
      <h3 className="font-semibold text-[26px] leading-[1.25] tracking-tight text-pretty wrap-anywhere sm:text-[32px]">
        {fill(copy.waitingHeading, { agent: name })}
      </h3>
      <p
        key={slow ? "slow" : "normal"}
        className="text-base text-muted-foreground leading-relaxed motion-safe:animate-[ocw-fog-in_500ms_ease-out_both]"
      >
        {slow ? copy.waitingSlow : copy.waitingBody}
      </p>
    </div>
  );
}

/** A failed read of the row or the messages (§ 1.7): the alert, Reload (focused) and Open the chat. */
function StageLoadError({ copy, chatHref, retry }: { copy: Copy; chatHref: string; retry: () => void }) {
  const reload = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    reload.current?.focus();
  }, []);
  return (
    <div role="alert" data-testid="stage-load-error" className="flex flex-col items-start gap-4">
      <p className="text-base leading-relaxed">{copy.loadError}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button ref={reload} variant="outline" data-testid="stage-reload" onClick={retry} className={TOUCH}>
          <RefreshCw className="size-4" aria-hidden="true" />
          {copy.loadRetry}
        </Button>
        <Link href={chatHref} className={cn(buttonVariants({ variant: "link" }), TOUCH)}>
          {copy.openChat}
        </Link>
      </div>
    </div>
  );
}
