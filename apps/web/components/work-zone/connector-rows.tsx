"use client";

import {
  type ApprovalDetail,
  type ApprovalField,
  type ConnectLanguage,
  connectText,
  type RuntimeId,
  sentAsShown,
  type WorkConnectorCallCode,
  type WorkConnectorCallState,
  type WorkConnectorCallView,
} from "@ocw/contracts";
import { Ban, Check, ChevronDown, CircleHelp, Clock, Plug, ShieldAlert, X } from "lucide-react";
import { createContext, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { RequestNotices } from "@/components/approvals/tool-call-view";
import { untrustedNodes } from "@/components/approvals/untrusted-text";
import {
  StatusPill,
  ToolFieldList,
  useFocusAfterDecision,
  useNow,
  WorkspaceBadge,
} from "@/components/chat/agent-card";
import {
  browserLanguage,
  ConnectCard,
  connectKindLabelOf,
  connectLanguageOf,
  connectLeadOf,
  connectPillOf,
} from "@/components/chat/connect-card";
import { ACTION, BODY, copyNodes, FOOTER, HINT } from "@/components/chat/connect-parts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { isApiError } from "@/lib/api";
import { useApproval, useDecideApproval } from "@/lib/approval-queries";
import { showQuestion } from "@/lib/open-questions";
import { cn } from "@/lib/utils";
import { useConnectorCalls, useWorkConnectCard } from "@/lib/work-connector-queries";
import { RUNTIMES, RuntimeLogo } from "./meta";

/**
 * Phase 07.42-16 (ADR-0117 §2, §3, §6; 07.41-UI-SPEC "Work Zone rendering"): how a session shows that its runtime used a
 * connected service, asks a person before it does, and shows the connect card it asked for. Every word comes from `CONNECT_COPY` in the reader's language.
 * Names of services, actions and accounts come from outside, so they are text only (`untrustedNodes`): never Markdown,
 * HTML or a link. What a call sent or got back never appears in a row.
 */

/** Who wrote the prompt a call belongs to: a bot's prompts are its sponsor's. */
export interface CallAuthor {
  id: string;
  name: string;
}

/** What the rows of a timeline need from the session around them (07.42-17). */
export const ConnectorPlaces = createContext<{
  /** The call the banner asks about: its row only says whose turn it is. */
  inBanner: string | null;
  /** A row got its height, which it only has once this viewer's own read of it arrived. */
  onGrow: () => void;
}>({ inBanner: null, onGrow: () => undefined });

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

/** A program's name for a tool: one word, or several joined the way programs join them. */
const PROGRAM_NAME = /^[A-Za-z0-9]+(?:[_.-][A-Za-z0-9]+)*$/;

/** What the call does, in words: many services only publish `create_ticket`. Everything else is shown as it came. */
export function actionWords(action: string): string {
  if (!PROGRAM_NAME.test(action)) return action;
  const words = action
    .replace(/[_.-]/g, " ")
    .replace(
      /([a-z0-9])([A-Z])(?=[a-z])/g,
      (_, end: string, start: string) => `${end} ${start.toLowerCase()}`,
    );
  return words.charAt(0).toUpperCase() + words.slice(1);
}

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
  children,
}: Omit<CallProps, "runtime"> & {
  call: WorkConnectorCallView;
  /** A line of its own under the call. */
  children?: ReactNode;
}) {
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
            <> · {untrustedNodes(actionWords(call.action))}</>
          ) : null}
          {account ? <> · {accountNodes(language, account, author, "work_call_account")}</> : null}
          <span className="sr-only"> {connectText(language, `work_state_${call.state}`)}</span>
        </p>
        <StateIcon state={call.state} />
      </div>
      {children ? <p className={cn(HINT, "ml-5.5 [overflow-wrap:anywhere]")}>{children}</p> : null}
      {ending ? (
        <p data-testid="connector-ending" className={cn(HINT, "ml-5.5 [overflow-wrap:anywhere]")}>
          {ending}
        </p>
      ) : null}
    </div>
  );
}

/** The call as it stands with an answer that is already known, before the call itself moved on. */
function answered(
  call: WorkConnectorCallView,
  approval: ApprovalDetail | undefined,
  now: number,
): WorkConnectorCallView {
  if (call.state !== "awaiting_approval" || !approval) return call;
  const ended = (refusalCode: WorkConnectorCallCode) => ({ ...call, state: "refused" as const, refusalCode });
  switch (approval.status) {
    case "pending":
      return Date.parse(approval.expiresAt) <= now ? ended("approval_expired") : call;
    case "approved":
    case "applied":
      return { ...call, state: "running" };
    case "denied":
      return ended("approval_denied");
    case "expired":
      return ended("approval_expired");
    // Its turn ended while it waited.
    case "failed":
      return ended("unavailable");
  }
}

/** A call's approval as this viewer may see it. The server alone says who may answer (`viewerCan`). */
function useCallApproval(call: WorkConnectorCallView) {
  const query = useApproval(call.approvalId);
  const { data } = query;
  const now = useNow(data?.status === "pending" ? data.expiresAt : null);
  const shown = answered(call, data, now);
  const waits = shown.state === "awaiting_approval";
  const allowed = data?.status === "approved" || data?.status === "applied";
  return {
    query,
    shown,
    waits,
    decidable: waits && data?.viewerCan.includes("decide") === true,
    allowedBy: allowed ? (data.decidedBy?.displayName ?? null) : null,
  };
}
type CallApproval = ReturnType<typeof useCallApproval>;

/** Who a call waits for, for everybody who cannot answer it. */
function WaitingFor({ author, viewerId }: Omit<CallProps, "runtime">) {
  const language = browserLanguage();
  return viewerId === author.id
    ? copyNodes(language, "work_waiting_someone")
    : copyNodes(language, "pill_idle_reader", { name: author.name });
}

/** The server's own lines that the question already says, and the two that name a person. */
const SAID: ReadonlySet<string> = new Set(["Service", "Action", "Account", "Effect"]);
const PEOPLE = { "Prompt by": "work_written_by", "Asked by": "work_asked_by" } as const;

/**
 * What there is to read before answering. The server alone says which fields will be sent (`sent.from`): the runtime
 * chose their names, so one called "Asked by" is still something that goes out. Without that mark every line counts as
 * sent. Null when the request came without anything to read.
 */
function detailsOf(language: ConnectLanguage, view: ApprovalDetail["view"]) {
  if (view.type !== "fields" || (!view.sent && view.fields.length === 0)) return null;
  const { sent } = view;
  const from = sent?.from ?? 0;
  const people: ApprovalField[] = view.fields
    .slice(0, from)
    .filter((field) => !SAID.has(field.label))
    .map((field) =>
      Object.hasOwn(PEOPLE, field.label)
        ? { ...field, label: connectText(language, PEOPLE[field.label as keyof typeof PEOPLE]) }
        : field,
    );
  return {
    people,
    fields: view.fields.slice(from),
    full: sent?.cut ? sent.json : null,
    notices: sent?.notices ?? { hiddenCharacters: false, maskedSecret: false },
    /** The fields show all of it as it is, so the answer does not have to wait until they were opened. */
    asShown: sentAsShown(sent),
  };
}
type RequestDetails = NonNullable<ReturnType<typeof detailsOf>>;
const isEmpty = ({ people, fields, full }: RequestDetails) =>
  people.length === 0 && fields.length === 0 && full === null;

const TenMinutes = ({ language }: { language: ConnectLanguage }) => (
  <p className={cn(HINT, "min-w-0")}>{connectText(language, "work_ten_minutes")}</p>
);

function Details({
  language,
  service,
  details,
  open,
  onOpen,
  fit,
}: {
  language: ConnectLanguage;
  service: string;
  details: RequestDetails;
  open: boolean;
  onOpen: (open: boolean) => void;
  fit: boolean;
}) {
  const id = useId();
  if (isEmpty(details)) return <TenMinutes language={language} />;
  return (
    <div className="grid min-w-0 gap-1.5">
      {details.full === null ? null : (
        <p data-testid="connector-shortened" className={BODY}>
          {connectText(language, "work_shortened")}
        </p>
      )}
      <RequestNotices
        notices={details.notices}
        words={{
          hiddenCharacters: connectText(language, "work_hidden_characters"),
          maskedSecret: connectText(language, "work_masked_secret"),
        }}
      />
      <div className="flex min-w-0 shrink-0 items-center justify-between gap-3">
        <Button
          type="button"
          variant="link"
          size="sm"
          data-testid="connector-details-toggle"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => onOpen(!open)}
          className="h-auto w-fit shrink-0 px-0 has-[>svg]:px-0 max-lg:min-h-11"
        >
          {connectText(language, "work_see_details")}
          <ChevronDown
            aria-hidden
            className={cn("transition-transform motion-reduce:transition-none", open && "rotate-180")}
          />
        </Button>
        <TenMinutes language={language} />
      </div>
      {open ? (
        // The banner scrolls the heading and request together. A timeline row only scrolls its details.
        <div
          id={id}
          data-testid="connector-details"
          role="region"
          aria-label={connectText(language, "work_will_receive", { service })}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls must be reachable by keyboard
          tabIndex={0}
          className={cn(
            "@container grid min-w-0 gap-2.5 rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40",
            !fit && "scrollbar-thin max-h-[45dvh] overflow-y-auto",
          )}
        >
          {details.people.length > 0 ? <ToolFieldList fields={details.people} section="value" /> : null}
          {details.fields.length > 0 || details.full ? (
            <p className="font-medium text-[13px] leading-5 [overflow-wrap:anywhere]">
              {copyNodes(language, "work_will_receive", { service })}
            </p>
          ) : null}
          {details.fields.length > 0 ? (
            <ToolFieldList fields={details.fields} section="value" clamp={false} />
          ) : null}
          {details.full ? (
            <div data-testid="connector-full" className="grid min-w-0 gap-1">
              <p className={HINT}>{connectText(language, "work_in_full")}</p>
              <pre className="min-w-0 whitespace-pre-wrap rounded-lg bg-muted/50 px-3 py-2 font-mono text-xs leading-5 [overflow-wrap:anywhere]">
                {untrustedNodes(details.full)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

interface QuestionProps extends CallProps {
  call: WorkConnectorCallView;
  /** Starts with the details open or closed, whatever the call is (tests). */
  defaultDetailsOpen?: boolean;
}

/**
 * "Claude Code wants to use Zendesk": what it would do, whether that changes something, with whose account, and Allow or
 * Don't allow for whoever may answer. One tap is one decision, bound to the action on screen by its hash.
 */
function Question({
  call,
  runtime,
  author,
  viewerId,
  defaultDetailsOpen,
  approval: { query, decidable },
  titleId,
  more = 0,
  fit = false,
  onAnswer,
  onAnswered,
}: QuestionProps & {
  approval: CallApproval;
  titleId: string;
  /** The place decides the height, and what will be sent scrolls in what the answers leave. */
  fit?: boolean;
  /** Calls that wait behind this one. */
  more?: number;
  onAnswer?: () => void;
  onAnswered?: (() => void) | undefined;
}) {
  const language = browserLanguage();
  const decide = useDecideApproval();
  const sending = useRef(false);
  const isAuthor = viewerId === author.id;
  const service = serviceOf(language, call);
  const account = accountOf(call, isAuthor);
  const accountId = `${titleId}-account`;
  const lost = isAuthor && query.isError && !query.data && !isApiError(query.error, 404);
  const loading = isAuthor && query.isPending;
  const busy = decide.isPending || decide.isSuccess;
  const outcome = decide.variables?.outcome;
  const details = decidable && query.data ? detailsOf(language, query.data.view) : null;
  // What a change would send is on screen from the start. Afterwards the person says.
  const [chosen, setChosen] = useState(defaultDetailsOpen);
  const open =
    chosen ?? (call.readOnly !== true && !!details && (details.fields.length > 0 || details.full !== null));
  // Nobody allows what they could not read: what the fields do not show as it is has to be open first.
  const readable = details !== null && (details.asShown || open);
  const firstId = `${titleId}-first`;

  const onPage = decidable ? call.approvalId : null;
  useEffect(() => (onPage === null ? undefined : showQuestion(onPage)), [onPage]);

  function answer(next: "approved" | "denied") {
    if (sending.current || !decidable || !query.data) return;
    if (next === "approved" && !readable) return;
    sending.current = true;
    onAnswer?.();
    decide.mutate(
      { id: query.data.id, outcome: next, actionHash: query.data.actionHash },
      {
        onSuccess: () => onAnswered?.(),
        onError: () => {
          sending.current = false;
        },
      },
    );
  }

  return (
    <>
      <div className={fit ? "scrollbar-thin min-h-0 overflow-y-auto" : undefined}>
        <div className="flex items-start gap-3 bg-warning/10 px-3.5 py-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-warning/20 text-warning">
            <ShieldAlert aria-hidden className="size-4.5" />
          </span>
          <div className="grid min-w-0 flex-1 gap-0.5 [overflow-wrap:anywhere]">
            <p id={titleId} className="font-medium text-sm">
              {copyNodes(language, "work_wants_to_use", { runtime: RUNTIMES[runtime].label, service })}
            </p>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              {call.action !== null ? (
                <p className={cn(BODY, "min-w-0")}>{untrustedNodes(actionWords(call.action))}</p>
              ) : null}
              {call.readOnly === false ? (
                <Badge variant="warning">{connectText(language, "work_changes_data")}</Badge>
              ) : null}
            </div>
            {account ? (
              <p id={accountId} className={HINT}>
                {accountNodes(language, account, author, "work_account")}
              </p>
            ) : null}
            {more > 0 ? (
              <p className={HINT}>{copyNodes(language, "work_more_waiting", { n: more })}</p>
            ) : null}
          </div>
        </div>
        {decidable && query.data ? (
          <div className="grid min-w-0 gap-1.5 px-3.5 py-2.5">
            {details ? (
              <Details
                language={language}
                service={service}
                details={details}
                open={open}
                onOpen={setChosen}
                fit={fit}
              />
            ) : (
              <TenMinutes language={language} />
            )}
            {readable ? null : (
              <p id={firstId} data-testid="connector-open-first" className={BODY}>
                {connectText(language, details ? "work_open_first" : "work_load_failed")}
              </p>
            )}
            {decide.isError ? (
              <p role="alert" data-testid="connector-answer-failed" className={BODY}>
                {connectText(language, "work_answer_failed")}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      {decidable || loading ? (
        <div className={cn(FOOTER, "shrink-0")} aria-busy={busy || loading || undefined}>
          {/* Two short answers fit side by side on a phone, and leave the room to what will be sent. */}
          <div className="grid min-w-0 flex-1 grid-cols-2 gap-2 sm:flex sm:justify-end">
            {(
              [
                ["denied", "outline", "connector-deny", "work_dont_allow"],
                ["approved", "default", "connector-allow", "work_allow"],
              ] as const
            ).map(([next, variant, testId, label]) => (
              <Button
                key={next}
                type="button"
                variant={variant}
                data-testid={testId}
                disabled={!decidable || busy || (next === "approved" && !readable)}
                aria-describedby={cn(
                  titleId,
                  account && accountId,
                  decidable && next === "approved" && !readable && firstId,
                )}
                onClick={() => answer(next)}
                className={ACTION}
              >
                {busy && outcome === next ? <Spinner className="motion-reduce:animate-none" /> : null}
                {connectText(language, label)}
              </Button>
            ))}
          </div>
        </div>
      ) : lost ? (
        <div className={FOOTER}>
          <p className={cn(BODY, "min-w-0 flex-1")}>{connectText(language, "work_load_failed")}</p>
          <Button
            type="button"
            variant="outline"
            data-testid="connector-reload"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
            className={ACTION}
          >
            {connectText(language, "try_again")}
          </Button>
        </div>
      ) : (
        <p data-testid="connector-waiting" className={cn(BODY, "border-t px-3.5 py-3 text-muted-foreground")}>
          <WaitingFor author={author} viewerId={viewerId} />
        </p>
      )}
    </>
  );
}

const FRAME = "overflow-hidden rounded-xl border border-warning/50 bg-card";

/**
 * A call that asked a person, at its place in the timeline: the question while it waits, then the call with who allowed
 * it or why nothing was sent. `inBanner`: the banner asks about this very call, so the row only says whose turn it is.
 */
export function ConnectorApprovalRow({
  inBanner = false,
  ...props
}: QuestionProps & {
  inBanner?: boolean;
}) {
  const { call, author, viewerId } = props;
  const language = browserLanguage();
  const titleId = useId();
  const approval = useCallApproval(call);
  const { shown, waits, decidable, allowedBy } = approval;
  const { ref, arm } = useFocusAfterDecision(!waits);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      data-testid="connector-approval"
      data-call-id={call.callId}
      className="min-w-0 rounded-xl outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
    >
      {waits && !inBanner ? (
        <section aria-labelledby={titleId} className={FRAME}>
          <Question {...props} approval={approval} titleId={titleId} onAnswer={arm} />
        </section>
      ) : (
        <ConnectorCallRow call={shown} author={author} viewerId={viewerId}>
          {waits ? (
            decidable ? (
              connectText(language, "pill_idle")
            ) : (
              <WaitingFor author={author} viewerId={viewerId} />
            )
          ) : allowedBy !== null ? (
            copyNodes(language, "work_allowed_by", { name: allowedBy })
          ) : null}
        </ConnectorCallRow>
      )}
    </div>
  );
}

/**
 * The oldest call that waits, above the composer. Nothing once it was answered. `onAnswered`: this viewer answered, so
 * the button that had the focus is about to go.
 */
export function ConnectorApprovalBanner({
  pendingCount = 1,
  onAnswered,
  ...props
}: QuestionProps & { pendingCount?: number; onAnswered?: () => void }) {
  const titleId = useId();
  const approval = useCallApproval(props.call);
  if (!approval.waits) return null;
  const language = browserLanguage();
  return (
    <div
      data-testid="connector-approval-banner"
      className={cn(
        "mx-auto flex max-h-[55dvh] w-full max-w-3xl flex-col px-4 sm:px-6",
        // Its own height, down to where the answers and one line of the request still show.
        approval.decidable && "min-h-52",
      )}
    >
      <section
        aria-labelledby={titleId}
        className={cn(FRAME, "flex min-h-0 flex-col shadow-lg shadow-warning/5")}
      >
        {approval.decidable ? (
          <p role="alert" className="sr-only">
            {connectText(language, "work_wants_to_use", {
              runtime: RUNTIMES[props.runtime].label,
              service: serviceOf(language, props.call),
            })}
          </p>
        ) : null}
        <Question
          {...props}
          approval={approval}
          titleId={titleId}
          fit
          more={pendingCount - 1}
          onAnswered={onAnswered}
        />
      </section>
    </div>
  );
}

/** One call of the timeline by its id: the viewer's own reading of it, and nothing before that is there. */
export function ConnectorCallItem({
  sessionId,
  promptId,
  callId,
  inBanner = false,
  poll = false,
  ...who
}: CallProps & {
  sessionId: string;
  promptId: string;
  callId: string;
  inBanner?: boolean;
  /** Away from the session's own page, where no event says that the call moved on. */
  poll?: boolean;
}) {
  const call = useConnectorCalls(sessionId, promptId, { poll }).data?.find((c) => c.callId === callId);
  if (!call) return null;
  return call.approvalId ? (
    <ConnectorApprovalRow call={call} inBanner={inBanner} {...who} />
  ) : (
    <ConnectorCallRow call={call} {...who} />
  );
}

/** The banner's call by its id, like `ConnectorCallItem`. Nothing until this viewer's own reading of it is there. */
export function ConnectorCallBanner({
  sessionId,
  promptId,
  callId,
  ...props
}: CallProps & {
  sessionId: string;
  promptId: string;
  callId: string;
  pendingCount: number;
  onAnswered: () => void;
}) {
  const call = useConnectorCalls(sessionId, promptId).data?.find((c) => c.callId === callId);
  return call?.approvalId ? <ConnectorApprovalBanner call={call} {...props} /> : null;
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
          <h2 id={`${id}-title`} data-testid="connect-card-title" tabIndex={-1} className="sr-only">
            {connectLeadOf(view)}
          </h2>
        </div>
        <ConnectCard host={{ requestId }} view={view} now={now} />
      </article>
    </div>
  );
}
