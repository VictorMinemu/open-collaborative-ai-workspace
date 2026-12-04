"use client";

import {
  accountSwitchedSentence,
  type WorkApproval,
  type WorkPrompt,
  type WorkSession,
} from "@ocw/contracts";
import { Check, CircleAlert, Copy, Hand, ShieldCheck, ShieldX, Sparkles } from "lucide-react";
import { Fragment, memo, type ReactNode, useCallback, useMemo, useState } from "react";
import { MessageAttachments } from "@/components/chat/attachments/attachment-grid";
import { Lightbox } from "@/components/chat/attachments/lightbox";
import { UserAvatar } from "@/components/ui/avatar";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { useCopy } from "@/hooks/use-copy";
import { useMembers } from "@/lib/queries";
import type { LiveSession } from "@/lib/use-live-session";
import { cn } from "@/lib/utils";
import { AgentAuthorLine, OutsideContentChip } from "./agent-author-line";
import { Markdown } from "./markdown";
import { RUNTIMES, RuntimeLogo } from "./meta";
import { ProposedByLine } from "./proposed-by-line";
import { QueuedBubbles } from "./queued-bubbles";
import { ThoughtLine } from "./thought-line";
import {
  buildTurnView,
  liveTurnId,
  looseSteering,
  type SteerMark as SteerMarkState,
  type TurnView,
} from "./timeline-model";
import { CompactToolRow, LiveWorkBlock, SteerAnnouncer, SteerMark, WorkGroupRows } from "./timeline-rows";
import { groupTurns, TurnSummary } from "./turn-summary";

/** One rendered stream entry. `at` is the event time (absent for live text and prompts not started yet). */
export type Item = { key: string; at?: string } & (
  | {
      kind: "prompt";
      prompt: WorkPrompt | undefined;
      promptId?: string;
      pending?: boolean;
      /** 07.13.1.1.4 (D-03): steered into the running turn of `intoPromptId`; shown inside it, never its own turn. */
      steered?: boolean;
      intoPromptId?: string;
      /** 07.13.1.1.6 (D-02): a steer the runtime ran as its own turn (the API-stamped `prompt.started.fromSteer`). */
      fromSteer?: boolean;
      /** 07.13.1.1.6 (D-02): a steer that ended without ever starting or joining a turn, and how. */
      steerEnded?: "failed" | "cancelled";
    }
  | { kind: "assistant"; text: string; streaming?: boolean }
  /** 07.13.1.1.6 (D-03): one thought of the running turn; empty text = a redacted thought ("Thinking"). */
  | { kind: "thinking"; promptId: string; text: string }
  | {
      kind: "tool";
      name: string;
      summary: string;
      done: { ok: boolean; summary: string; output?: string | undefined } | null;
    }
  | { kind: "approval"; approval: WorkApproval | undefined; tool: string; summary: string }
  | {
      kind: "turn";
      promptId: string;
      label: string;
      tone: "ok" | "warn" | "error";
      tokens: string | null;
    }
  | { kind: "system"; text: string; testId?: string }
  | { kind: "error"; message: string }
);

const ACCOUNT_SWITCH_LINE = "account-switch-line";

/** The timeline's short time, in the viewer's locale and time zone ("15:40"). */
const hhmm = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

const OWNER_CHANGED_LINE = "owner-changed-line";
const FORMER_MEMBER = "a former member";

/**
 * 07.13.1.1 (D-03): "<new owner> took over this session from <previous owner>", names from the member directory, "a
 * former member" for an id it does not know. Text only.
 */
export function ownerChangedSentence(
  e: { fromUserId: string; toUserId: string },
  nameOf?: (userId: string) => string | null,
): string {
  // A person's name is shown as they wrote it; only the fallback starts the sentence with a capital.
  const to = nameOf?.(e.toUserId) ?? "A former member";
  const from = nameOf?.(e.fromUserId) ?? FORMER_MEMBER;
  return `${to} took over this session from ${from}`;
}

/**
 * 07.13.1.1.6 (D-03): the thought an `assistant.thinking` event carries. Read structurally (any event with that type and
 * string fields) so the web compiles before and after the contract gains the event (plan 01 lands in the same wave);
 * a malformed one is ignored.
 */
function thinkingOf(e: { type: string }): { promptId: string; text: string } | null {
  if (e.type !== "assistant.thinking") return null;
  const { promptId, text } = e as { promptId?: unknown; text?: unknown };
  return typeof promptId === "string" && typeof text === "string" ? { promptId, text } : null;
}

export function buildItems(
  state: Pick<LiveSession, "events" | "prompts" | "approvals" | "streaming">,
  formatTime: (iso: string) => string = hhmm,
  /** The member directory's display name for a user id; null when it does not know them. */
  nameOf?: (userId: string) => string | null,
): Item[] {
  const prompts = new Map(state.prompts.map((p) => [p.id, p]));
  const approvals = new Map(state.approvals.map((a) => [a.id, a]));
  const items: Item[] = [];
  const tools = new Map<string, Extract<Item, { kind: "tool" }>>();
  const started = new Set<string>();
  const finals = new Set<string>();
  /** 07.13.1.1.4 (D-03): prompts that joined another turn; their own zero-usage completion draws no turn line. */
  const steered = new Set<string>();

  for (const { seq, at, event: e } of state.events) {
    const key = `e${seq}`;
    const thought = thinkingOf(e);
    if (thought) {
      items.push({ kind: "thinking", key, at, ...thought });
      continue;
    }
    switch (e.type) {
      case "session.started":
        items.push({
          kind: "system",
          key,
          at,
          text: `Session started${e.runtimeVersion ? ` · ${e.runtimeVersion}` : ""}${e.model ? ` · ${e.model}` : ""}`,
        });
        break;
      case "prompt.started":
        started.add(e.promptId);
        items.push({
          kind: "prompt",
          key,
          at,
          promptId: e.promptId,
          prompt: prompts.get(e.promptId),
          // 07.13.1.1.6 (D-02): read structurally, so this compiles before and after plan 01 adds the field. Only the
          // API writes it (a device-sent one is dropped there).
          ...((e as { fromSteer?: unknown }).fromSteer === true ? { fromSteer: true } : {}),
        });
        break;
      case "prompt.steered":
        steered.add(e.promptId);
        items.push({
          kind: "prompt",
          key,
          at,
          promptId: e.promptId,
          prompt: prompts.get(e.promptId),
          steered: true,
          intoPromptId: e.intoPromptId,
        });
        break;
      case "assistant.message":
        finals.add(e.messageId);
        if (e.text.trim()) items.push({ kind: "assistant", key, at, text: e.text });
        break;
      case "tool.started": {
        const t: Extract<Item, { kind: "tool" }> = {
          kind: "tool",
          key,
          at,
          name: e.name,
          summary: e.summary,
          done: null,
        };
        tools.set(e.toolUseId, t);
        items.push(t);
        break;
      }
      case "tool.completed": {
        const t = tools.get(e.toolUseId);
        const done = { ok: e.ok, summary: e.summary, output: e.output };
        if (t) t.done = done;
        else items.push({ kind: "tool", key, at, name: "Tool", summary: e.summary, done });
        break;
      }
      case "approval.requested":
        items.push({
          kind: "approval",
          key,
          at,
          approval: approvals.get(e.approvalId),
          tool: e.tool,
          summary: e.summary,
        });
        break;
      case "prompt.completed": {
        if (steered.has(e.promptId)) break;
        const tokens = e.usage.inputTokens + e.usage.outputTokens;
        // 07.13.1.1.4 review WR-02, 07.13.1.1.6 (D-02; review WR-02): a steer that never ran (never joined nor
        // started) is still shown: its bubble with why, then its turn line. Only the API's stamp (`steerEnded`) says
        // so; zero usage alone never does (a crashed or stopped turn whose start is outside the loaded window).
        if (!started.has(e.promptId) && e.steerEnded === true) {
          started.add(e.promptId);
          items.push({
            kind: "prompt",
            key: `${key}p`,
            at,
            promptId: e.promptId,
            prompt: prompts.get(e.promptId),
            steerEnded: e.interrupted ? "cancelled" : "failed",
          });
        }
        const label = e.interrupted
          ? "Interrupted"
          : e.isError
            ? "Turn failed"
            : `Turn finished${tokens > 0 ? ` · ${formatTokens(tokens)} tokens` : ""}`;
        items.push({
          kind: "turn",
          key,
          at,
          promptId: e.promptId,
          label,
          tone: e.interrupted ? "warn" : e.isError ? "error" : "ok",
          tokens: tokens > 0 ? formatTokens(tokens) : null,
        });
        break;
      }
      case "session.error":
        items.push({ kind: "error", key, at, message: e.message });
        break;
      case "runtime.update": {
        // 07.17.1 (PD-18): the hold is the OCW runtime's own restart; the new daemon sends no `done` line. Review IN-04:
        // a hold that ended without the restart says so (`failed`), and the turn runs on the runtime already installed.
        if (e.subject === "ocw-runtime") {
          items.push({
            kind: "system",
            key,
            at,
            text:
              e.phase === "failed"
                ? "The OCW runtime update did not run; your turn continues"
                : "Restarting the OCW runtime on this device… your turn starts when it is back",
            testId: "runtime-update-line",
          });
          break;
        }
        // 07.11 (D-03): a turn held while the device updates its CLI says why it waits, then how it ended.
        const label = RUNTIMES[e.runtime].label;
        const text =
          e.phase === "waiting"
            ? `Updating ${label}… your turn starts when it finishes`
            : e.phase === "done"
              ? `${label} updated${e.version ? ` to ${e.version}` : ""}`
              : `${label} update failed · your turn runs on the installed version`;
        items.push({ kind: "system", key, at, text, testId: "runtime-update-line" });
        break;
      }
      case "account.switched":
        // 07.18 (D-08, PD-14): the API writes this event when a session moves to another pool account, so every viewer
        // sees when and why, also after a reload. Labels only; plain text through React.
        items.push({
          kind: "system",
          key,
          at,
          text: accountSwitchedSentence(e, formatTime),
          testId: ACCOUNT_SWITCH_LINE,
        });
        break;
      case "session.owner_changed":
        // 07.13.1.1 (D-03, D-11): the API writes this event when a member takes a server session over (Assign to
        // me), so every viewer sees who took it from whom, also after a reload. Plain text through React.
        items.push({
          kind: "system",
          key,
          at,
          text: ownerChangedSentence(e, nameOf),
          testId: OWNER_CHANGED_LINE,
        });
        break;
      default:
        break;
    }
  }
  // Prompts handed to the device that have not started yet. A steer (07.13.1.1.4) is never one: the queue shows it
  // "Steering…" until it joins, then `prompt.steered` places it inside the running turn.
  for (const p of state.prompts) {
    if ((p.status === "dispatched" || p.status === "running") && !started.has(p.id) && !p.steeredInto) {
      items.push({ kind: "prompt", key: `p${p.id}`, prompt: p, pending: true });
    }
  }
  items.push(...streamingFrom(finals, state.streaming));
  return items;
}

type StreamingItem = Extract<Item, { kind: "assistant" }>;

function streamingFrom(finals: ReadonlySet<string>, streaming: LiveSession["streaming"]): StreamingItem[] {
  const out: StreamingItem[] = [];
  for (const [id, text] of Object.entries(streaming)) {
    if (!finals.has(id) && text) out.push({ kind: "assistant", key: `s${id}`, text, streaming: true });
  }
  return out;
}

/** The ids of the messages the stream already holds finished (`assistant.message`). */
function finishedMessages(events: LiveSession["events"]): Set<string> {
  const ids = new Set<string>();
  for (const { event } of events) if (event.type === "assistant.message") ids.add(event.messageId);
  return ids;
}

/**
 * Review WR-07 (D-07): the live text of messages not finished yet, as `buildItems` would append it. The stream keeps it
 * beside the memoized model, so a delta (tens a second) never rebuilds the turns.
 */
export function streamingTail(
  events: LiveSession["events"],
  streaming: LiveSession["streaming"],
): StreamingItem[] {
  return streamingFrom(finishedMessages(events), streaming);
}

const NO_STREAMING: LiveSession["streaming"] = {};

function formatTokens(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function EventStream({
  state,
  session,
  changesCard,
  canPrompt = false,
}: {
  state: LiveSession;
  session: WorkSession;
  /** The "N changed files · Open diff" card, shown after the latest completed turn (ref-4). */
  changesCard?: ReactNode;
  /** 07.13.1.1.6 (D-01): the viewer may prompt the session (`work_session.prompt`): the inline Steer needs it. */
  canPrompt?: boolean;
}) {
  const directory = useMembers();
  const members = directory.data?.members;
  const nameOf = useCallback(
    (userId: string) => members?.find((m) => m.userId === userId)?.displayName ?? null,
    [members],
  );
  // D-07: 200+ events stay smooth; grouping runs only when the stream, the prompts or the names change (the live
  // block's timer re-renders itself only). Review WR-07: streamed text is a separate tail (`streamingTail`), so a
  // delta re-renders only the open turn, never the model.
  const { events, prompts, approvals, streaming } = state;
  const status = session.status;
  const { items, turns, views, loose } = useMemo(() => {
    const items = buildItems({ events, prompts, approvals, streaming: NO_STREAMING }, undefined, nameOf);
    const turns = groupTurns(items, prompts);
    // Review WR-03: only the last open turn of a session that runs turns is live.
    const live = liveTurnId(turns, { status });
    const views = turns.map((t) =>
      t.promptId === null ? null : buildTurnView(t, prompts, t.promptId === live),
    );
    // Review IN-07 kept: a steer on its way into a turn that is not loaded waits loose, at the end, never elsewhere.
    const loose = looseSteering(
      prompts,
      turns.flatMap((t) => (t.promptId ? [t.promptId] : [])),
    );
    return { items, turns, views, loose };
  }, [events, prompts, approvals, nameOf, status]);
  const finished = useMemo(() => finishedMessages(events), [events]);
  const tail = useMemo(() => streamingFrom(finished, streaming), [finished, streaming]);
  // The streamed text joins the open turn (the last one not done), else it shows loose at the end.
  const streamingTurn = tail.length > 0 ? turns.findLastIndex((t) => t.promptId !== null && !t.done) : -1;
  const busy = session.status === "running" || session.status === "provisioning";
  const lastIsStreaming = tail.length > 0;
  const latestDone = turns.findLastIndex((t) => t.promptId !== null && t.done);
  // D-04: a running turn shows its own "Working for {timer}"; the fallback row stays for a session working with no
  // open turn loaded (and for provisioning).
  const runningShown = views.some((v) => v?.live);

  return (
    <div
      data-testid="event-stream"
      className="mx-auto grid w-full max-w-3xl grid-cols-[minmax(0,1fr)] gap-5 px-4 py-6 sm:px-6 sm:py-8"
    >
      {items.length === 0 && tail.length === 0 && !busy && !prompts.some((p) => p.status === "queued") ? (
        <div className="rounded-xl border border-dashed px-6 py-10 text-center">
          <Sparkles className="mx-auto mb-3 size-5 text-primary" />
          <p className="font-medium text-sm">Ready when you are</p>
          <p className="mt-1 text-muted-foreground text-sm">
            Write a prompt below. Anyone in the workspace can add to the queue.
          </p>
        </div>
      ) : null}
      {turns.map((turn, i) => {
        const view = views[i];
        return turn.promptId === null || !view ? (
          turn.items.map((item) => <StreamItem key={item.key} item={item} session={session} />)
        ) : (
          <TurnBlock
            key={turn.prompt?.key ?? turn.promptId}
            view={view}
            session={session}
            changesCard={i === latestDone ? changesCard : null}
            streaming={i === streamingTurn ? tail : NO_TAIL}
          />
        );
      })}
      {tail.length > 0 && streamingTurn < 0
        ? tail.map((item) => <StreamItem key={item.key} item={item} session={session} />)
        : null}
      {busy && !lastIsStreaming && !runningShown ? (
        <div className="flex items-center gap-2.5 text-muted-foreground text-sm" data-testid="working">
          <RuntimeLogo runtime={session.runtime} className="size-6 rounded-md" />
          <span className="animate-pulse">
            {session.status === "provisioning"
              ? `Starting ${RUNTIMES[session.runtime].label} on ${session.deviceName}…`
              : `${RUNTIMES[session.runtime].label} is working…`}
          </span>
        </div>
      ) : null}
      {loose.map((p) => (
        <PromptBubble
          key={`w${p.id}`}
          item={{ kind: "prompt", key: `w${p.id}`, prompt: p, promptId: p.id, steered: true }}
          session={session}
          mark="waiting"
        />
      ))}
      <QueuedBubbles session={session} prompts={prompts} canPrompt={canPrompt} />
      {/* Review WR-06 (D-07): "Steer received" is announced once, from one persistent region. */}
      <SteerAnnouncer prompts={prompts} />
    </div>
  );
}

/**
 * A turn of ref-4, as `buildTurnView` models it (07.13.1.1.6, D-02, D-04): the prompt bubble (with its mark when it was
 * a steer), then each segment — done: folded behind "Worked for" / "Continued for" with what must stay visible after
 * it; running: its notes and work groups, then the live block — and the steers that joined after it (never inside a
 * fold); steers not read yet wait at the end; then the final message, the changes card and the footer.
 */
const NO_TAIL: StreamingItem[] = [];

/**
 * Review WR-07: memoized on its props; the model keeps a turn's view while only streamed text changes, so a delta
 * re-renders the open turn (the only one handed `streaming`) and the turn with the changes card.
 */
const TurnBlock = memo(function TurnBlock({
  view,
  session,
  changesCard,
  streaming,
}: {
  view: TurnView;
  session: WorkSession;
  changesCard: ReactNode;
  /** Review WR-07: the open turn's streamed text, after its running segment's entries. */
  streaming: StreamingItem[];
}) {
  const { turn, segments } = view;
  const renderItem = (item: Item) => <StreamItem item={item} session={session} />;
  const lastIndex = segments.length - 1;
  // Review WR-03: `buildTurnView` sets `live` only on the one turn the session runs now.
  const live = view.live;
  return (
    <section
      className="grid grid-cols-[minmax(0,1fr)] gap-4"
      data-turn={turn.promptId}
      data-turn-running={live ? "" : undefined}
    >
      {turn.prompt?.kind === "prompt" ? (
        <PromptBubble item={turn.prompt} session={session} mark={view.mark} />
      ) : null}
      {view.before.map((item) => (
        <PromptBubble key={item.key} item={item} session={session} mark="received" />
      ))}
      {segments.map((segment, i) => {
        const last = i === lastIndex;
        const entries = segment.entries.map((entry, j) =>
          entry.kind === "group" ? (
            <WorkGroupRows
              key={entry.key}
              group={entry}
              live={live !== null && !segment.done && last && j === segment.entries.length - 1}
              renderItem={renderItem}
            />
          ) : (
            <StreamItem key={entry.key} item={entry.item} session={session} />
          ),
        );
        return (
          <Fragment key={segment.key}>
            {segment.done ? (
              <TurnSummary
                turn={turn}
                session={session}
                label={segment.label}
                segment={segment}
                showOutcome={last && turn.done}
              >
                {entries}
              </TurnSummary>
            ) : (
              entries
            )}
            {last
              ? streaming.map((item) => <StreamItem key={item.key} item={item} session={session} />)
              : null}
            {segment.pinned.map((item) => (
              <StreamItem key={item.key} item={item} session={session} />
            ))}
            {last && live ? <LiveWorkBlock live={live} runtime={session.runtime} /> : null}
            {segment.after.map((item) => (
              <PromptBubble key={item.key} item={item} session={session} mark="received" />
            ))}
          </Fragment>
        );
      })}
      {view.waiting.map((p) => (
        <PromptBubble
          key={`w${p.id}`}
          item={{ kind: "prompt", key: `w${p.id}`, prompt: p, promptId: p.id, steered: true }}
          session={session}
          mark="waiting"
        />
      ))}
      {turn.finalMessage ? <StreamItem item={turn.finalMessage} session={session} /> : null}
      {changesCard}
      {turn.finalMessage ? <MessageFooter item={turn.finalMessage} /> : null}
    </section>
  );
});

/** Copy + time under a turn's final message (ref-4). */
function MessageFooter({ item }: { item: Extract<Item, { kind: "assistant" }> }) {
  const { copy, copied } = useCopy();
  return (
    <div className="-mt-1 flex items-center gap-2 text-[12.5px] text-muted-foreground">
      <Tooltip content={copied ? "Copied" : "Copy message"}>
        <button
          type="button"
          data-testid="copy-message"
          aria-label="Copy message"
          onClick={() => void copy(item.text)}
          className="inline-flex size-7 items-center justify-center rounded-md transition-colors hover:bg-accent hover:text-foreground"
        >
          {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
        </button>
      </Tooltip>
      {item.at ? (
        <time data-testid="message-time" dateTime={item.at} className="tabular-nums">
          {hhmm(item.at)}
        </time>
      ) : null}
    </div>
  );
}

/**
 * A prompt in the stream: author, time and text, with its images above the text (06.1, WZ-IMG-04) as in Phase 4
 * messages, right-aligned; a click opens the large rendition. Every controller gets the same bubble live.
 */
function PromptBubble({
  item,
  session,
  mark,
}: {
  item: Extract<Item, { kind: "prompt" }>;
  session: WorkSession;
  /** 07.13.1.1.6 (D-02): where this steer stands, on a line above the bubble. */
  mark?: SteerMarkState | null | undefined;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const p = item.prompt;
  const name = p?.authorName ?? "Someone";
  const attachments = p?.attachments ?? [];
  const images = attachments.filter((a) => a.isImage && a.previewUrl);
  // Multiplayer attribution stays on every prompt (an intentional difference from ref-4).
  return (
    <div
      className="flex flex-col items-end gap-1.5 pl-8 sm:pl-20"
      data-testid={item.steered ? "steered-prompt" : "prompt-bubble"}
      // D-07: the session view keeps a queued bubble that becomes a steer at the same place on screen.
      data-prompt-id={item.promptId ?? p?.id}
    >
      {mark ? <SteerMark mark={mark} /> : null}
      <p
        className={cn(
          "flex items-center gap-1.5 text-muted-foreground text-xs",
          // A bot line with its marks may not fit at 390: it wraps, right-aligned (a person's line is unchanged).
          (p?.authorAgent || p?.tainted) && "flex-wrap justify-end gap-y-1",
        )}
      >
        {/* 07.16 (D-08): visible to everyone in the session. */}
        {p?.tainted ? <OutsideContentChip /> : null}
        {item.pending ? (
          <span className="inline-flex items-center gap-1">
            <Spinner className="size-3" /> sending to {session.deviceName}
          </span>
        ) : null}
        {p ? <span className="tabular-nums">{hhmm(p.createdAt)}</span> : null}
        {/* 07.16 (D-06): a bot's prompt names the bot and the person it works for; a person's stays as it was. */}
        {p?.authorAgent ? (
          <AgentAuthorLine agent={p.authorAgent} forName={p.authorName} />
        ) : (
          <>
            <span className="font-medium text-foreground">{name}</span>
            {p?.proposedBy ? <ProposedByLine agent={p.proposedBy} /> : null}
            <UserAvatar name={name} seed={p?.authorUserId} className="size-5 text-[9px]" />
          </>
        )}
      </p>
      {attachments.length > 0 ? (
        <MessageAttachments
          attachments={attachments}
          onOpenImage={setOpen}
          className="mt-0 w-full items-end"
        />
      ) : null}
      <div className="max-w-full whitespace-pre-wrap break-words rounded-2xl bg-muted px-3.5 py-2.5 text-[14.5px] leading-relaxed">
        {p?.body ?? "…"}
      </div>
      {open !== null && images.length > 0 ? (
        <Lightbox images={images} index={open} onClose={() => setOpen(null)} />
      ) : null}
    </div>
  );
}

function StreamItem({ item, session }: { item: Item; session: WorkSession }) {
  switch (item.kind) {
    case "prompt":
      // A steer whose turn is not loaded (review IN-07) still says it was read.
      return <PromptBubble item={item} session={session} mark={item.steered ? "received" : null} />;
    case "assistant":
      return (
        <div className="min-w-0 text-[14.5px]" data-testid="assistant-message">
          <Markdown text={item.text} streaming={item.streaming} />
          {item.streaming ? (
            <span
              data-testid="streaming-caret"
              className="ml-0.5 inline-block h-4 w-1.5 translate-y-0.5 animate-pulse rounded-sm bg-primary/70"
            />
          ) : null}
        </div>
      );
    case "thinking":
      // 07.13.1.1.6 (D-03): thoughts sit in work groups; a loose one is a muted line where it happened.
      return <ThoughtLine text={item.text} />;
    case "tool":
      return <CompactToolRow item={item} />;
    case "approval":
      return <ApprovalLine item={item} />;
    case "turn":
      return (
        <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
          <span className="h-px flex-1 bg-border" />
          <span
            className={cn(
              "inline-flex items-center gap-1",
              item.tone === "warn" && "text-warning",
              item.tone === "error" && "text-destructive",
            )}
          >
            {item.tone === "ok" ? <Check className="size-3" /> : <CircleAlert className="size-3" />}
            {item.label}
          </span>
          <span className="h-px flex-1 bg-border" />
        </div>
      );
    case "system":
      return (
        <p className="text-center text-[11px] text-muted-foreground" data-testid={item.testId}>
          {item.text}
        </p>
      );
    case "error":
      return (
        <div className="flex gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-destructive text-sm">
          <CircleAlert className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">{item.message}</span>
        </div>
      );
  }
}

function ApprovalLine({ item }: { item: Extract<Item, { kind: "approval" }> }) {
  const a = item.approval;
  const status = a?.status ?? "pending";
  const who = a?.decidedByName ?? (status === "expired" ? null : "the device");
  const text =
    status === "pending"
      ? `Waiting for approval to use ${item.tool}`
      : status === "approved"
        ? `${item.tool} approved ${a?.decision === "session" ? "for this session" : "once"}${who ? ` by ${who}` : ""}`
        : status === "denied"
          ? `${item.tool} denied${who ? ` by ${who}` : ""}${a?.comment ? ` — “${a.comment}”` : ""}`
          : `${item.tool} request expired`;
  const Icon = status === "pending" ? Hand : status === "approved" ? ShieldCheck : ShieldX;
  return (
    <div
      data-testid="approval-line"
      data-status={status}
      className={cn(
        "flex items-center gap-2 rounded-lg border px-3 py-2 text-[13px]",
        status === "pending" && "border-warning/40 bg-warning/8",
        status === "approved" && "border-success/30 bg-success/6",
        (status === "denied" || status === "expired") && "border-destructive/25 bg-destructive/6",
      )}
    >
      <Icon
        className={cn(
          "size-4 shrink-0",
          status === "pending" && "text-warning",
          status === "approved" && "text-success",
          (status === "denied" || status === "expired") && "text-destructive",
        )}
      />
      <span className="min-w-0 flex-1 truncate">{text}</span>
      <span className="hidden max-w-[40%] truncate font-mono text-[11.5px] text-muted-foreground sm:inline">
        {item.summary.split("\n")[0]}
      </span>
    </div>
  );
}
