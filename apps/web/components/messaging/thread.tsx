"use client";
import {
  MessagingDetail,
  type MessagingMessage,
  MessagingStaged,
  type MessagingThread,
} from "@ocw/contracts";
import {
  ArrowLeft,
  Check,
  CheckCheck,
  Clock3,
  Hand,
  Info,
  LockKeyhole,
  MessageSquare,
  Send,
  ShieldAlert,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { dateTimeText } from "@/lib/clock";
import { providers } from "./accounts";
import { Assignment } from "./assignment";
import {
  actionClass,
  bodyClass,
  Failure,
  Loading,
  note,
  root,
  rowClass,
  useAction,
  usePrivateQuery,
} from "./private";

const routes = {
  owner: "Contact owner",
  pin: "Pinned contact",
  menu: "Menu choice",
  keyword: "Exact keyword",
  default: "Default",
  public: "Public bot",
  transfer: "Transferred",
  unassigned: "No matching rule",
};
const labels = new Map<string, string>([
  ["closed", "Outside reply hours. A person can still reply."],
  ["manual", "Automatic replies are paused."],
  ["budget", "Budget exhausted. A person can still reply."],
  ["billing_review", "A charge is awaiting review."],
  ["unknown", "The delivery outcome needs review."],
  ["purpose", "Outside the approved purpose."],
  ["expired", "The reply expired."],
  ["history", "Recovered conversation. Wait for a new message."],
  ["profile_changed", "The public profile changed."],
  ["person", "This contact asked for a person."],
  ["pending_review", "A prior reply needs review."],
  ["assignment_removed", "Previous assignee no longer eligible."],
  ["unassigned", "No eligible bot was found."],
  ["disputed", "Identity requires review."],
]);
export function threadLabel(t: MessagingThread) {
  return t.suppressed
    ? "Opted out"
    : t.disputed
      ? "Identity disputed"
      : t.assignee
        ? `Assigned to ${t.assignee.name}`
        : t.waiting
          ? "Waiting for a person"
          : t.profileId
            ? "Bot assigned"
            : "Unassigned";
}
export function ThreadState({ thread: t }: { thread: MessagingThread }) {
  const Icon = t.suppressed || t.disputed ? ShieldAlert : t.waiting || t.assignee ? Hand : MessageSquare;
  const reason = t.suppressed
    ? "Only this contact can opt back in by sending ALTA."
    : t.disputed
      ? "Replies stay paused until the identity is verified."
      : !t.fresh
        ? "A new incoming message is required before replying."
        : labels.get(t.reason ?? "");
  const bot = t.profiles.find((p) => p.id === t.profileId)?.name;
  return (
    <div
      role={t.suppressed ? "status" : undefined}
      className={t.suppressed ? "grid gap-1 rounded-lg border bg-muted/40 p-3 text-sm" : "grid gap-1 text-sm"}
    >
      <p className={rowClass}>
        <Icon size={16} aria-hidden />
        <strong>{threadLabel(t)}</strong>
      </p>
      <p className={note}>
        {providers[t.provider]} · {t.account} · {t.route ? routes[t.route] : "No route"}
        {bot && ` · ${bot}`}
      </p>
      {reason && <p>{reason}</p>}
    </div>
  );
}
const status = {
  queued: [Clock3, "Queued"],
  attempting: [Send, "Attempting submission"],
  submitted: [Check, "Submitted"],
  delivered: [CheckCheck, "Delivered"],
  failed: [TriangleAlert, "Failed before sending"],
  cancelled: [Info, "Cancelled"],
  unknown: [ShieldAlert, "Outcome unknown"],
} as const;
export function Delivery({ message }: { message: MessagingMessage }) {
  if (!message.delivery) return null;
  const [Icon, label] = status[message.delivery];
  return (
    <span className="inline-flex items-center gap-1">
      <Icon className="size-3.5" aria-hidden />
      {label}
      {message.acknowledged ? " · Reviewed" : ""}
    </span>
  );
}
export function MessageText({ text }: { text: string }) {
  return (
    <p dir="auto" className="whitespace-pre-wrap text-sm leading-5 [overflow-wrap:anywhere]">
      {text}
    </p>
  );
}
export const composerKey = (t: MessagingThread) =>
  JSON.stringify([t.linkId, t.id, t.revision, t.assignee?.id, t.canReply, t.suppressed, t.disputed]);
const threadPath = (id: string) => `${root}/threads/${id}`;
type ThreadProps = { thread: MessagingThread; refresh: () => void };
function Acknowledge({
  thread,
  refresh,
  message,
}: ThreadProps & { message: Pick<MessagingMessage, "delivery" | "deliveryId" | "acknowledged"> }) {
  const action = useAction();
  if (message.delivery !== "unknown" || message.acknowledged) return null;
  return (
    <div className="mt-2 grid gap-2 text-sm">
      <p>
        The provider may already have accepted this reply. Acknowledging records your review without sending
        it again.
      </p>
      {thread.canAcknowledge && message.deliveryId && (
        <Button
          variant="outline"
          className={actionClass}
          disabled={action.busy}
          onClick={() =>
            void action.run(
              (signal) =>
                api.post(`${threadPath(thread.id)}/acknowledge`, {
                  schema: MessagingStaged,
                  signal,
                  body: { deliveryId: message.deliveryId, expectedRevision: thread.revision },
                }),
              refresh,
              refresh,
            )
          }
        >
          Acknowledge
        </Button>
      )}
      {action.issue && <Failure issue={action.issue} conflict="The conversation changed." retry={refresh} />}
    </div>
  );
}
function Composer({ thread, refresh }: ThreadProps) {
  const action = useAction(),
    field = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(""),
    [result, setResult] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const disabled = !thread.canReply || action.busy || uncertain;
  return (
    <form
      className="grid shrink-0 gap-2 border-t bg-background p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
      onSubmit={(e) => {
        e.preventDefault();
        if (disabled || !draft.trim()) return;
        const body = {
          expectedRevision: thread.revision,
          commandId: crypto.randomUUID(),
          text: draft.trim(),
        };
        void action.run(
          (signal) => api.post(`${threadPath(thread.id)}/replies`, { schema: MessagingStaged, signal, body }),
          (v) => {
            setDraft("");
            setResult(status[v.state][1]);
            refresh();
            requestAnimationFrame(() => field.current?.focus());
          },
          () => {
            setDraft("");
            setUncertain(true);
            refresh();
          },
        );
      }}
    >
      <label htmlFor="messaging-draft" className="grid min-w-0 gap-2 font-medium text-sm">
        Private reply
        <Textarea
          id="messaging-draft"
          ref={field}
          className="min-h-16 max-h-40 resize-y font-normal"
          autoComplete="off"
          spellCheck={false}
          maxLength={4096}
          rows={2}
          value={draft}
          disabled={disabled}
          onChange={(e) => {
            setDraft(e.target.value);
            setResult("");
          }}
        />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-muted-foreground text-sm" role="status">
          {!thread.canReply
            ? "Sending is paused."
            : uncertain
              ? "Check the latest messages before starting a new reply."
              : result}
        </span>
        <Button type="submit" className={actionClass} disabled={disabled || !draft.trim()}>
          <Send />
          Send reply
        </Button>
      </div>
      {action.issue && (
        <Failure issue={action.issue} conflict="The conversation changed. Check the latest assignment." />
      )}
      {uncertain && (
        <Button
          className={actionClass}
          variant="outline"
          onClick={() => {
            refresh();
            setUncertain(false);
          }}
        >
          Start a new reply
        </Button>
      )}
    </form>
  );
}
const sender = { in: "Contact", automatic: "Public bot", human: "Person" };
export function retainedMessages(
  older: readonly MessagingMessage[],
  current: readonly MessagingMessage[],
  now: number,
) {
  const seen = new Set(current.map((m) => m.id));
  return [...older.filter((m) => !seen.has(m.id)), ...current].filter((m) => Date.parse(m.expiresAt) > now);
}
function Transcript({ detail, refresh }: { detail: MessagingDetail; refresh: () => void }) {
  const { thread, messages } = detail;
  const panel = useRef<HTMLDivElement>(null);
  const [older, setOlder] = useState<MessagingMessage[]>([]);
  const [cursor, setCursor] = useState<string | null>();
  const [notice, setNotice] = useState("");
  const before = useRef<{ height: number; top: number } | null>(null),
    last = useRef<string | null>(null);
  const action = useAction();
  const next = cursor === undefined ? detail.nextCursor : cursor;
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    if (before.current) {
      el.scrollTop = before.current.top + el.scrollHeight - before.current.height;
      before.current = null;
    }
    const current = messages.at(-1)?.id ?? null;
    if (current !== last.current) {
      if (!last.current) el.scrollTop = el.scrollHeight;
      else {
        const prior = messages.findIndex((m) => m.id === last.current);
        const count = prior < 0 ? messages.length : messages.length - 1 - prior;
        if (count > 0) setNotice(`${count} new ${count === 1 ? "message" : "messages"}`);
      }
      last.current = current;
    }
  });
  const fetchOlder = () => {
    if (!next) return;
    void action.run(
      (signal) =>
        api.get(`${threadPath(thread.id)}?cursor=${encodeURIComponent(next)}`, {
          schema: MessagingDetail,
          signal,
        }),
      (data) => {
        const el = panel.current;
        if (
          !el ||
          data.retentionRevision !== detail.retentionRevision ||
          data.thread.revision !== thread.revision ||
          !data.thread.canReadThread
        ) {
          refresh();
          return;
        }
        before.current = { height: el.scrollHeight, top: el.scrollTop };
        setOlder((prev) => [...data.messages, ...prev]);
        setCursor(data.nextCursor);
      },
      refresh,
    );
  };
  const all = retainedMessages(older, messages, Date.now());
  const expires = all.reduce((at, m) => Math.min(at, Date.parse(m.expiresAt)), Infinity);
  useEffect(() => {
    if (!Number.isFinite(expires)) return;
    const timer = window.setTimeout(
      () => {
        setOlder((prev) => retainedMessages(prev, [], Date.now()));
        refresh();
      },
      Math.min(2147483647, Math.max(1, expires - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [expires, refresh]);
  const unknown = detail.unknownDeliveryId;
  return (
    <>
      <div
        ref={panel}
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4"
        aria-label="Private conversation"
        role="region"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the transcript needs keyboard scrolling without announcing private text.
        tabIndex={0}
      >
        {next && (
          <Button variant="outline" className={actionClass} disabled={action.busy} onClick={fetchOlder}>
            Earlier messages
          </Button>
        )}
        {action.issue && <Failure issue={action.issue} retry={refresh} />}
        {!all.length && <p className={note}>No retained messages.</p>}
        <ol className="grid min-w-0 gap-3">
          {all.map((m) => (
            <li
              className={`grid min-w-0 gap-1 rounded-lg px-3 py-2 ${m.direction === "in" ? "mr-5 justify-self-start bg-muted" : "ml-5 justify-self-end border bg-background"}`}
              key={m.id}
            >
              <div className="flex flex-wrap items-center gap-2 text-muted-foreground text-xs">
                <span className="font-medium">{sender[m.direction]}</span>
                <time dateTime={m.createdAt}>{dateTimeText(new Date(m.createdAt))}</time>
                <Delivery message={m} />
              </div>
              <MessageText text={m.text} />
              <Acknowledge thread={thread} refresh={refresh} message={m} />
            </li>
          ))}
        </ol>
        {unknown && !all.some((m) => m.deliveryId === unknown) && (
          <div className="mt-3 rounded-lg border p-3 text-sm">
            <p className="font-medium">Outcome unknown</p>
            <Acknowledge
              thread={thread}
              refresh={refresh}
              message={{ delivery: "unknown", deliveryId: unknown, acknowledged: false }}
            />
          </div>
        )}
      </div>
      <p className="sr-only" role="status">
        {notice}
      </p>
      {notice && (
        <Button
          className={actionClass}
          variant="ghost"
          onClick={() => {
            const el = panel.current;
            if (el) el.scrollTop = el.scrollHeight;
            setNotice("");
          }}
        >
          {notice}
        </Button>
      )}
      <Composer key={composerKey(thread)} thread={thread} refresh={refresh} />
    </>
  );
}
export function ThreadPanel({
  id,
  summary,
  back,
  reload,
}: {
  id: string;
  summary?: MessagingThread;
  back: () => void;
  reload: () => void;
}) {
  const request = !summary || summary.canReadThread;
  const detail = usePrivateQuery(request ? threadPath(id) : null, MessagingDetail, 2200, summary?.revision);
  const refresh = () => {
    reload();
    detail.reload();
  };
  const header = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    header.current?.focus();
  }, []);
  const thread = request ? detail.data?.thread : summary;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="grid max-h-[45%] shrink-0 gap-2 overflow-y-auto border-b px-4 py-2">
        <div className={rowClass}>
          <Button ref={header} className={actionClass} variant="ghost" onClick={back}>
            <ArrowLeft />
            Back
          </Button>
          <h2 className="min-w-0 break-words font-semibold text-base">{thread?.contact ?? "Conversation"}</h2>
        </div>
        {thread && (
          <>
            <ThreadState thread={thread} />
            <Assignment thread={thread} refresh={refresh} />
          </>
        )}
      </div>
      {detail.issue ? (
        <div className="p-4">
          <Failure issue={detail.issue} retry={refresh} />
        </div>
      ) : request ? (
        detail.data ? (
          <Transcript
            key={`${composerKey(detail.data.thread)}:${detail.data.retentionRevision}`}
            detail={detail.data}
            refresh={refresh}
          />
        ) : (
          <div className="p-4">
            <Loading label="Checking assignment…" />
          </div>
        )
      ) : (
        <div className={`${bodyClass} place-items-center p-6 text-center text-muted-foreground`}>
          <LockKeyhole aria-hidden />
          <p>Only the current assignee can open private messages.</p>
        </div>
      )}
    </div>
  );
}
