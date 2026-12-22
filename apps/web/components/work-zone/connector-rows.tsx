"use client";

import {
  type ConnectLanguage,
  connectText,
  type RuntimeId,
  type WorkConnectorCallCode,
  type WorkConnectorCallState,
  type WorkConnectorCallView,
} from "@ocw/contracts";
import { Ban, Check, CircleHelp, Clock, Plug, X } from "lucide-react";
import { type ReactNode, useId } from "react";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
import { StatusPill, useNow, WorkspaceBadge } from "@/components/chat/agent-card";
import {
  browserLanguage,
  ConnectCard,
  connectKindLabelOf,
  connectLanguageOf,
  connectLeadOf,
  connectPillOf,
} from "@/components/chat/connect-card";
import { copyNodes, HINT } from "@/components/chat/connect-parts";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { useConnectorCalls, useWorkConnectCard } from "@/lib/work-connector-queries";
import { RUNTIMES, RuntimeLogo } from "./meta";

/**
 * Phase 07.42-16 (ADR-0117 §2, §3, §6; 07.41-UI-SPEC "Work Zone rendering"): how a session shows that its runtime used a
 * connected service, and the connect card it asked for. Every word comes from `CONNECT_COPY` in the reader's language.
 * Names of services, actions and accounts come from outside, so they are text only (`untrustedNodes`): never Markdown,
 * HTML or a link. What a call sent or got back never appears in a row.
 */

/** Who wrote the prompt a call belongs to: a bot's prompts are its sponsor's. */
export interface CallAuthor {
  id: string;
  name: string;
}

interface CallProps {
  runtime: RuntimeId;
  author: CallAuthor;
  viewerId: string | null;
}

/** Codes that end a call once its account was chosen. The others can come before that. */
const AFTER_ACCOUNT: ReadonlySet<WorkConnectorCallCode> = new Set([
  "needs_reconnect",
  "insufficient_scope",
  "blocked",
  "unavailable",
]);

/** Which account the row says, or null when the call never got one. */
type Account =
  | { kind: "named"; label: string }
  | { kind: "yours"; label: string | null }
  | { kind: "theirs" };
function accountOf(call: WorkConnectorCallView, isAuthor: boolean): Account | null {
  if (call.ownAccount) return { kind: "yours", label: call.accountLabel };
  if (call.accountLabel !== null) return { kind: "named", label: call.accountLabel };
  // The API leaves out the label of the author's own account for everybody else, and also when there was none.
  const chosen =
    call.state !== "refused" ||
    call.approvalId !== null ||
    (call.refusalCode !== null && AFTER_ACCOUNT.has(call.refusalCode));
  return chosen && !isAuthor ? { kind: "theirs" } : null;
}

/** "as soporte@", "as your account (soporte@)", "as Ana's account"; capitalised on a line of its own (`work_account`). */
function accountNodes(
  language: ConnectLanguage,
  account: Account,
  author: CallAuthor,
  base: "work_account" | "work_call_account",
): ReactNode {
  switch (account.kind) {
    case "named":
      return copyNodes(language, base, { label: account.label });
    case "theirs":
      return copyNodes(language, `${base}_theirs`, { name: author.name });
    case "yours":
      return account.label === null
        ? copyNodes(language, `${base}_yours`)
        : copyNodes(language, `${base}_yours_named`, { label: account.label });
  }
}

const serviceOf = (language: ConnectLanguage, call: WorkConnectorCallView) =>
  call.service ?? connectText(language, "work_this_service");

/** Why a call did not do what it was asked, in one sentence; null when there is nothing to say. */
function endingNodes(language: ConnectLanguage, call: WorkConnectorCallView): ReactNode {
  const service = serviceOf(language, call);
  if (call.state === "unknown") return copyNodes(language, "work_unknown", { service });
  return call.refusalCode ? copyNodes(language, `work_code_${call.refusalCode}`, { service }) : null;
}

function StateIcon({ state }: { state: WorkConnectorCallState }) {
  const size = "mt-0.5 size-4 shrink-0";
  switch (state) {
    case "running":
      return <Spinner className={cn(size, "text-muted-foreground motion-reduce:animate-none")} />;
    case "awaiting_approval":
      return <Clock aria-hidden className={cn(size, "text-muted-foreground")} />;
    case "ok":
      return <Check aria-hidden className={cn(size, "text-success")} />;
    case "refused":
      return <Ban aria-hidden className={cn(size, "text-muted-foreground")} />;
    case "failed":
      return <X aria-hidden className={cn(size, "text-destructive")} />;
    case "unknown":
      return <CircleHelp aria-hidden className={cn(size, "text-muted-foreground")} />;
  }
}

/** "Zendesk · Create ticket · as soporte@", how it stands, and one sentence when it did not work. */
export function ConnectorCallRow({
  call,
  author,
  viewerId,
}: Omit<CallProps, "runtime"> & { call: WorkConnectorCallView }) {
  const language = browserLanguage();
  const account = accountOf(call, viewerId === author.id);
  const ending = endingNodes(language, call);
  return (
    <div
      data-testid="connector-call"
      data-state={call.state}
      className="grid min-w-0 gap-0.5 px-1.5 py-1.5 text-[13px] leading-5"
    >
      <div className="flex min-w-0 items-start gap-2">
        <Plug aria-hidden className="mt-[3px] size-3.5 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">
          <span className="font-medium text-foreground/85">
            {call.service === null
              ? connectText(language, "work_call_unnamed")
              : untrustedNodes(call.service)}
          </span>
          {call.action !== null && call.action !== call.service ? (
            <> · {untrustedNodes(call.action)}</>
          ) : null}
          {account ? <> · {accountNodes(language, account, author, "work_call_account")}</> : null}
          <span className="sr-only"> {connectText(language, `work_state_${call.state}`)}</span>
        </p>
        <StateIcon state={call.state} />
      </div>
      {ending ? (
        <p data-testid="connector-ending" className={cn(HINT, "ml-5.5 [overflow-wrap:anywhere]")}>
          {ending}
        </p>
      ) : null}
    </div>
  );
}

/** One call of the timeline by its id: the viewer's own reading of it, and nothing before that is there. */
export function ConnectorCallItem({
  sessionId,
  promptId,
  callId,
  ...who
}: CallProps & { sessionId: string; promptId: string; callId: string }) {
  const call = useConnectorCalls(sessionId, promptId).data?.find((c) => c.callId === callId);
  return call ? <ConnectorCallRow call={call} {...who} /> : null;
}

/**
 * A connect card its runtime asked for, by its request id. The body is the chat's `ConnectCard` with this viewer's view,
 * in the chat's frame: its author acts, every other reader gets one line, and somebody the server does not show it to
 * gets nothing.
 */
export function ConnectCardRow({
  sessionId,
  requestId,
  runtime,
}: {
  sessionId: string;
  requestId: string;
  runtime: RuntimeId;
}) {
  const id = useId();
  const view = useWorkConnectCard(sessionId, requestId);
  const open = view?.viewerIsAsker === true && (view.state === "idle" || view.state === "failed");
  const now = useNow(open ? view.expiresAt : null);
  if (!view) return null;
  const { label } = RUNTIMES[runtime];
  const language = connectLanguageOf(view);
  const pill = connectPillOf(view, now);
  return (
    <div data-testid="connect-card-row" data-request-id={requestId} className="grid min-w-0 gap-1.5">
      <p className="flex min-w-0 items-center gap-2 text-[13.5px] text-muted-foreground">
        <RuntimeLogo runtime={runtime} className="size-5 rounded-md" />
        {label}
      </p>
      <article
        aria-labelledby={`${id}-title`}
        className="@container w-full max-w-[34rem] overflow-hidden rounded-xl border bg-card text-card-foreground shadow-xs"
      >
        <div className="grid gap-2.5 px-3.5 pt-3 pb-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 gap-y-1.5">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5 gap-y-1 font-medium text-[11.5px] text-muted-foreground uppercase tracking-wider">
              <Plug aria-hidden className="size-3.5 shrink-0" />
              <span className="shrink-0">{connectKindLabelOf(view)}</span>
              <WorkspaceBadge
                id={`${id}-workspace`}
                language={language}
                note={connectText(language, "work_card_note", { runtime: label })}
              />
            </span>
            <StatusPill key={`${pill.status}:${pill.label}`} status={pill.status} label={pill.label} />
          </div>
          <h3 id={`${id}-title`} data-testid="connect-card-title" tabIndex={-1} className="sr-only">
            {connectLeadOf(view)}
          </h3>
        </div>
        <ConnectCard host={{ requestId }} view={view} now={now} />
      </article>
    </div>
  );
}
