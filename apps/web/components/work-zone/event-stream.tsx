"use client";

import {
  accountSwitchedSentence,
  type WorkApproval,
  type WorkPrompt,
  type WorkSession,
} from "@ocw/contracts";
import {
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  CornerDownRight,
  FilePen,
  FileText,
  Globe,
  Hand,
  ListTodo,
  Search,
  ShieldCheck,
  ShieldX,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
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
import { ThoughtLine } from "./thought-line";
import { groupTurns, type Turn, TurnSummary } from "./turn-summary";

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
  state: LiveSession,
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
        // 07.13.1.1.4 review WR-02, 07.13.1.1.6 (D-02): a prompt that ends with zero usage without ever starting
        // (`prompt.started`) or joining (`prompt.steered`) is a steer that never ran (only steers end that way on a
        // device; its `steeredInto` may already be null). It is still shown: its bubble with why, then its turn line.
        // Zero usage keeps a turn whose start fell outside the loaded window from being misread.
        if (!started.has(e.promptId) && tokens === 0) {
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
  for (const [id, text] of Object.entries(state.streaming)) {
    if (!finals.has(id) && text) items.push({ kind: "assistant", key: `s${id}`, text, streaming: true });
  }
  return items;
}

function formatTokens(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

const TOOL_ICONS: Array<[RegExp, typeof Wrench]> = [
  [/^(read|view|notebookread)$/i, FileText],
  [/^(write|edit|multiedit|notebookedit|apply_patch|filechange)$/i, FilePen],
  [/^(bash|shell|command|exec|commandexecution)/i, Terminal],
  [/^(grep|glob|search|ls|find)/i, Search],
  [/^(webfetch|websearch)/i, Globe],
  [/^(todowrite|task)/i, ListTodo],
];

/** Runtimes often prefix the summary with the tool name ("Read README.md"); the card already shows it. */
function stripToolName(name: string, summary: string): string {
  return summary.startsWith(`${name} `) ? summary.slice(name.length + 1) : summary;
}

function toolIcon(name: string) {
  return TOOL_ICONS.find(([re]) => re.test(name))?.[1] ?? Wrench;
}

export function EventStream({
  state,
  session,
  changesCard,
}: {
  state: LiveSession;
  session: WorkSession;
  /** The "N changed files · Open diff" card, shown after the latest completed turn (ref-4). */
  changesCard?: ReactNode;
}) {
  const directory = useMembers();
  const members = directory.data?.members;
  const nameOf = useCallback(
    (userId: string) => members?.find((m) => m.userId === userId)?.displayName ?? null,
    [members],
  );
  const items = buildItems(state, undefined, nameOf);
  const turns = groupTurns(items, state.prompts);
  const busy = session.status === "running" || session.status === "provisioning";
  const lastIsStreaming =
    items.at(-1)?.kind === "assistant" && (items.at(-1) as { streaming?: boolean }).streaming;
  const latestDone = turns.findLastIndex((t) => t.promptId !== null && t.done);

  return (
    <div
      data-testid="event-stream"
      className="mx-auto grid w-full max-w-3xl grid-cols-[minmax(0,1fr)] gap-5 px-4 py-6 sm:px-6 sm:py-8"
    >
      {items.length === 0 && !busy ? (
        <div className="rounded-xl border border-dashed px-6 py-10 text-center">
          <Sparkles className="mx-auto mb-3 size-5 text-primary" />
          <p className="font-medium text-sm">Ready when you are</p>
          <p className="mt-1 text-muted-foreground text-sm">
            Write a prompt below. Anyone in the workspace can add to the queue.
          </p>
        </div>
      ) : null}
      {turns.map((turn, i) =>
        turn.promptId === null ? (
          turn.items.map((item) => <StreamItem key={item.key} item={item} session={session} />)
        ) : (
          <TurnBlock
            key={turn.prompt?.key ?? turn.promptId}
            turn={turn}
            session={session}
            changesCard={i === latestDone ? changesCard : null}
          />
        ),
      )}
      {busy && !lastIsStreaming ? (
        <div className="flex items-center gap-2.5 text-muted-foreground text-sm" data-testid="working">
          <RuntimeLogo runtime={session.runtime} className="size-6 rounded-md" />
          <span className="animate-pulse">
            {session.status === "provisioning"
              ? `Starting ${RUNTIMES[session.runtime].label} on ${session.deviceName}…`
              : `${RUNTIMES[session.runtime].label} is working…`}
          </span>
        </div>
      ) : null}
    </div>
  );
}

const isAccountSwitch = (i: Item) => i.kind === "system" && i.testId === ACCOUNT_SWITCH_LINE;

/** A turn of ref-4: prompt bubble, then the work (collapsed once done), the final message and its footer. */
function TurnBlock({
  turn,
  session,
  changesCard,
}: {
  turn: Turn;
  session: WorkSession;
  changesCard: ReactNode;
}) {
  const work = (
    <TurnItems
      items={turn.items.filter((i) => i.kind !== "error" && !(turn.done && isAccountSwitch(i)))}
      session={session}
      running={!turn.done}
    />
  );
  // Errors, and once the turn is done its account switches (07.18), stay visible below the collapsed work.
  const errors = turn.items.filter((i) => i.kind === "error" || (turn.done && isAccountSwitch(i)));
  return (
    <section
      className="grid grid-cols-[minmax(0,1fr)] gap-4"
      data-turn={turn.promptId}
      data-turn-running={turn.done ? undefined : ""}
    >
      {turn.prompt ? <StreamItem item={turn.prompt} session={session} /> : null}
      {turn.done ? (
        <TurnSummary turn={turn} session={session}>
          {work}
        </TurnSummary>
      ) : (
        work
      )}
      {turn.done ? errors.map((item) => <StreamItem key={item.key} item={item} session={session} />) : null}
      {turn.finalMessage ? <StreamItem item={turn.finalMessage} session={session} /> : null}
      {changesCard}
      {turn.finalMessage ? <MessageFooter item={turn.finalMessage} /> : null}
    </section>
  );
}

/** A turn's items with consecutive tool calls (and their approvals) grouped behind one row. */
function TurnItems({ items, session, running }: { items: Item[]; session: WorkSession; running: boolean }) {
  const out: ReactNode[] = [];
  let run: Item[] = [];
  const flush = () => {
    const tools = run.filter((i) => i.kind === "tool").length;
    if (run.length > 1 && tools > 1) {
      out.push(
        <ToolGroup
          key={`g-${run[0]?.key}`}
          items={run}
          tools={tools}
          defaultOpen={running}
          session={session}
        />,
      );
    } else {
      for (const item of run) out.push(<StreamItem key={item.key} item={item} session={session} />);
    }
    run = [];
  };
  for (const item of items) {
    if (item.kind === "tool" || item.kind === "approval") {
      run.push(item);
      continue;
    }
    flush();
    out.push(<StreamItem key={item.key} item={item} session={session} />);
  }
  flush();
  return <>{out}</>;
}

function ToolGroup({
  items,
  tools,
  defaultOpen,
  session,
}: {
  items: Item[];
  tools: number;
  defaultOpen: boolean;
  session: WorkSession;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const approvals = items.length - tools;
  const pending = items.some(
    (i) => (i.kind === "tool" && !i.done) || (i.kind === "approval" && i.approval?.status === "pending"),
  );
  return (
    <div data-testid="tool-group" className="grid grid-cols-[minmax(0,1fr)] gap-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-fit items-center gap-2 rounded-md py-0.5 text-[13.5px] text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
      >
        {pending ? <Spinner className="size-3.5" /> : <Wrench aria-hidden className="size-3.5" />}
        <span>
          {tools} tool calls
          {approvals > 0 ? ` · ${approvals} approval${approvals === 1 ? "" : "s"}` : ""}
        </span>
        <ChevronRight aria-hidden className={cn("size-3.5 transition-transform", open && "rotate-90")} />
      </button>
      <div hidden={!open} className={cn("grid-cols-[minmax(0,1fr)] gap-2 pl-5", open ? "grid" : "hidden")}>
        {items.map((item) => (
          <StreamItem key={item.key} item={item} session={session} />
        ))}
      </div>
    </div>
  );
}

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
function PromptBubble({ item, session }: { item: Extract<Item, { kind: "prompt" }>; session: WorkSession }) {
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
    >
      <p
        className={cn(
          "flex items-center gap-1.5 text-muted-foreground text-xs",
          // A bot line with its marks may not fit at 390: it wraps, right-aligned (a person's line is unchanged).
          (p?.authorAgent || p?.tainted) && "flex-wrap justify-end gap-y-1",
        )}
      >
        {/* 07.16 (D-08): visible to everyone in the session. */}
        {p?.tainted ? <OutsideContentChip /> : null}
        {/* 07.13.1.1.4 (D-08): sent into this turn while it ran, by the author named beside it. */}
        {item.steered ? (
          <span
            data-testid="steered-mark"
            className="inline-flex h-5 items-center gap-1 rounded-full bg-primary/10 px-1.5 font-medium text-[11px] text-primary"
          >
            <CornerDownRight aria-hidden className="size-3" />
            Steered
          </span>
        ) : null}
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
      return <PromptBubble item={item} session={session} />;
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
      // 07.13.1.1.6 (D-03): placed in the work groups by plan 04; until then a muted line where it happened.
      return <ThoughtLine text={item.text} />;
    case "tool":
      return <ToolCard item={item} />;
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

function ToolCard({ item }: { item: Extract<Item, { kind: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const Icon = toolIcon(item.name);
  const output = item.done?.output;
  const status: ReactNode = !item.done ? (
    <Spinner className="size-3.5" />
  ) : item.done.ok ? (
    <Check className="size-3.5 text-success" />
  ) : (
    <X className="size-3.5 text-destructive" />
  );
  return (
    <div className="overflow-hidden rounded-lg border bg-card" data-testid="tool-card">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-accent/40"
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
          <Icon className="size-3.5" />
        </span>
        <span className="shrink-0 font-medium text-[13px]">{item.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground">
          {stripToolName(item.name, item.summary || item.done?.summary || "")}
        </span>
        {status}
        <ChevronRight
          className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? (
        <div className="border-t bg-muted/30 px-3 py-2">
          <p className="mb-1.5 whitespace-pre-wrap break-words font-mono text-[12px] text-muted-foreground">
            {item.summary}
          </p>
          {output ? (
            <pre className="scrollbar-thin max-h-72 overflow-auto rounded-md bg-background p-2.5 font-mono text-[12px] leading-relaxed dark:bg-black/30">
              {output.length > 8000 ? `${output.slice(0, 8000)}\n…` : output}
            </pre>
          ) : (
            <p className="text-muted-foreground text-xs">{item.done ? "No output" : "Running…"}</p>
          )}
        </div>
      ) : null}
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
