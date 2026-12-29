"use client";

import type { ConnectLanguage, Message, OnboardingStatus, PersonalAgent } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw, WifiOff, X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { Composer, type ComposerApi } from "@/components/chat/composer";
import { useDirectChatLive } from "@/components/chat/use-direct-chat-live";
import { useDirectChatSend } from "@/components/chat/use-direct-chat-send";
import { Markdown } from "@/components/markdown/markdown";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useMediaQuery } from "@/hooks/use-media-query";
import { markAgentChatRead } from "@/lib/agent-queries";
import { useBotQueue } from "@/lib/bot-queue-queries";
import { useOnboarding, useOnboardingPending } from "@/lib/onboarding-queries";
import { useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { agentChatPath } from "../../model";
import { FogBackground } from "../fog-background";
import { FogOrb } from "../onboarding-hero";
import { STAGE_COPY, type StageCopyKey, stageLanguage } from "./stage-copy";
import { leadSize, type StageState, stageGuard, stageState, stageTransition, stageView } from "./stage-model";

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
 * to `/agent`, and a skip by another cause while open to the chat with the "ended" toast. Plan 07 replaces the inline top
 * bar and step with its components; plan 10 inserts the completion moment before the `complete` replace.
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

const SLOW_AFTER_MS = 60_000;
/** Below 1024 every control is a 44 px target (UI-SPEC § Breakpoints). */
const TOUCH = "max-lg:h-11";
const STEP_IN = "motion-safe:animate-[ocw-stage-in_500ms_ease-out_both]";

export function OnboardingStage({ agent, isDesktop }: { agent: PersonalAgent; isDesktop: boolean }) {
  const lang = stageLanguage();
  const copy = STAGE_COPY[lang];
  const router = useRouter();
  const row = useOnboarding(agent.id);
  const skipPending = useOnboardingPending(agent.id) === "skip";
  const online = useBrowserOnline();

  // `undefined` = not read yet; `null` (the whole state) = the route's 404; a state with `status: null` = no row.
  const notFound = row.data === null;
  const status: OnboardingStatus | null | undefined =
    row.data === undefined ? undefined : (row.data?.status ?? null);
  const conversationId = row.data?.conversationId ?? null;
  const exitHref = conversationId ? agentChatPath(agent.id, conversationId) : "/agent";
  const chatId = conversationId ?? agent.dmId;
  const chatHref = chatId ? agentChatPath(agent.id, chatId) : "/agent";

  const seen = useRef<OnboardingStatus | null | undefined>(undefined);
  const skipRef = useRef(skipPending);
  skipRef.current = skipPending;
  useEffect(() => {
    if (status === undefined && !notFound) return;
    const before = seen.current;
    seen.current = status;
    const change = stageTransition({ before, after: status, skipPending: skipRef.current });
    if (change === "ended") {
      toast(copy.endedToast);
      router.replace(chatHref);
      return;
    }
    if (change) {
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
  }, [status, notFound, conversationId, agent.id, agent.dmId, chatHref, copy.endedToast, router]);

  const frame = {
    agentName: agent.name,
    copy,
    offline: !online,
    onExit: () => router.push(exitHref),
  };

  if (agent.status === "error" || agent.status === "disabled") {
    return (
      <StageFrame {...frame} state="error">
        <div data-testid="stage-unavailable" className="flex flex-col items-start gap-6">
          <p className="text-base leading-relaxed text-pretty">
            {fill(copy.unavailable, { agent: agent.name })}
          </p>
          <Link href={chatHref} className={cn(buttonVariants(), TOUCH)}>
            {copy.openChat}
          </Link>
        </div>
      </StageFrame>
    );
  }
  if (row.isError) {
    return (
      <StageFrame {...frame} state="error">
        <StageLoadError copy={copy} chatHref={chatHref} retry={() => void row.refetch()} />
      </StageFrame>
    );
  }
  if (status !== "running" || !conversationId) {
    // Loading, or about to be replaced by the guard: the frame and its skeleton, never a flash of the step.
    return <StageFrame {...frame} state="loading" busy composer={<IdleComposer copy={copy} />} />;
  }
  return (
    <StageLive
      key={conversationId}
      agent={agent}
      conversationId={conversationId}
      chatHref={chatHref}
      frame={frame}
      lang={lang}
      online={online}
      isDesktop={isDesktop}
    />
  );
}

function StageLive({
  agent,
  conversationId,
  chatHref,
  frame,
  lang,
  online,
  isDesktop,
}: {
  agent: PersonalAgent;
  conversationId: string;
  chatHref: string;
  frame: Omit<StageFrameProps, "state" | "children">;
  lang: ConnectLanguage;
  online: boolean;
  isDesktop: boolean;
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
  const { messages, typers, markReadNow } = useDirectChatLive({
    conversationId,
    agentId: agent.id,
    meId,
    markRead,
  });
  const typing = typers.some((t) => t.kind === "agent" && t.id === agent.id);
  const queue = useBotQueue(conversationId, meId, !!meId, typing);
  const composerApi = useRef<ComposerApi | null>(null);
  // The chat's own send path with no extras: no quote, no context tray, no attached file (35-02's hand-off).
  const { send } = useDirectChatSend({ conversationId, composerApi, markReadNow, queue });
  const wide = useMediaQuery("(min-width: 1024px)");

  const list = messages.data?.messages;
  const view = useMemo(
    () => stageView<Message>(list ?? [], { meId, agentId: agent.id, status: "running" }),
    [list, meId, agent.id],
  );
  const lastSeq = list?.at(-1)?.seq ?? 0;
  useEffect(() => {
    if (lastSeq > 0 && document.visibilityState === "visible") markReadNow(lastSeq);
  }, [lastSeq, markReadNow]);

  const state = stageState({
    loading: messages.isPending,
    error: messages.isError,
    completing: false,
    waiting: view.waiting,
    typing,
  });
  const slow = useAfter(state === "waiting", SLOW_AFTER_MS);

  let content: ReactNode = null;
  if (state === "error") {
    content = <StageLoadError copy={copy} chatHref={chatHref} retry={() => void messages.refetch()} />;
  } else if (state === "waiting") {
    content = <StageWaiting name={agent.name} lang={lang} slow={slow} />;
  } else if (state !== "loading") {
    const lead = view.lead;
    content = (
      <div className="flex flex-col">
        {lead ? (
          <div
            key={lead.id}
            data-testid="stage-lead"
            data-size={leadSize(lead.body)}
            className={cn(
              "transition-colors duration-200",
              typing || view.echo ? "text-muted-foreground" : "text-foreground",
              STEP_IN,
            )}
          >
            <Markdown
              text={lead.body}
              className={cn(
                "text-inherit",
                leadSize(lead.body) === "display"
                  ? "text-[26px] leading-[1.25] font-normal tracking-tight text-pretty wrap-anywhere sm:text-[32px] [&_p]:text-inherit"
                  : "max-w-prose text-base leading-relaxed",
              )}
            />
          </div>
        ) : null}
        {view.echo ? (
          <p
            data-testid="stage-echo"
            className="mt-4 line-clamp-2 text-sm text-muted-foreground motion-safe:animate-[ocw-fog-in_200ms_ease-out_both]"
          >
            {fill(copy.echo, { text: view.echo.body })}
          </p>
        ) : null}
        {typing ? (
          <p
            role="status"
            data-testid="stage-typing"
            className="mt-2 flex items-center gap-2 text-sm text-muted-foreground motion-safe:animate-[ocw-fog-in_200ms_ease-out_both]"
          >
            <Spinner className="size-3.5" />
            {fill(copy.typing, { agent: agent.name })}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <StageFrame
      {...frame}
      state={state}
      busy={state === "loading"}
      composer={
        state === "error" ? null : (
          <Composer
            privateAgent
            placeholder={copy.placeholder}
            candidates={[]}
            mentions={false}
            conversationId={conversationId}
            apiRef={composerApi}
            senderId={meId}
            disabled={state === "loading" || !online}
            autoFocus={isDesktop && wide}
            mode={queue.mode}
            onSend={(body, _ids, files, marker) => send(body, files, marker)}
            footer={null}
          />
        )
      }
    >
      {content}
    </StageFrame>
  );
}

interface StageFrameProps {
  state: StageState;
  agentName: string;
  copy: Copy;
  offline: boolean;
  onExit: () => void;
  busy?: boolean;
  composer?: ReactNode;
  children?: ReactNode;
}

/** The § 1.1 root: hero fog, glow layer, sr-only title, the top bar, the panel and the answer box under it. */
function StageFrame({
  state,
  agentName,
  copy,
  offline,
  onExit,
  busy = false,
  composer,
  children,
}: StageFrameProps) {
  return (
    <section
      aria-labelledby="stage-title"
      data-testid="onboarding-stage"
      data-state={state}
      data-phase="drift"
      data-fog-stage=""
      className="ocw-stage relative isolate flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <FogBackground variant="hero" className="absolute inset-0 -z-10" />
      <div className="ocw-stage__glow" aria-hidden="true" />
      <h2 id="stage-title" className="sr-only">
        {copy.title}
      </h2>
      <header
        data-testid="stage-top-bar"
        className="sticky top-0 z-10 grid h-12 shrink-0 grid-cols-[1fr_auto_1fr] items-center border-white/60 border-b bg-(--fog-panel) px-2 sm:h-14 sm:px-4 dark:border-white/10"
      >
        <div className="flex justify-start">
          <Button
            variant="ghost"
            data-testid="stage-exit"
            aria-label={copy.exitLabel}
            onClick={onExit}
            className="h-11 gap-1.5 px-3 text-muted-foreground hover:text-foreground lg:h-9"
          >
            <X className="size-4" aria-hidden="true" />
            {copy.exit}
          </Button>
        </div>
        <p className="max-w-[40vw] truncate text-center font-semibold text-sm">{agentName}</p>
        <div aria-hidden="true" />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-4 sm:px-6 sm:pt-8 lg:px-8 lg:pt-12">
        <div className="mx-auto flex min-h-full w-full max-w-[42rem] flex-col justify-center pb-4">
          <div
            data-testid="stage-panel"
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
    </section>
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
