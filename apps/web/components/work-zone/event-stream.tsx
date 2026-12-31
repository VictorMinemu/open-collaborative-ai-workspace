"use client";

import {
  accountSwitchedSentence,
  type RuntimeId,
  type WorkApproval,
  type WorkConnectorCallState,
  type WorkPauseReason,
  type WorkPrompt,
  type WorkSession,
  type WorkTranscriptItem,
} from "@ocw/contracts";
import { Check, CircleAlert, Copy, Hand, ShieldCheck, ShieldX, Sparkles } from "lucide-react";
import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { MessageAttachments } from "@/components/chat/attachments/attachment-grid";
import { FileCard } from "@/components/chat/attachments/file-card";
import { Lightbox } from "@/components/chat/attachments/lightbox";
import { UserAvatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { useCopy } from "@/hooks/use-copy";
import { dateTimeText, timeText } from "@/lib/clock";
import { answerKey } from "@/lib/live-answers";
import { useMe, useMembers } from "@/lib/queries";
import type { LiveSession } from "@/lib/use-live-session";
import { cn } from "@/lib/utils";
import type { useWorkTranscript } from "@/lib/workzone-queries";
import { AgentAuthorLine, OutsideContentChip } from "./agent-author-line";
import { PromptSource, SourcedBody } from "./child-sessions";
import { ConnectCardRow, ConnectorCallItem, ConnectorPlaces } from "./connector-rows";
import { Markdown } from "./markdown";
import { RUNTIMES, RuntimeLogo } from "./meta";
import { ProposedByLine } from "./proposed-by-line";
import { QueuedBubbles } from "./queued-bubbles";
import { ThreadResetLine } from "./scratch";
import {
  CONNECTOR_TOOL,
  hasSummaryDetails,
  missingStart,
  modeLabels,
  orderedEvents,
  projectTurn,
  promptDelivery,
  type StreamMode,
  streamModes,
  toolCategory,
} from "./stream-modes";
import { ThoughtLine } from "./thought-line";
import {
  buildTurnView,
  type ConnectorCallPlace,
  connectorCalls,
  liveTurnId,
  looseEntries,
  looseSteering,
  type SegmentEntry,
  type SteerMark as SteerMarkState,
  type TurnView,
} from "./timeline-model";
import {
  CompactToolRow,
  EarlierSteps,
  LiveWorkBlock,
  SteerAnnouncer,
  SteerMark,
  WorkGroupRows,
} from "./timeline-rows";
import { toolNoun } from "./tool-words";
import { groupTurns, TurnSummary } from "./turn-summary";

/** ADR-0178: a turn that waits is not a turn that ended. */
const PAUSED_TEXT: Readonly<Record<WorkPauseReason, string>> = {
  usage: "Paused: the usage limit was reached. This turn continues by itself.",
  account: "Paused: no account can run it now. This turn continues by itself.",
  access: "Paused: this session’s sign-in is being renewed. This turn continues by itself.",
};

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
      /** ADR-0203: stopped before the runtime had it. */
      unsent?: true;
    }
  | { kind: "assistant"; text: string; streaming?: boolean; interrupted?: boolean; seq?: number }
  /** 07.13.1.1.6 (D-03): one thought of the running turn; empty text = a redacted thought ("Thinking"). */
  | { kind: "thinking"; promptId: string; text: string }
  | {
      kind: "tool";
      name: string;
      summary: string;
      done: {
        ok: boolean;
        summary: string;
        output?: string | undefined;
        /** When it ended. */
        at?: string | undefined;
        /** A terminal command's, when its runtime reports one. */
        exitCode?: number | null | undefined;
      } | null;
      /** ADR-0175: its turn ended before any answer of it came. */
      cut?: boolean;
    }
  | { kind: "approval"; approval: WorkApproval | undefined; tool: string; summary: string }
  /** 07.42-17: one connector call, at its first event, as it stands now. */
  | {
      kind: "connector";
      callId: string;
      promptId: string;
      state: WorkConnectorCallState;
      approvalId: string | null;
      prompt: WorkPrompt | undefined;
    }
  /** 07.42-17: one connect card, at its first event. */
  | { kind: "connect"; requestId: string }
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
const RUNTIME_SWITCH_LINE = "runtime-switch-line";
const THREAD_RENEWED_LINE = "thread-renewed-line";

/** ADR-0158: where the session changed agent. The model is the id the person picked; none = that agent's default. */
export const runtimeSwitchedSentence = (e: { from: RuntimeId; to: RuntimeId; model: string | null }) =>
  `Switched from ${RUNTIMES[e.from].label} to ${RUNTIMES[e.to].label}${e.model ? ` · ${e.model}` : ""}`;

/** ADR-0200: where the agent's conversation starts again, with what the session's record says of the work before. */
export const threadRenewedSentence = (e: { runtime: RuntimeId }) =>
  `The earlier ${RUNTIMES[e.runtime].label} conversation could not be reopened. The session goes on in a new one, with a summary of the work so far.`;

/** The timeline's short time, in the viewer's locale and time zone ("15:40"). */
const hhmm = (iso: string) =>
  timeText(new Date(iso), [], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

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

/** What a turn whose start is not loaded comes after: the end of another turn, or an answer cut before its dispatch. */
function endedBefore(item: Item, prompt: WorkPrompt): boolean {
  if (item.kind === "turn") return true;
  if (item.kind !== "assistant" || !item.interrupted || !item.at || !prompt.dispatchedAt) return false;
  return Date.parse(item.at) < Date.parse(prompt.dispatchedAt);
}

export function buildItems(
  state: Pick<LiveSession, "events" | "prompts" | "approvals" | "streaming" | "confirmed">,
  formatTime: (iso: string) => string = hhmm,
  /** The member directory's display name for a user id; null when it does not know them. */
  nameOf?: (userId: string) => string | null,
): Item[] {
  const prompts = new Map(state.prompts.map((p) => [p.id, p]));
  const approvals = new Map(state.approvals.map((a) => [a.id, a]));
  const items: Item[] = [];
  const tools = new Map<string, Extract<Item, { kind: "tool" }>>();
  /** ADR-0175: a terminal command is a tool row too: its kind, its times and its outcome. */
  const commandKey = (e: { commandId: string; attemptId?: string | undefined }) =>
    `command:${e.attemptId ?? ""}:${e.commandId}`;
  const started = new Set<string>();
  const finals = new Set<string>();
  /** 07.13.1.1.4 (D-03): prompts that joined another turn; their own zero-usage completion draws no turn line. */
  const steered = new Set<string>();
  // A prefix can predate every item left in the event window. Preserve its turn
  // position even when the original prompt and first checkpoint have scrolled out.
  const interrupted = [...(state.confirmed ?? [])]
    .filter(([, p]) => p.interrupted)
    .sort(([, left], [, right]) => left.firstSeq - right.firstSeq);
  /** 07.42-17: read only once a call shows up; most sessions have none. */
  let calls: Map<string, ConnectorCallPlace> | null = null;
  const shown = new Set<string>();
  /** The runtime's own rows for connector calls: their `tool.completed` goes with them. */
  const hidden = new Set<string>();
  let pending = 0;
  function insertThrough(seq: number) {
    while (pending < interrupted.length && interrupted[pending]![1].firstSeq <= seq) {
      const [id, row] = interrupted[pending++]!;
      items.push({
        kind: "assistant",
        key: `i${id}`,
        at: row.at,
        text: row.text,
        interrupted: true,
        seq: row.lastSeq,
      });
    }
  }

  /**
   * A long turn whose start scrolled out of the loaded events: its prompt leads what is loaded of it. Only the device's
   * start sets `running`, so such a prompt is never still being sent.
   */
  const leadAt = (p: WorkPrompt) => items.findLastIndex((item) => endedBefore(item, p)) + 1;
  function lead(p: WorkPrompt) {
    started.add(p.id);
    items.splice(leadAt(p), 0, {
      kind: "prompt",
      key: `p${p.id}`,
      promptId: p.id,
      prompt: p,
    });
  }

  let paused: string | null = null;
  for (const { seq, at, event: e } of orderedEvents(state.events)) {
    insertThrough(seq);
    const key = `e${seq}`;
    switch (e.type) {
      case "assistant.thinking":
        // 07.13.1.1.6 (D-03): one thought where it happened; a malformed one (a stored event from a bad device) is
        // ignored.
        if (typeof e.text === "string" && typeof e.promptId === "string") {
          items.push({ kind: "thinking", key, at, promptId: e.promptId, text: e.text });
        }
        break;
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
        // ADR-0178: a paused turn goes on where it stopped; its prompt is not shown again.
        if (e.resumed && paused === e.promptId) {
          paused = null;
          items.push({
            kind: "system",
            key,
            at,
            text: "Continuing where it stopped",
            testId: "turn-resumed",
          });
          break;
        }
        paused = null;
        items.push({
          kind: "prompt",
          key,
          at,
          promptId: e.promptId,
          prompt: prompts.get(e.promptId),
          // 07.13.1.1.6 (D-02): only the API writes it (a device-sent one is dropped there).
          ...(e.fromSteer === true ? { fromSteer: true } : {}),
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
      case "assistant.message": {
        const id = answerKey(e);
        if (finals.has(id)) break;
        finals.add(id);
        if (e.text.trim()) items.push({ kind: "assistant", key, at, text: e.text, seq });
        break;
      }
      case "tool.started": {
        if (e.name === CONNECTOR_TOOL) {
          hidden.add(e.toolUseId);
          break;
        }
        const t: Extract<Item, { kind: "tool" }> = {
          kind: "tool",
          key,
          at,
          name: toolCategory(e.name),
          summary: "Tool started",
          done: null,
        };
        tools.set(e.toolUseId, t);
        items.push(t);
        break;
      }
      case "tool.completed": {
        if (hidden.has(e.toolUseId)) break;
        const t = tools.get(e.toolUseId);
        const done = { ok: e.ok, summary: e.ok ? "Tool completed" : "Tool failed", at };
        if (t) t.done = done;
        else items.push({ kind: "tool", key, at, name: "Tool", summary: done.summary, done });
        break;
      }
      case "command.started": {
        const t: Extract<Item, { kind: "tool" }> = {
          kind: "tool",
          key,
          at,
          name: "Bash",
          summary: "Tool started",
          done: null,
        };
        tools.set(commandKey(e), t);
        items.push(t);
        break;
      }
      case "command.completed": {
        const t = tools.get(commandKey(e));
        const ok = e.ok ?? e.exitCode === 0;
        const summary = ok ? "Tool completed" : "Tool failed";
        const done = { ok, summary, at, exitCode: e.exitCode };
        if (t) t.done = done;
        else items.push({ kind: "tool", key, at, name: "Bash", summary, done });
        break;
      }
      case "connector.call": {
        if (shown.has(e.callId)) break;
        shown.add(e.callId);
        calls ??= connectorCalls(orderedEvents(state.events), state.prompts);
        const { promptId = null, state: now = e.state, approvalId = null } = calls.get(e.callId) ?? {};
        if (promptId === null) break;
        items.push({
          kind: "connector",
          key: `c${e.callId}`,
          at,
          callId: e.callId,
          promptId,
          state: now,
          approvalId,
          prompt: prompts.get(promptId),
        });
        break;
      }
      case "connector.card":
        if (shown.has(e.cardId)) break;
        shown.add(e.cardId);
        items.push({ kind: "connect", key: `k${e.cardId}`, at, requestId: e.cardId });
        break;
      case "approval.requested":
        items.push({
          kind: "approval",
          key,
          at,
          approval: approvals.get(e.approvalId),
          tool: "a tool",
          summary: "Approval requested",
        });
        break;
      case "prompt.completed": {
        if (steered.has(e.promptId)) break;
        for (const t of tools.values()) if (!t.done) t.cut = true;
        if (e.paused) {
          paused = e.promptId;
          items.push({ kind: "system", key, at, text: PAUSED_TEXT[e.paused], testId: "turn-paused" });
          break;
        }
        const tokens = e.usage.inputTokens + e.usage.outputTokens;
        // 07.13.1.1.4 review WR-02, 07.13.1.1.6 (D-02; review WR-02): a steer that never ran (never joined nor
        // started) is still shown: its bubble with why, then its turn line. Only the API's stamp (`steerEnded`) says
        // so; zero usage alone never does (a crashed or stopped turn whose start is outside the loaded window).
        if (!started.has(e.promptId) && (e.steerEnded || e.unsent)) {
          started.add(e.promptId);
          items.push({
            kind: "prompt",
            key: `${key}p`,
            at,
            promptId: e.promptId,
            prompt: prompts.get(e.promptId),
            ...(e.unsent
              ? { unsent: true as const }
              : { steerEnded: e.interrupted ? ("cancelled" as const) : ("failed" as const) }),
          });
          // Nothing began, so there is no turn to say anything about.
          if (e.unsent) break;
        }
        const p = prompts.get(e.promptId);
        const cut = started.size === 0 && missingStart(state.events);
        if (cut && p && !p.steeredInto && leadAt(p) < items.length) lead(p);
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
                ? "The Tandem runtime update did not run; your turn continues"
                : "Restarting the Tandem runtime on this device… your turn starts when it is back",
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
      case "runtime.thread_reset":
        items.push({ kind: "system", key, at, text: ThreadResetLine(e), testId: "thread-reset-line" });
        break;
      case "runtime.switched":
        items.push({
          kind: "system",
          key,
          at,
          text: runtimeSwitchedSentence(e),
          testId: RUNTIME_SWITCH_LINE,
        });
        break;
      case "runtime.thread_renewed":
        items.push({ kind: "system", key, at, text: threadRenewedSentence(e), testId: THREAD_RENEWED_LINE });
        break;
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
  insertThrough(Number.POSITIVE_INFINITY);
  // Prompts handed to the device that have not started yet. A steer (07.13.1.1.4) is never one: the queue shows it
  // "Steering…" until it joins, then `prompt.steered` places it inside the running turn.
  for (const p of state.prompts) {
    if (started.has(p.id) || p.steeredInto) continue;
    if (p.status === "dispatched") items.push({ kind: "prompt", key: `p${p.id}`, prompt: p, pending: true });
    if (p.status === "running") lead(p);
  }
  items.push(...streamingFrom(finals, state.streaming, state.confirmed));
  return items;
}

type StreamingItem = Extract<Item, { kind: "assistant" }>;

function streamingFrom(
  finals: ReadonlySet<string>,
  streaming: LiveSession["streaming"],
  confirmed?: LiveSession["confirmed"],
): StreamingItem[] {
  const out: StreamingItem[] = [];
  for (const [id, text] of Object.entries(streaming)) {
    const seq = confirmed?.get(id)?.lastSeq;
    if (!finals.has(id) && text)
      out.push({ kind: "assistant", key: `s${id}`, text, streaming: true, ...(seq ? { seq } : {}) });
  }
  return out;
}

/** The ids of the messages the stream already holds finished (`assistant.message`). */
function finishedMessages(events: LiveSession["events"]): Set<string> {
  const ids = new Set<string>();
  for (const { event } of events) if (event.type === "assistant.message") ids.add(answerKey(event));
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

interface StreamProps {
  /** A phone keeps the views and Activity in the session sheet, so the transcript starts at the top. */
  toolbar?: boolean;
  activityButton: ReactNode;
  mode: StreamMode;
  onModeChange: (mode: StreamMode) => void;
  state: LiveSession;
  session: WorkSession;
  /** The "N changed files · Open diff" card, shown after the latest completed turn (ref-4). */
  changesCard?: ReactNode;
  /** 07.13.1.1.6 (D-01): the viewer may prompt the session (`work_session.prompt`): the inline Steer needs it. */
  canPrompt?: boolean;
}

export function EventStream({ history, ...props }: StreamProps & { history: HistoryResult }) {
  const restore = useRef(false);
  if (history.data || history.pending || history.error) {
    return (
      <HistoryTimeline
        history={history}
        onClose={() => {
          restore.current = true;
          history.close();
        }}
      />
    );
  }
  return (
    <LiveEventStream
      {...props}
      onMount={(node) => {
        if (!restore.current || !node) return;
        restore.current = false;
        node.focus({ preventScroll: true });
        node.lastElementChild?.scrollIntoView({ block: "end" });
      }}
    />
  );
}

type HistoryResult = ReturnType<typeof useWorkTranscript>;

function HistoryTimeline({ history, onClose }: { history: HistoryResult; onClose: () => void }) {
  const { data, pending, error, load } = history;
  const members = useMembers().data?.members;
  const nameOf = (id: string) => members?.find((m) => m.userId === id)?.displayName ?? null;
  const matched = useCallback((node: HTMLLIElement | null) => {
    if (!node) return;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "center" });
  }, []);
  return (
    <div data-testid="event-stream" className="mx-auto grid w-full max-w-3xl gap-4 px-4 py-6 sm:px-6">
      <div className="sticky top-4 z-10 flex items-center justify-between gap-2 rounded-lg border bg-background px-3 py-2">
        <h2 className="text-sm font-medium">Session history</h2>
        {pending ? (
          <span role="status" className="text-sm text-muted-foreground" data-testid="work-history-pending">
            Loading…
          </span>
        ) : null}
        <Button size="sm" variant="outline" onClick={onClose}>
          Back to latest
        </Button>
      </div>
      {error ? (
        <p role="alert">
          {data
            ? "More events could not be loaded. Try again."
            : "This match is no longer available. Search again."}
        </p>
      ) : null}
      {data?.before ? (
        <Button
          variant="outline"
          data-testid="work-history-before"
          disabled={pending}
          onClick={() => load("before")}
        >
          Earlier events
        </Button>
      ) : null}
      <ol className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2" aria-busy={pending}>
        {data?.items.map((row) => {
          const match = row.seq === data.matchSeq;
          return (
            <li
              key={row.seq}
              data-history-seq={row.seq}
              ref={match ? matched : undefined}
              tabIndex={match ? -1 : undefined}
              data-testid={match ? "work-history-match" : undefined}
              className={cn(
                "scroll-mt-24 rounded-lg px-3 py-2 text-sm [overflow-wrap:anywhere]",
                match && "bg-primary/5 ring-2 ring-primary/50 focus-visible:outline-primary",
              )}
            >
              <div className="mb-1 flex gap-2 text-xs text-muted-foreground">
                <time dateTime={row.at}>{dateTimeText(new Date(row.at))}</time>
                {match ? <span className="font-medium text-primary">Search match</span> : null}
              </div>
              <HistoryRow row={row} nameOf={nameOf} />
            </li>
          );
        })}
      </ol>
      {data?.after ? (
        <Button
          variant="outline"
          data-testid="work-history-after"
          disabled={pending}
          onClick={() => load("after")}
        >
          Later events
        </Button>
      ) : null}
    </div>
  );
}

const HISTORY_CALL: Record<WorkConnectorCallState, string> = {
  awaiting_approval: "waiting for approval",
  running: "started",
  ok: "completed",
  refused: "not used",
  failed: "failed",
  unknown: "outcome unknown",
};

/** Chronological records are read-only. A historical request never renders a live approval or a tool action. */
function HistoryRow({ row, nameOf }: { row: WorkTranscriptItem; nameOf: (id: string) => string | null }) {
  if (row.kind === "title") return <p className="font-medium">{row.text}</p>;
  if (row.kind === "prompt" || row.kind === "comment") {
    const author = row.kind === "prompt" ? (row.authorName ?? nameOf(row.authorUserId)) : nameOf(row.userId);
    return (
      <>
        <p className="font-medium">
          {author ?? "A former member"} · {row.kind === "prompt" ? "Prompt" : "Comment"}
        </p>
        <p className="whitespace-pre-wrap">{row.kind === "prompt" ? row.body : row.text}</p>
      </>
    );
  }
  const event = row.event;
  switch (event.type) {
    case "assistant.message":
      return <Markdown text={event.text} />;
    case "assistant.checkpoint":
      return (
        <>
          <p className="text-muted-foreground">Partial answer</p>
          <p className="whitespace-pre-wrap">{event.text}</p>
        </>
      );
    case "assistant.thinking":
      return <ThoughtLine text={event.text} />;
    case "session.owner_changed":
      return ownerChangedSentence(event, nameOf);
    case "account.switched":
      return accountSwitchedSentence(event, hhmm);
    case "runtime.switched":
      return runtimeSwitchedSentence(event);
    case "runtime.thread_renewed":
      return threadRenewedSentence(event);
    case "runtime.thread_reset":
      return ThreadResetLine(event);
    case "session.state":
      return `Session ${event.status}`;
    case "session.settings":
      return "Session settings applied";
    case "session.error":
      return event.message;
    case "prompt.completed":
      return event.paused
        ? PAUSED_TEXT[event.paused]
        : event.interrupted
          ? "Turn interrupted"
          : event.isError
            ? "Turn failed"
            : "Turn finished";
    case "tool.completed":
      return event.ok ? "Tool completed" : "Tool failed";
    case "tool.started":
    case "tool.requested":
      return `${toolNoun(toolCategory(event.name))} ${event.type === "tool.started" ? "started" : "requested"}`;
    case "command.completed": {
      const ended = (event.ok ?? event.exitCode === 0) ? "Command completed" : "Command returned an error";
      return event.exitCode ? `${ended} · exit code ${event.exitCode}` : ended;
    }
    case "connector.call":
      return `Connector ${HISTORY_CALL[event.state]}`;
    case "connector.card":
      return "Connection updated";
    case "command.started":
      return "Command started";
    case "approval.requested":
      return "Approval requested";
    case "approval.resolved":
      return `Approval ${event.decision}`;
    case "runtime.raw":
      return null;
    case "file.changed":
      return `File ${event.change}`;
    default:
      return "Session update";
  }
}

/** Normal, Verbose or Summary: in the transcript's toolbar, and in the session sheet on a phone. */
export function TranscriptViews({
  mode,
  onChange,
  className,
}: {
  mode: StreamMode;
  onChange: (mode: StreamMode) => void;
  className?: string;
}) {
  const name = useId();
  return (
    <fieldset className={cn("inline-flex min-w-0 flex-wrap gap-0.5 rounded-lg bg-muted p-0.5", className)}>
      <legend className="sr-only">Transcript view</legend>
      {streamModes.map((key) => (
        <label
          key={key}
          className={cn(
            "relative inline-flex min-h-[44px] min-w-[44px] flex-auto cursor-pointer items-center justify-center rounded-md px-2 text-[13px] font-medium has-focus-visible:ring-2 has-focus-visible:ring-ring lg:min-h-8",
            mode === key
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <input
            className="absolute inset-0 size-full cursor-pointer opacity-0"
            type="radio"
            name={name}
            value={key}
            checked={mode === key}
            onChange={() => onChange(key)}
          />
          {modeLabels[key]}
        </label>
      ))}
    </fieldset>
  );
}

function StreamToolbar({
  mode,
  onChange,
  activityButton,
}: {
  mode: StreamMode;
  onChange: (mode: StreamMode) => void;
  activityButton: ReactNode;
}) {
  return (
    <div
      data-testid="stream-toolbar"
      className="sticky top-3 z-10 flex min-w-0 flex-wrap items-center justify-between gap-1 bg-background py-1"
    >
      <TranscriptViews mode={mode} onChange={onChange} />
      {activityButton}
    </div>
  );
}

function LiveEventStream({
  toolbar = true,
  activityButton,
  mode,
  onModeChange,
  state,
  session,
  changesCard,
  canPrompt = false,
  onMount,
}: StreamProps & { onMount: (node: HTMLDivElement | null) => void }) {
  const directory = useMembers();
  const members = directory.data?.members;
  const nameOf = useCallback(
    (userId: string) => members?.find((m) => m.userId === userId)?.displayName ?? null,
    [members],
  );
  // D-07: 200+ events stay smooth; grouping runs only when the stream, the prompts or the names change (the live
  // block's timer re-renders itself only). Review WR-07: streamed text is a separate tail (`streamingTail`), so a
  // delta re-renders only the open turn, never the model.
  const { events, prompts, approvals, streaming, confirmed } = state;
  const status = session.status;
  const { items, turns, views, loose } = useMemo(() => {
    const items = buildItems(
      { events, prompts, approvals, confirmed, streaming: NO_STREAMING },
      undefined,
      nameOf,
    );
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
  }, [events, prompts, approvals, confirmed, nameOf, status]);
  const finished = useMemo(() => finishedMessages(events), [events]);
  const tail = useMemo(() => streamingFrom(finished, streaming, confirmed), [finished, streaming, confirmed]);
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
      ref={onMount}
      tabIndex={-1}
      data-testid="event-stream"
      className="mx-auto grid w-full max-w-3xl grid-cols-[minmax(0,1fr)] gap-5 px-4 py-4 sm:px-6 sm:py-8"
    >
      {toolbar ? <StreamToolbar mode={mode} onChange={onModeChange} activityButton={activityButton} /> : null}
      {missingStart(events) ? (
        <p data-testid="partial-history" className="text-muted-foreground text-xs">
          Earlier events may be outside this view.
        </p>
      ) : null}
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
          <LooseItems key={`loose-${turn.items[0]?.key}`} items={turn.items} mode={mode} session={session} />
        ) : (
          <TurnBlock
            key={turn.prompt?.key ?? turn.promptId}
            view={view}
            mode={mode}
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
      <QueuedBubbles
        session={session}
        prompts={prompts}
        canPrompt={canPrompt}
        promptActions={state.promptActions}
      />
      {/* Review WR-06 (D-07): "Steer received" is announced once, from one persistent region. */}
      <SteerAnnouncer prompts={prompts} />
    </div>
  );
}

/** ADR-0175: one row of a segment: a thought, a work group, the folded first part of a long run, or a lone item. */
function EntryRow({
  entry,
  session,
  live = false,
}: {
  entry: SegmentEntry;
  session: WorkSession;
  live?: boolean;
}) {
  switch (entry.kind) {
    case "thought":
      return <ThoughtLine text={entry.text} live={live && entry.live} defaultOpen={entry.open} />;
    case "group":
      return (
        <WorkGroupRows
          group={entry}
          live={live}
          renderItem={(item) => <StreamItem item={item} session={session} />}
        />
      );
    case "earlier":
      return (
        <EarlierSteps run={entry}>
          {entry.entries.map((inner) => (
            <EntryRow key={inner.key} entry={inner} session={session} />
          ))}
        </EarlierSteps>
      );
    case "item":
      return <StreamItem item={entry.item} session={session} />;
  }
}

/** The key of the first item a row stands for, which the reading anchor uses. */
function anchorKey(entry: SegmentEntry): string {
  const [first] =
    entry.kind === "group" ? entry.members : entry.kind === "earlier" ? entry.entries.map(anchorKey) : [];
  return typeof first === "string" ? first : (first?.key ?? entry.key);
}

/** What no loaded turn holds (`looseEntries`). Each row keeps its first item's key, which the reading anchor uses. */
const LooseItems = memo(function LooseItems({
  items,
  mode,
  session,
}: {
  items: Item[];
  mode: StreamMode;
  session: WorkSession;
}) {
  const entries = useMemo(() => looseEntries(items, mode), [items, mode]);
  return entries.map((entry) => (
    <div
      key={entry.key}
      data-stream-key={anchorKey(entry)}
      tabIndex={-1}
      className="rounded-md focus-visible:ring-2 focus-visible:ring-ring"
    >
      <EntryRow entry={entry} session={session} />
    </div>
  ));
});

/**
 * A turn of ref-4, as `buildTurnView` models it (07.13.1.1.6, D-02, D-04): the prompt bubble (with its mark when it was
 * a steer), then each segment — done: folded behind "Worked for" / "Continued for" with what must stay visible after
 * it; running: its notes, thoughts and work groups, then the live block — and the steers that joined after it (never inside a
 * fold); steers not read yet wait at the end; then the final message, the changes card and the footer.
 */
const NO_TAIL: StreamingItem[] = [];

/**
 * Review WR-07: memoized on its props; the model keeps a turn's view while only streamed text changes, so a delta
 * re-renders the open turn (the only one handed `streaming`) and the turn with the changes card.
 */
const TurnBlock = memo(function TurnBlock({
  mode,
  view,
  session,
  changesCard,
  streaming,
}: {
  mode: StreamMode;
  view: TurnView;
  session: WorkSession;
  changesCard: ReactNode;
  /** Review WR-07: the open turn's streamed text, after its running segment's entries. */
  streaming: StreamingItem[];
}) {
  const { turn } = view;
  const [expanded, setExpanded] = useState(false);
  const segments = useMemo(() => projectTurn(view, mode, expanded), [view, mode, expanded]);
  const detailsAvailable = mode === "summary" && hasSummaryDetails(view);
  const lastIndex = segments.length - 1;
  // Review WR-03: `buildTurnView` sets `live` only on the one turn the session runs now.
  const live = view.live;
  return (
    <section
      className="grid grid-cols-[minmax(0,1fr)] gap-4 rounded-md focus-visible:ring-2 focus-visible:ring-ring"
      tabIndex={-1}
      data-stream-key={turn.prompt?.key}
      data-turn={turn.promptId}
      data-turn-running={live ? "" : undefined}
    >
      {turn.prompt?.kind === "prompt" ? (
        <PromptBubble item={turn.prompt} session={session} mark={view.mark} />
      ) : null}
      {detailsAvailable ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-fit max-lg:min-h-11"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          data-testid="turn-details"
        >
          {expanded ? "Hide details" : "Show details"}
        </Button>
      ) : null}
      {view.before.map((item) => (
        <PromptBubble key={item.key} item={item} session={session} mark="received" />
      ))}
      {segments.map((segment, i) => {
        const last = i === lastIndex;
        const running = live !== null && !segment.done && last;
        const entries = segment.entries.map((entry, j) => (
          <EntryRow
            key={entry.key}
            entry={entry}
            session={session}
            // Text that streams after a thought is what the turn does now.
            live={
              running &&
              j === segment.entries.length - 1 &&
              !(entry.kind === "thought" && streaming.length > 0)
            }
          />
        ));
        return (
          <Fragment key={segment.key}>
            {segment.fold ? (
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
            {last && live ? (
              <LiveWorkBlock live={live} runtime={session.runtime} showLatest={mode === "normal"} />
            ) : null}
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
      {mode !== "normal" && turn.outcome ? (
        <p
          data-testid="turn-outcome"
          className={cn("text-xs text-muted-foreground", turn.outcome.tone === "error" && "text-destructive")}
        >
          {turn.outcome.label ?? "Turn finished"}
          {turn.outcome.tokens ? ` · ${turn.outcome.tokens} tokens` : ""}
        </p>
      ) : null}
      {turn.finalMessage ? <StreamItem item={turn.finalMessage} session={session} /> : null}
      {turn.prompt?.kind === "prompt" && turn.prompt.prompt?.results?.length ? (
        <section aria-label="Files to download" aria-live="polite" className="grid gap-2">
          {turn.prompt.prompt.results.map((file) => (
            <FileCard key={file.id} attachment={file} />
          ))}
        </section>
      ) : null}
      {changesCard}
      {turn.finalMessage && !turn.finalMessage.interrupted ? (
        <MessageFooter item={turn.finalMessage} />
      ) : null}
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
  const delivery = p && !mark ? promptDelivery(p) : null;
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
      {delivery ? (
        <span className="text-xs text-muted-foreground" data-testid="prompt-delivery">
          {delivery}
        </span>
      ) : null}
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
        {p?.sourceSessionId ? (
          <PromptSource id={p.sourceSessionId} />
        ) : p?.authorAgent ? (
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
      {p?.sourceSessionId ? (
        <SourcedBody text={p.body} />
      ) : (
        <div className="max-w-full whitespace-pre-wrap break-words rounded-2xl bg-muted px-3.5 py-2.5 text-[14.5px] leading-relaxed">
          {p?.body ?? "…"}
        </div>
      )}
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
        <>
          <div className="min-w-0 text-[14.5px]" data-testid="assistant-message" data-answer-seq={item.seq}>
            <Markdown text={item.text} streaming={item.streaming} />
            {item.streaming ? (
              <span
                data-testid="streaming-caret"
                className="ml-0.5 inline-block h-4 w-1.5 translate-y-0.5 animate-pulse rounded-sm bg-primary/70"
              />
            ) : null}
          </div>
          {item.interrupted ? (
            <p data-testid="answer-interrupted" className="text-xs text-muted-foreground">
              Interrupted · Partial answer
            </p>
          ) : null}
        </>
      );
    case "thinking":
      return <ThoughtLine text={item.text} />;
    case "tool":
      return <CompactToolRow item={item} />;
    case "approval":
      return <ApprovalLine item={item} />;
    case "connector":
    case "connect":
      return <ConnectorItem item={item} session={session} />;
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

/**
 * 07.42-17: a connector call or a connect card, by its id: what it says is this viewer's own read. It arrives after the
 * event that placed it, so a viewer at the end of the timeline is kept there once it has its height.
 */
function ConnectorItem({
  item,
  session,
}: {
  item: Extract<Item, { kind: "connector" | "connect" }>;
  session: WorkSession;
}) {
  const viewerId = useMe({ enabled: false }).data?.user.id ?? null;
  const { inBanner, onGrow } = useContext(ConnectorPlaces);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const observer = new ResizeObserver(() => onGrow());
    observer.observe(node);
    return () => observer.disconnect();
  }, [onGrow]);
  return (
    <div ref={box} className="min-w-0 empty:hidden">
      {item.kind === "connect" ? (
        <ConnectCardRow sessionId={session.id} requestId={item.requestId} runtime={session.runtime} />
      ) : (
        <ConnectorCallItem
          sessionId={session.id}
          promptId={item.promptId}
          callId={item.callId}
          runtime={session.runtime}
          author={{ id: item.prompt?.authorUserId ?? "", name: item.prompt?.authorName ?? "Someone" }}
          viewerId={viewerId}
          inBanner={inBanner === item.callId}
        />
      )}
    </div>
  );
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
