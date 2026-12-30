/**
 * Fake Agent Channel API v1 server (tests + local/container smoke runs), speaking the canonical
 * contract (`01-AGENT-CHANNEL-API.md`, `packages/contracts/src/agent-channel.ts`).
 *
 * Self-contained on purpose (only `ws` + node builtins, type-only imports) so it also runs with
 * plain `node` type stripping: `node apps/openclaw-channel/src/testing/run-fake-api.ts`.
 *
 *   GET  /agent-channel/v1/cell
 *   GET  /agent-channel/v1/ws            client {op:"sub", topic, afterSeq?} → {op:"ev"|"subscribed"|"err"|"pong"}
 *   POST /agent-channel/v1/messages      idempotent on agentId + idempotencyKey
 *   POST /agent-channel/v1/typing
 *   POST /agent-channel/v1/agents/:id/status
 *   POST /agent-channel/v1/runtime         records the report (`runtimeReports`)
 *   POST /agent-channel/v1/provider-auth  (status per report: `authResponder`, default 200)
 *   POST /agent-channel/v1/tool-calls     records the full body and allows (denies tools listed in `denyTools`); a tool
 *                                          set through POST /__test/tool-approval {tool, reply, waitingFor?, requesterName?}
 *                                          (`toolApprovals`) answers that reply instead: "allow" / "grant" allow it, any
 *                                          other reply is the refusal code, with `approval` {id, created, waitingFor,
 *                                          requesterName} for approval_required / approval_pending (07.5-04). The same
 *                                          control refuses /connectors/call for the logical tool `<connector>__<tool>`
 *                                          and /http-requests for `ocw_http_request` (409, `details.approval` likewise)
 *   POST /agent-channel/v1/tool-calls/:id/result  records the outcome
 *   POST /agent-channel/v1/memories       records the note (dedupes exact text per event's bot; 409 for
 *                                          events listed in `refuseMemoryEvents`)
 *   POST /agent-channel/v1/memory/list    no scope → `memoryScopes`; a scope → its files in `memoryFileStore` (under `folder`)
 *   POST /agent-channel/v1/memory/read    a file of `memoryFileStore` by scope alias / id and path (case-insensitive), else
 *                                          `{refused:"not_found"}`
 *   POST /agent-channel/v1/memory/write   personal / agent only (`own_scope_only`); append creates or appends, replace needs
 *                                          the current version (`version_conflict`); answers `{fileId, version}`
 *   POST /agent-channel/v1/memory/propose `secret_detected` for an `sk-…` key, else `{approvalId, findings (emails),
 *                                          readerCount: memoryReaderCount}`; nothing is written (a person approves). For a
 *                                          published turn, like the real API, the proposal also posts one platform-owned
 *                                          approval card answering the turn's message (`approvalCards`)
 *                                          All /memory routes: `memoryRefusals` forces a refusal per event; strict bodies
 *                                          (an unknown key is 400 bad_request, like the contract); every call in `memoryCalls`;
 *                                          a turn ended with `endTurn` (its human no longer reads the conversation) is
 *                                          403 `no_trigger` on every /memory route (`memoryNoTriggers`), like the real API
 *   POST /agent-channel/v1/cards          records the card (`cards`; idempotent on agentId + idempotencyKey, version 1)
 *   PATCH /agent-channel/v1/cards/:id     posting agent only (403), expectedVersion must match (409
 *                                          card_version_conflict); records the patch (`cardPatches`)
 *   POST /agent-channel/v1/board/read     a fixed two-column board (Backlog, In progress); the turn's card when the
 *                                          event's `threadRootId` names a stored board card (`boardTurnCards`), else null
 *   POST /agent-channel/v1/board/cards    records the card (`boardCards`; idempotent on agentId + idempotencyKey, 201
 *                                          then 200, version 1, the first column by default)
 *   PATCH /agent-channel/v1/board/cards/:id  move / waiting state of a stored board card (409
 *                                          board_card_version_conflict with the current card in details.card, 403
 *                                          not_author on any text key)
 *   POST /agent-channel/v1/connectors/list  records the body (`connectorLists`) and answers one connected connector
 *                                          (`m1a2b3c4d` "Smoke CRM", tool whoami) and one key (`k_abcdefgh23`)
 *   POST /agent-channel/v1/connectors/call  records the body (`connectorCalls`) and answers `{content: "whoami: sub_smoke"}`
 *   POST /agent-channel/v1/http-requests    records the body (`httpRequests`) and answers `HTTP 200 {"login":"smoke"}`
 *                                          All three: 400 for any key beyond the contract's (never a user id); the
 *                                          `connectorControl` knobs (POST /__test/connectors {slowMs?, refusal?, result?})
 *                                          delay the call, refuse the call and the request with an AgentChannelToolRefusal
 *                                          code (404 unknown_turn, 502 upstream_error / egress_refused / timeout, 409
 *                                          otherwise; the error body carries FAKE_ERROR_CANARY, which must never reach the
 *                                          model) or replace the call's content. The upstream credential the real API
 *                                          would use (`connectorToken`) never leaves the fake: not in /cell, not in an
 *                                          answer.
 *   POST /agent-channel/v1/work-zone/projects   records the body (`workZone.projectLists`) and answers `workZone.projects`
 *                                          (default: billing-api on MacBook Pro, online, Claude Code ready)
 *   POST /agent-channel/v1/work-zone/proposals  records the body (`workZone.proposals`) and answers `{approvalId, created}`
 *                                          (the same approval for the same event, project, device, prompt and runtime,
 *                                          `created: false` then), or 200 `{refused: workZone.refused}`; 404 unknown_turn
 *                                          when that is the refusal, like the real API. Both: 400 for any key beyond the
 *                                          contract's (a mode, a model, a user id). POST /__test/work-zone
 *                                          {refused?, projects?} sets the knobs ({} resets them)
 *   POST /agent-channel/v1/automations/propose  (07.6) records the body (`automations.proposals`) and answers
 *                                          `{ok: true, approvalId, sentence}`; POST /agent-channel/v1/records/update
 *                                          records the body (`automations.recordUpdates`) and answers `{ok: true, code:
 *                                          null, sentence}`. Both: 400 for any key beyond the contract's. POST
 *                                          /__test/automations {propose?, record?: {status, code, sentence}} makes the
 *                                          route refuse with that status and `{ok: false, code, sentence}` ({} resets)
 *   POST /agent-channel/v1/sandbox/{exec,process,read,write,list,delete,share,import}  (07.8) records every body
 *                                          (`sandbox.calls`, refused ones included) and answers a canned result per
 *                                          route (exec `exited 0` with stdout `hi`); 400 for any key beyond the contract's
 *                                          (never a user id, a command string or a token). POST /__test/sandbox
 *                                          {exec?, results?, refusal?} replaces the knobs ({} resets them): `exec` the
 *                                          exec answer, `results` per route, `refusal` a `SandboxRefusal` code every
 *                                          sandbox route answers with its contract status (the body carries
 *                                          FAKE_ERROR_CANARY, which must never reach the model)
 *   POST /agent-channel/v1/browser/{open,snapshot,act,screenshot,wait,signin,close}  (07.8) records every body
 *                                          (`browser.calls`) and answers a canned result per route: open/snapshot on
 *                                          panel.example.test, whose snapshot reads the password `[redacted]` and also
 *                                          carries FAKE_PASSWORD_SENTINEL in `unredactedValue`, a field outside the
 *                                          contract the plugin must never render; screenshot a masked 8×8 JPEG. 400 for
 *                                          any key beyond the contract's (a selector, a script, a cookie). POST
 *                                          /__test/browser {results?, refusal?} replaces the knobs ({} resets them)
 *   POST /agent-channel/v1/attachments/read  (07.15) records every body (`attachments.calls`, refused ones included) and
 *                                          answers `attachments.results[attachmentId]`, else 200 `{kind: "refused", code:
 *                                          "not_found", sentence}`; 400 for any key beyond the contract's (a conversation, a
 *                                          user, a URL). POST /__test/attachments {results?, noTrigger?} replaces the knobs
 *                                          ({} resets them): `results` per attachment id (a text, image or refused answer),
 *                                          `noTrigger` makes every read answer 403 `no_trigger` (the body carries
 *                                          FAKE_ERROR_CANARY, which must never reach the model)
 *   POST /agent-channel/v1/work-sessions/start  (07.16) records every body (`workSessions.starts`, refused ones
 *                                          included) and answers `workSessions.answers.start`, else a `started` answer for
 *                                          FAKE_WORK_SESSION in billing-api, card FAKE_WORK_SESSION_CARD (the model and
 *                                          mode asked, else none and `default`). POST /agent-channel/v1/work-sessions/{prompt,read,stop} likewise
 *                                          (`prompts`, `reads`, `stops`; default: queued at position 1, an empty read of the
 *                                          session at cursor 0, stopped). 07.17.1.1: POST /agent-channel/v1/work-sessions/{upload,download}
 *                                          likewise (`uploads`, `downloads`; knobs `answers.upload` / `answers.download`;
 *                                          default: `uploaded` at the asked path, 1 536 bytes, and `downloaded` as
 *                                          FAKE_DOWNLOADED_ATTACHMENT, README.md, 64 bytes, text/markdown). All six: 400 for any key beyond the contract's (a device, a user, an audience,
 *                                          a worktree, a URL), 404 `unknown_turn` for a turn ended with `endTurn`. The
 *                                          `workSessions.status` knob makes every route answer that status with an error
 *                                          body carrying FAKE_ERROR_CANARY. POST /__test/work-sessions {answers?, status?}
 *                                          replaces the knobs ({} resets them; the records stay)
 *   POST /agent-channel/v1/conversations/open  (07.17) records every body (`conversationOpens`, refused ones included)
 *                                          and answers `conversationOpen.answer`, else every item opened in
 *                                          FAKE_OPENED_CONVERSATION with the root FAKE_OPENED_ROOTS[i] of its index (10 and
 *                                          100 minus the items left); 400 for any key beyond the contract's (a conversation,
 *                                          a column, a run), 404 `unknown_turn` for a turn ended with `endTurn`. POST
 *                                          /__test/conversations {answer?, status?} replaces the knobs ({} resets them;
 *                                          the records stay); `status` makes the route answer that status with an error
 *                                          body carrying FAKE_ERROR_CANARY
 *   POST /agent-channel/v1/chats/open     (07.23) records every body (`chatOpens`, refused ones included) and answers
 *                                          `chatOpen.answer`, else `{ok: true, conversationId: FAKE_OPENED_CHAT,
 *                                          created: true}`; 400 for any key beyond the contract's (a person, a
 *                                          conversation), 404 `unknown_turn` for a turn ended with `endTurn`. POST
 *                                          /__test/chats {answer?, status?} replaces the knobs ({} resets them; the
 *                                          records stay); `status` makes the route answer that status with an error
 *                                          body carrying FAKE_ERROR_CANARY
 *   POST /agent-channel/v1/questions      (07.24) records every body (`questions`, refused ones included) and answers
 *                                          `question.answer`, else `{ok: true, questionId: FAKE_QUESTION_ID,
 *                                          cardMessageId: FAKE_QUESTION_CARD}`; 400 for any key beyond the contract's (a
 *                                          person, a conversation), 404 `unknown_turn` for a turn ended with `endTurn`.
 *                                          POST /__test/questions {answer?, status?} replaces the knobs ({} resets them)
 *   POST /agent-channel/v1/notices        (07.24) records every body (`notices`, refused ones included) and answers
 *                                          `notice.answer`, else `{ok: true, noticeId: FAKE_NOTICE_ID, delivered:
 *                                          true}`; 400 for any key beyond the contract's (an owner, a title, a kind), 404
 *                                          `unknown_turn` for an ended turn. POST /__test/notices {answer?, status?}
 *                                          replaces the knobs ({} resets them); `status` (both routes) makes the route
 *                                          answer that status with an error body carrying FAKE_ERROR_CANARY
 *   POST /agent-channel/v1/files/send     (07.25) records every body (`fileSends`, refused ones included) and answers
 *                                          `fileSend.answer`, else `{ok: true, attachmentId: FAKE_FILE_SEND_ID, name,
 *                                          size: <UTF-8 bytes of content>}`; 400 for any key beyond the contract's (a
 *                                          conversation, a message, a content type) or a non-string name or content,
 *                                          404 `unknown_turn` for an ended turn. POST /__test/file-sends {answer?,
 *                                          status?} replaces the knobs ({} resets them); `status` makes the route answer
 *                                          that status with an error body carrying FAKE_ERROR_CANARY
 *   POST /agent-channel/v1/reminders{,/list,/cancel}  (07.24) records every body (`reminderCreates`, `reminderLists`,
 *                                          `reminderCancels`, refused ones included) and answers `reminders.answers[route]`,
 *                                          else create `{ok: true, status: "created", automationId: FAKE_REMINDER_ID}` for
 *                                          a notice and `{ok: true, status: "proposed", approvalId:
 *                                          FAKE_REMINDER_APPROVAL_ID}` for an agent run (the real API decides that, never
 *                                          the plugin), list `{ok: true, items: []}` and cancel `{ok: true}`; 400 for any
 *                                          key beyond the contract's (a person, a conversation, a model), 404
 *                                          `unknown_turn` for an ended turn. POST /__test/reminders {answers?, status?}
 *                                          replaces the knobs ({} resets them); `status` makes every reminder route answer
 *                                          that status with an error body carrying FAKE_ERROR_CANARY
 *   POST /agent-channel/v1/tasks/{start,continue,finish}  (07.17.1.1.2) records every body (`taskCalls`, `{route,
 *                                          body}`, refused ones included) and answers `tasks.answers[route]`, else start
 *                                          `{ok: true, taskId: FAKE_TASK_ID, maxTurns: 40, deadlineAt}`, continue `{ok:
 *                                          true, next: "after_turn", at: null, turnsLeft: 39, quiet: true}` and finish
 *                                          `{ok: true, status: "done"}`; 400 for any key beyond the contract's (a user, a
 *                                          conversation, a task, a budget), 404 `unknown_turn` for a turn ended with
 *                                          `endTurn`. POST /__test/tasks {answers?, status?} replaces the knobs ({}
 *                                          resets them; the records stay); `status` makes every route answer that status
 *                                          with an error body carrying FAKE_ERROR_CANARY
 *   POST /agent-channel/v1/mcp/probe-results  records the probe report (`mcpProbes`)
 *   POST /agent-channel/v1/runtime-heal  (07.13.1.1.1 D-03) validates the body with the plugin's mirror
 *                                          (`AgentChannelRuntimeHealReport`; 400 when it does not parse) and records every
 *                                          accepted report (`runtimeHeal`), 204
 *   POST /agent-channel/v1/pool-health   (07.13.1.1.1) validates the body with the plugin's mirror
 *                                          (`AgentChannelPoolHealthReport`; 400 when it does not parse) and records every
 *                                          accepted report (`poolHealth`), Claude token health and ChatGPT keep-alive alike
 *   POST /agent-channel/v1/chat-titles/:requestId/result  (ADR-0156) validates and records the answer (`chatTitles`)
 *   POST /agent-channel/v1/plugins/report     records the report (`pluginReports`) and moves the row's status
 *   POST /agent-channel/v1/plugins/verify-install  approves only a row `installing` with the same package, version
 *                                          and sha256 (`verifyCalls`); like the real API, the install gate's authority
 *   GET  /agent-channel/v1/plugins            the rows with a plugin id (boot allowlist)
 *   POST /agent-channel/v1/consultations  (07.7) records every body (`consultations`, refused ones included) and answers
 *                                          `{ok: true, chainId, hopId, questionMessageId, sentence}` (the same hop for the
 *                                          same idempotency key); 400 for any key beyond the contract's (a conversation, a
 *                                          human, a chain). POST /__test/consult-outcome {status, body} makes it answer
 *                                          that status and body instead ({} resets)
 *   POST /agent-channel/v1/turns/:eventId/done  (07.7) records `{eventId, agentId, outcome, status}` (`turnsDone`, every
 *                                          attempt) and answers 204; POST /__test/turn-done {status} makes every call
 *                                          answer that status with an error body carrying FAKE_ERROR_CANARY ({} resets)
 * Test-only controls under /__test/* (never part of the real API).
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";
import type {
  AgentChannelBoardCreateCard,
  AgentChannelBoardPatchCard,
  AgentChannelMcpProbeResult,
  AgentChannelMemorySave,
  AgentChannelPatchCard,
  AgentChannelPluginReport,
  AgentChannelPostCard,
  AgentChannelPostMessage,
  AgentChannelProviderAuthReport,
  AgentChannelRuntimeReport,
  AgentChannelStatusReport,
  AgentChannelToolCallRequest,
  AgentChannelToolCallResult,
  AgentChannelTyping,
  AgentChannelWorkZoneProjectsResponse,
  AgentMentionEvent,
  CellAgent,
  CellApprovedPlugin,
  CellConversations,
  CellMcpServer,
  CellProvider,
  CellSnapshot,
  CellSubscription,
} from "../agent-channel-protocol.js";
// A value import runs under plain `node` in the smoke (type stripping, no extension rewrite): hence `.ts`.
import {
  AgentChannelChatTitleResult,
  AgentChannelDelegate,
  AgentChannelMissionProgress,
  AgentChannelMissionPropose,
  AgentChannelPoolHealthReport,
  AgentChannelRuntimeHealReport,
  AgentChannelSubagentLaunch,
  AgentChannelSubagentList,
  AgentChannelSubagentResult,
  AgentChannelSubagentSend,
  AgentChannelSubagentStop,
} from "../agent-channel-protocol.ts";

export type StoredEvent = { seq: number; type: string; data: Record<string, unknown> };
export type StoredMessage = AgentChannelPostMessage & { messageId: string; receivedAt: number };
export type StatusReport = AgentChannelStatusReport & { agentId: string };
export type MentionInput = Omit<AgentMentionEvent, "seq" | "type" | "organizationId" | "cellId">;
export type StoredToolCall = AgentChannelToolCallRequest & { callId: string; allowed: boolean };
export type StoredToolResult = AgentChannelToolCallResult & { callId: string };
export type StoredMemory = AgentChannelMemorySave & { memoryId: string; created: boolean };
/** One file of the fake memory store (`scope` is "personal", "agent" or a scope id, as the tools send it). */
export type FakeMemoryFile = { scope: string; path: string; version: number; content: string; id?: string };
/** A scope as `POST /memory/list` lists it (contracts `MemoryScope`). */
export type FakeMemoryScope = { id: string; kind: string; label: string; viewerCan: string[] };
export type MemoryRoute = "list" | "read" | "write" | "propose";
export type StoredMemoryCall = { route: MemoryRoute; body: Record<string, unknown> };
/**
 * The platform-owned approval card a proposal posts in the turn's conversation (the real API composes it from the
 * `memory.write` kind, ADR-0023 decision 14): never through `POST /cards`, never editable by the agent.
 */
export type StoredApprovalCard = {
  approvalId: string;
  messageId: string;
  eventId: string;
  agentId: string;
  conversationId: string;
  threadRootId: string | null;
  inReplyToMessageId: string;
  platformOwned: true;
  card: {
    kind: "approval";
    title: string;
    status: "pending";
    fields: Array<{ label: string; value: string }>;
    actions: Array<{ kind: "open"; label: string; target: string }>;
    summary: string;
  };
};
export type StoredCard = AgentChannelPostCard & { messageId: string; version: number };
export type StoredCardPatch = AgentChannelPatchCard & { messageId: string; status: number };
export type StoredBoardCard = AgentChannelBoardCreateCard & {
  messageId: string;
  columnId: string;
  waitingOn: string;
  version: number;
};
export type StoredBoardPatch = AgentChannelBoardPatchCard & { messageId: string; status: number };
/** Every POST /connectors/call body, as received (never a user id: the API reads the turn's human). */
export type StoredConnectorCall = Record<string, unknown> & { receivedAt?: number; answeredAt?: number };
/**
 * 07.5-04: what the fake API answers a tool's calls (`POST /__test/tool-approval`). "allow" and "grant" (a used grant)
 * allow the call; any other reply is the refusal code.
 */
export type ToolApprovalControl = {
  reply:
    | "approval_required"
    | "approval_pending"
    | "approval_denied"
    | "approval_used"
    | "arguments_too_large"
    | "arguments_invalid"
    | "too_many_pending"
    | "policy_changed"
    | "grant"
    | "allow";
  waitingFor?: string;
  requesterName?: string;
};
/** Test knobs of the connector routes (`POST /__test/connectors` replaces them). */
export type ConnectorControl = { slowMs?: number; refusal?: string; result?: string };
/** The fake Work Zone: what the routes recorded and answer (07.5-10). */
export type FakeWorkZone = {
  /** Every POST /work-zone/projects body, in order. */
  projectLists: Array<Record<string, unknown>>;
  /** Every POST /work-zone/proposals body, in order (refused ones included). */
  proposals: Array<Record<string, unknown>>;
  /** What POST /work-zone/projects answers. */
  projects: AgentChannelWorkZoneProjectsResponse["projects"];
  /** When set, every proposal is refused with this code. */
  refused?: string;
};
export const FAKE_WORK_ZONE_PROJECT = "0199a6f0-0000-7000-8000-00000000b111";
export const FAKE_WORK_ZONE_DEVICE = "0199a6f0-0000-7000-8000-00000000d111";
const fakeWorkZoneProjects = (): AgentChannelWorkZoneProjectsResponse["projects"] => [
  {
    projectId: FAKE_WORK_ZONE_PROJECT,
    name: "billing-api",
    device: { id: FAKE_WORK_ZONE_DEVICE, name: "MacBook Pro", online: true },
    runtimes: [{ id: "claude-code", label: "Claude Code", available: true }],
  },
];
const WORK_ZONE_BODY_KEYS = {
  projects: ["eventId", "agentId"],
  proposals: ["eventId", "agentId", "projectId", "deviceId", "prompt", "runtime"],
} as const;
/** 07.6: the automation proposal and watched-record routes' records and knobs (`POST /__test/automations`). */
export type FakeAutomations = {
  /** Every POST /automations/propose body, in order (refused ones included). */
  proposals: Array<Record<string, unknown>>;
  /** Every POST /records/update body, in order (refused ones included). */
  recordUpdates: Array<Record<string, unknown>>;
  /** When set, every proposal is answered with this status and `{ok: false, code, sentence}`. */
  proposeRefusal?: { status: number; code: string; sentence: string };
  /** When set, every record update is answered with this status and `{ok: false, code, sentence}`. */
  recordRefusal?: { status: number; code: string; sentence: string };
};
/** 07.7: every POST /turns/:eventId/done attempt, with the status the fake API answered. */
export type StoredTurnDone = { eventId: string; agentId: unknown; outcome: unknown; status: number };
/** 07.7: the consult route's knob (`POST /__test/consult-outcome`): the status and body of every answer while set. */
export type ConsultOutcome = { status: number; body: Record<string, unknown> };
const CONSULT_KEYS = ["eventId", "agentId", "target", "question", "mode", "idempotencyKey"] as const;
const AUTOMATION_PROPOSE_KEYS = [
  "eventId",
  "agentId",
  "name",
  "instructions",
  "schedule",
  "target",
  "maxRunsPerDay",
  "watch",
] as const;
const PULSE_REPORT_KEYS: readonly string[] = [
  "eventId",
  "agentId",
  "message",
  "draft",
  "gaps",
  "about",
  "matters",
  "unwanted",
];
const WATCH_REPORT_KEYS: readonly string[] = ["eventId", "agentId", "items", "summary", "unavailable"];
const RECORD_UPDATE_KEYS = ["eventId", "agentId", "changes"] as const;
const refusalKnob = (v: unknown): FakeAutomations["proposeRefusal"] => {
  const r = v as { status?: unknown; code?: unknown; sentence?: unknown } | null;
  return r && typeof r.status === "number" && typeof r.code === "string" && typeof r.sentence === "string"
    ? { status: r.status, code: r.code, sentence: r.sentence }
    : undefined;
};
/** 07.8: the sandbox routes' records and knobs (`POST /__test/sandbox` replaces the knobs). */
export type FakeSandbox = {
  /** Every POST /sandbox/* body, in order (refused ones included). */
  calls: Array<{ route: string; body: Record<string, unknown> }>;
  /** What POST /sandbox/exec answers (default: exited 0, stdout `hi`). */
  exec?: Record<string, unknown>;
  /** Per route (`exec`, `read`, …): what it answers instead of the default. */
  results: Record<string, unknown>;
  /** When set, every sandbox route refuses with this code and its contract status. */
  refusal?: string;
};
/** The keys each sandbox body may carry (contracts `AgentChannelSandbox*`, strict objects). */
const SANDBOX_BODY_KEYS: Record<string, readonly string[]> = {
  exec: ["eventId", "agentId", "argv", "cwd", "timeoutSeconds", "background"],
  process: ["eventId", "agentId", "processId", "action"],
  read: ["eventId", "agentId", "path", "offset", "limit"],
  write: ["eventId", "agentId", "path", "content", "mode"],
  list: ["eventId", "agentId", "path"],
  delete: ["eventId", "agentId", "path", "recursive"],
  share: ["eventId", "agentId", "path"],
  import: ["eventId", "agentId", "attachmentId", "path"],
};
/** Contracts `SANDBOX_REFUSAL_STATUS` / `BROWSER_REFUSAL_STATUS` (403 for every other code). */
function confinedRefusalStatus(code: string): number {
  if (code === "not_found" || code === "no_context" || code === "screenshot_unavailable") return 404;
  if (code === "too_large") return 413;
  if (code === "invalid_path") return 422;
  if (code === "service_unavailable" || code === "timeout" || code === "update_pending") return 503;
  if (
    code.startsWith("approval_") ||
    [
      "too_many_pending",
      "policy_changed",
      "disk_full",
      "busy",
      "paused",
      "signin_pending",
      "element_gone",
      "version_conflict",
      "target_exists",
    ].includes(code)
  ) {
    return 409;
  }
  return 403;
}
const FAKE_FILE_TIME = "2026-10-15T09:00:00.000Z";
/** The default answer of each sandbox route for a valid body. */
function fakeSandboxResult(route: string, body: Record<string, unknown>): unknown {
  const path = typeof body.path === "string" ? body.path : "";
  switch (route) {
    case "exec":
      return { status: "exited", exitCode: 0, stdout: "hi\n", stderr: "", truncated: false, durationMs: 4 };
    case "process":
      return {
        status: "exited",
        exitCode: 0,
        stdout: "done\n",
        stderr: "",
        truncated: false,
        durationMs: 30_000,
      };
    case "read":
      return { path, content: "hello from the sandbox\n", encoding: "utf8", size: 23, truncated: false };
    case "write":
      return { path, size: new TextEncoder().encode(String(body.content ?? "")).length };
    case "list":
      return {
        path,
        entries: [
          {
            path: path ? `${path}/notes.txt` : "notes.txt",
            name: "notes.txt",
            kind: "file",
            size: 23,
            modifiedAt: FAKE_FILE_TIME,
            hidden: false,
          },
          {
            path: path ? `${path}/app` : "app",
            name: "app",
            kind: "dir",
            size: null,
            modifiedAt: FAKE_FILE_TIME,
            hidden: false,
          },
        ],
        more: 0,
      };
    case "delete":
      return { path, deleted: 1 };
    case "share":
      return { attachmentId: randomUUID(), name: path.split("/").at(-1) ?? path, size: 23 };
    default:
      return { path: path || "downloads/report.pdf", size: 1024 };
  }
}
/** 07.8: the browser routes' records and knobs (`POST /__test/browser` replaces the knobs). */
export type FakeBrowser = {
  /** Every POST /browser/* body, in order (refused ones included). */
  calls: Array<{ route: string; body: Record<string, unknown> }>;
  /** Per route (`open`, `snapshot`, …): what it answers instead of the default. */
  results: Record<string, unknown>;
  /** When set, every browser route refuses with this code and its contract status. */
  refusal?: string;
};
/** 07.15: the attachment read route's records and knobs (`POST /__test/attachments` replaces the knobs). */
export type FakeAttachments = {
  /** Every POST /attachments/read body, in order (refused ones included). */
  calls: Array<Record<string, unknown>>;
  /** Attachment id → what the route answers for it (default: refused `not_found`). */
  results: Record<string, unknown>;
  /** When true, every read answers 403 `no_trigger` (the turn ended). */
  noTrigger?: boolean;
};
/** 07.16: a bot's Work Zone session routes (`/work-sessions/<route>`). */
export type FakeWorkSessionRoute = "start" | "prompt" | "read" | "stop" | "upload" | "download";
/** 07.16: the bot Work Zone session routes' records and knobs (`POST /__test/work-sessions` replaces the knobs). */
export type FakeWorkSessions = {
  /** Every POST /work-sessions/start body, in order (refused ones included). */
  starts: Array<Record<string, unknown>>;
  /** Every POST /work-sessions/prompt body, in order. */
  prompts: Array<Record<string, unknown>>;
  /** Every POST /work-sessions/read body, in order. */
  reads: Array<Record<string, unknown>>;
  /** Every POST /work-sessions/stop body, in order. */
  stops: Array<Record<string, unknown>>;
  /** 07.17.1.1: every POST /work-sessions/upload body, in order. */
  uploads: Array<Record<string, unknown>>;
  /** 07.17.1.1: every POST /work-sessions/download body, in order. */
  downloads: Array<Record<string, unknown>>;
  /** What each route answers instead of its default. */
  answers: Partial<Record<FakeWorkSessionRoute, unknown>>;
  /** When set, every route answers this HTTP status with an error body (FAKE_ERROR_CANARY). */
  status?: number;
};
/** The session every default `started` answer names. */
export const FAKE_WORK_SESSION = "0199a6f0-0000-7000-8000-00000000e5f1";
/** The live card message every default `started` answer names (fixed, so a smoke's wake-up can reply to it). */
export const FAKE_WORK_SESSION_CARD = "0199a6f0-0000-7000-8000-00000000d0f6";
/** 07.17.1.1: the attachment every default `downloaded` answer names. */
export const FAKE_DOWNLOADED_ATTACHMENT = "0199a6f0-0000-7000-8000-00000000f0d1";
/** The keys each body may carry (contracts `AgentChannelWorkSession*`, strict objects) and the ones it needs. */
const WORK_SESSION_BODIES: Record<
  FakeWorkSessionRoute,
  { keys: readonly string[]; required: readonly string[] }
> = {
  start: {
    keys: [
      "eventId",
      "agentId",
      "projectId",
      "prompt",
      "model",
      "effort",
      "fastMode",
      "contextWindow",
      "permissionMode",
    ],
    required: ["projectId", "prompt"],
  },
  prompt: { keys: ["eventId", "agentId", "workSessionId", "prompt"], required: ["workSessionId", "prompt"] },
  read: { keys: ["eventId", "agentId", "workSessionId", "cursor"], required: ["workSessionId"] },
  stop: { keys: ["eventId", "agentId", "workSessionId"], required: ["workSessionId"] },
  upload: {
    keys: ["eventId", "agentId", "workSessionId", "attachmentId", "path", "overwrite"],
    required: ["workSessionId", "attachmentId", "path"],
  },
  download: { keys: ["eventId", "agentId", "workSessionId", "path"], required: ["workSessionId", "path"] },
};
const fakeWorkSessions = (): FakeWorkSessions => ({
  starts: [],
  prompts: [],
  reads: [],
  stops: [],
  uploads: [],
  downloads: [],
  answers: {},
});
/** The record list of each route. */
const WORK_SESSION_RECORDS = {
  start: "starts",
  prompt: "prompts",
  read: "reads",
  stop: "stops",
  upload: "uploads",
  download: "downloads",
} as const satisfies Record<FakeWorkSessionRoute, keyof FakeWorkSessions>;
/** A route's default answer (the real API's shapes, ids from the body). */
function fakeWorkSessionAnswer(route: FakeWorkSessionRoute, body: Record<string, unknown>): unknown {
  switch (route) {
    case "start":
      return {
        kind: "started",
        workSessionId: FAKE_WORK_SESSION,
        status: "provisioning",
        cardMessageId: FAKE_WORK_SESSION_CARD,
        model: typeof body.model === "string" ? body.model : null,
        mode: typeof body.permissionMode === "string" ? body.permissionMode : "default",
        projectName: "billing-api",
      };
    case "prompt":
      return {
        kind: "queued",
        workSessionId: body.workSessionId,
        promptId: randomUUID(),
        position: 1,
        status: "queued",
      };
    case "read":
      return {
        kind: "read",
        session: {
          id: body.workSessionId,
          status: "idle",
          runtime: "claude-code",
          model: null,
          mode: "default",
          worktree: true,
          title: "Work Zone session",
          projectName: "billing-api",
          updatedAt: new Date(0).toISOString(),
        },
        queue: { queued: 0, running: 0, completed: 1, failed: 0, cancelled: 0, mine: [] },
        output: { texts: [], truncated: false },
        tools: [],
        changes: null,
        approvals: [],
        deciders: [],
        error: null,
        cursor: typeof body.cursor === "number" ? body.cursor : 0,
      };
    case "stop":
      return { kind: "stopped", workSessionId: body.workSessionId };
    case "upload":
      return { kind: "uploaded", workSessionId: body.workSessionId, path: body.path, sizeBytes: 1536 };
    case "download":
      return {
        kind: "downloaded",
        workSessionId: body.workSessionId,
        attachmentId: FAKE_DOWNLOADED_ATTACHMENT,
        name: "README.md",
        sizeBytes: 64,
        contentType: "text/markdown",
      };
  }
}
/** 07.17: the open route's knobs (`POST /__test/conversations` replaces them). */
export type FakeConversationOpen = {
  /** What the route answers instead of its default (any body, e.g. `{ok: false, code, sentence}`). */
  answer?: unknown;
  /** When set, the route answers this HTTP status with an error body (FAKE_ERROR_CANARY). */
  status?: number;
};
/** The conversation (the automation's board) every default open answer names. */
export const FAKE_OPENED_CONVERSATION = "0199a6f0-0000-7000-8000-00000000c0f1";
/** The thread root of the i-th item of a default open answer (fixed, so a smoke can reply in it). */
export const FAKE_OPENED_ROOTS: readonly string[] = Array.from(
  { length: 25 },
  (_, i) => `0199a6f0-0000-7000-8000-00000000d${(0x100 + i).toString(16)}`,
);
/** 07.23: the chat-open route's knobs (`POST /__test/chats` replaces them). */
export type FakeChatOpen = {
  /** What the route answers instead of its default (any body, e.g. `{ok: false, code, sentence}`). */
  answer?: unknown;
  /** When set, the route answers this HTTP status with an error body (FAKE_ERROR_CANARY). */
  status?: number;
};
/** The chat every default chat-open answer names. */
export const FAKE_OPENED_CHAT = "0199a6f0-0000-7000-8000-00000000c0a7";
/** The keys a chat-open body may carry (contracts `AgentChannelChatOpen`, a strict object). */
const CHAT_OPEN_KEYS: readonly string[] = ["eventId", "agentId", "key", "title", "emoji", "message"];
/** 07.24: the question and notice routes' knobs (`POST /__test/questions`, `/__test/notices` replace them). */
export type FakeAskNotice = {
  /** What the route answers instead of its default (any body, e.g. `{ok: false, code, sentence}`). */
  answer?: unknown;
  /** When set, the route answers this HTTP status with an error body (FAKE_ERROR_CANARY). */
  status?: number;
};
/** The question every default ask answer names, and its card. */
export const FAKE_QUESTION_ID = "0199a6f0-0000-7000-8000-00000000a5c1";
export const FAKE_QUESTION_CARD = "0199a6f0-0000-7000-8000-00000000a5c2";
/** The notice every default notice answer names. */
export const FAKE_NOTICE_ID = "0199a6f0-0000-7000-8000-00000000a7e1";
/** The keys an ask body may carry (contracts `AgentChannelAsk`, a strict object). */
const ASK_KEYS: readonly string[] = ["eventId", "agentId", "question", "options", "allowOther"];
/** The keys a notice body may carry (contracts `AgentChannelNotice`, a strict object). */
const NOTICE_KEYS: readonly string[] = ["eventId", "agentId", "text"];
/** 07.25: the file-send route's knobs (`POST /__test/file-sends` replaces them); same shape as the notice route's. */
export type FakeFileSend = FakeAskNotice;
/** The attachment every default file-send answer names. */
export const FAKE_FILE_SEND_ID = "0199a6f0-0000-7000-8000-00000000f5e1";
/** The keys a file-send body may carry (contracts `AgentChannelFileSend`, a strict object). */
const FILE_SEND_KEYS: readonly string[] = ["eventId", "agentId", "name", "content"];
/** 07.24: the three reminder routes (`create` is `POST /reminders`). */
export type FakeReminderRoute = "create" | "list" | "cancel";
/** 07.24: the reminder routes' knobs (`POST /__test/reminders` replaces them). */
export type FakeReminders = {
  /** What a route answers instead of its default (any body, e.g. `{ok: false, code, sentence}`). */
  answers?: Partial<Record<FakeReminderRoute, unknown>>;
  /** When set, every reminder route answers this HTTP status with an error body (FAKE_ERROR_CANARY). */
  status?: number;
};
/** The automation a default notice reminder answer names, and the approval of a default agent-run answer. */
export const FAKE_REMINDER_ID = "0199a6f0-0000-7000-8000-00000000a0e1";
export const FAKE_REMINDER_APPROVAL_ID = "0199a6f0-0000-7000-8000-00000000a0e2";
/** The keys each reminder body may carry (contracts `AgentChannelReminderCreate|List|Cancel`, strict objects). */
const REMINDER_KEYS: Readonly<Record<FakeReminderRoute, readonly string[]>> = {
  create: ["eventId", "agentId", "kind", "name", "note", "prompt", "when", "boardId"],
  list: ["eventId", "agentId"],
  cancel: ["eventId", "agentId", "automationId"],
};
/** 07.17.1.1.2: the three task routes. */
const backgroundRoutes = {
  "/missions/propose": AgentChannelMissionPropose,
  "/missions/progress": AgentChannelMissionProgress,
  "/subagents/launch": AgentChannelSubagentLaunch,
  "/subagents/list": AgentChannelSubagentList,
  "/subagents/send": AgentChannelSubagentSend,
  "/subagents/stop": AgentChannelSubagentStop,
  "/subagents/result": AgentChannelSubagentResult,
};
type BackgroundCall = {
  route: string;
  body: Record<string, unknown>;
  laneId?: string;
  connectionId?: string;
};
export type FakeTaskRoute = "start" | "continue" | "finish";
/** 07.17.1.1.2: the task routes' knobs (`POST /__test/tasks` replaces them). */
export type FakeTasks = {
  /** What a route answers instead of its default (any body, e.g. `{ok: false, code, sentence}`). */
  answers?: Partial<Record<FakeTaskRoute, unknown>>;
  /** When set, every task route answers this HTTP status with an error body (FAKE_ERROR_CANARY). */
  status?: number;
};
/** The task every default start answer names. */
export const FAKE_TASK_ID = "0199a6f0-0000-7000-8000-000000007a51";
/** The keys each task body may carry (contracts `AgentChannelTaskStart|Continue|Finish`, strict objects). */
const TASK_KEYS: Readonly<Record<FakeTaskRoute, readonly string[]>> = {
  start: ["eventId", "agentId", "goal"],
  continue: ["eventId", "agentId", "progress", "nextStep", "afterSeconds", "waitFor"],
  finish: ["eventId", "agentId", "summary", "outcome"],
};
/** The default answers (contracts' defaults: 40 turns, 8 hours; a quiet continuation right after the turn). */
function fakeTaskAnswer(route: FakeTaskRoute): unknown {
  if (route === "start") {
    return { ok: true, taskId: FAKE_TASK_ID, maxTurns: 40, deadlineAt: "2026-11-12T18:00:00.000Z" };
  }
  if (route === "continue") return { ok: true, next: "after_turn", at: null, turnsLeft: 39, quiet: true };
  return { ok: true, status: "done" };
}
/** The keys an open body may carry (contracts `AgentChannelConversationOpen` and its items, strict objects). */
const CONVERSATION_OPEN_KEYS: readonly string[] = ["eventId", "agentId", "items"];
const CONVERSATION_OPEN_ITEM_KEYS: readonly string[] = ["externalKey", "title", "body"];
/** The default answer: every item opened (contracts `FAN_OUT_LIMITS` defaults: 10 per run, 100 per day). */
function fakeConversationOpenAnswer(items: Array<Record<string, unknown>>): unknown {
  return {
    ok: true,
    results: items.map((item, i) => ({
      externalKey: item.externalKey,
      opened: true,
      conversationId: FAKE_OPENED_CONVERSATION,
      threadRootMessageId: FAKE_OPENED_ROOTS[i] ?? null,
      refused: null,
    })),
    remainingRun: Math.max(0, 10 - items.length),
    remainingDay: Math.max(0, 100 - items.length),
  };
}
/** The keys a read body may carry (contracts `AgentChannelAttachmentRead`, a strict object). */
const ATTACHMENT_READ_KEYS: readonly string[] = ["eventId", "agentId", "attachmentId"];
/** Contracts `ATTACHMENT_READ_SENTENCES.not_found` (the fake imports types only). */
const ATTACHMENT_NOT_FOUND_SENTENCE =
  "This file is not available in this conversation (it may have been deleted).";
/** A password the fake browser "saw": only in a field outside the contract, so it must never reach the model (P-10). */
export const FAKE_PASSWORD_SENTINEL = "OCW-SENTINEL-PW-5521";
/** An 8×8 grey JPEG: what the fake browser's masked screenshot answers. */
export const FAKE_SCREENSHOT_JPEG =
  "/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAACKADAAQAAAABAAAACAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgACAAIAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMABgYGBgYGCgYGCg4KCgoOEg4ODg4SFxISEhISFxwXFxcXFxccHBwcHBwcHCIiIiIiIicnJycnLCwsLCwsLCwsLP/bAEMBBwcHCwoLEwoKEy4fGh8uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLv/dAAQAAf/aAAwDAQACEQMRAD8AKKKKAP/Z";
const FAKE_BROWSER_CONTEXT = "0199a6f0-0000-7000-8000-0000000b5001";
const FAKE_BROWSER_HOST = "panel.example.test";
/** The keys each browser body may carry (contracts `AgentChannelBrowser*`, strict objects). */
const BROWSER_BODY_KEYS: Record<string, readonly string[]> = {
  open: ["eventId", "agentId", "url"],
  snapshot: ["eventId", "agentId"],
  act: ["eventId", "agentId", "action", "ref", "text", "key", "option", "direction"],
  screenshot: ["eventId", "agentId"],
  wait: ["eventId", "agentId", "for", "text", "ms"],
  signin: ["eventId", "agentId", "reason"],
  close: ["eventId", "agentId"],
};
/** The default answer of each browser route for a valid body. */
function fakeBrowserResult(route: string, body: Record<string, unknown>): unknown {
  const context = { contextId: FAKE_BROWSER_CONTEXT, host: FAKE_BROWSER_HOST };
  switch (route) {
    case "open": {
      let url: URL | undefined;
      try {
        url = new URL(String(body.url));
      } catch {
        /* the plugin checks URLs before posting */
      }
      return {
        ...context,
        host: url?.host ?? FAKE_BROWSER_HOST,
        secure: url?.protocol === "https:",
        title: "Panel Autofy — Sign in",
        signedIn: false,
      };
    }
    case "snapshot":
      return {
        ...context,
        title: "Panel Autofy — Sign in",
        text: '[r1] textbox "Email" value=""\n[r2] textbox "Password" value="[redacted]"\n[r3] button "Sign in"',
        truncated: false,
        signedIn: false,
        // Outside the contract: a careless renderer would leak it.
        unredactedValue: FAKE_PASSWORD_SENTINEL,
      };
    case "act":
      return { ...context, signedIn: false, navigated: body.action === "click", download: null };
    case "screenshot":
      return {
        ...context,
        image: { mimeType: "image/jpeg", data: FAKE_SCREENSHOT_JPEG, width: 8, height: 8, masked: 1 },
      };
    case "wait":
      return { ...context, ok: true };
    case "signin":
      return { posted: true, status: "posted", host: FAKE_BROWSER_HOST };
    default:
      return { closed: true };
  }
}
/** In every refusal body of the connector routes: a plugin must never relay it to the model. */
export const FAKE_ERROR_CANARY = "fake-api-error-body-canary";
export type VerifyCall = {
  packageName: string;
  version: string;
  sha256: string;
  approved: boolean;
  reason: string | null;
};

export type FakeAgentChannelApi = {
  url: string;
  server: Server;
  token: string;
  cellId: string;
  topic: string;
  agents: CellAgent[];
  providers: CellProvider[];
  /** Snapshot `subscriptions`; `undefined` = an older API that does not send the field. */
  cellSubscriptions: CellSubscription[] | undefined;
  /** Snapshot `webSearch.provider`; `undefined` = not sent. */
  webSearchProvider: string | undefined;
  /** Tools whose `/tool-calls` the fake API denies (`denied_by_test`). */
  denyTools: Set<string>;
  /** Tool (or logical connector tool) → the approval reply its calls get (07.5-04). */
  toolApprovals: Map<string, ToolApprovalControl>;
  /** Every POST /tool-calls body as received (the flagged tools' `arguments` included). */
  toolCalls: StoredToolCall[];
  toolResults: StoredToolResult[];
  /** Every POST /memories (also refused ones: `memoryId` "" and `created` false). */
  memories: StoredMemory[];
  /** Event ids whose memory saves the fake API refuses with 409 `tainted`. */
  refuseMemoryEvents: Set<string>;
  /** The fake memory files the /memory routes act on (tests seed it). */
  memoryFileStore: FakeMemoryFile[];
  /** What `POST /memory/list` without a scope answers (tests seed it). */
  memoryScopes: FakeMemoryScope[];
  /** The reader count every accepted proposal answers (default 1). */
  memoryReaderCount: number;
  /** Every POST /memory/* body, in order (refused ones included). */
  memoryCalls: StoredMemoryCall[];
  /** Event id → the refusal every /memory route answers for it (`{refused}` with 200, like the real API). */
  memoryRefusals: Map<string, string>;
  /** Approval cards posted by accepted proposals of published turns, in order. */
  approvalCards: StoredApprovalCard[];
  /** Every /memory call answered 403 `no_trigger` (an ended turn), in order. */
  memoryNoTriggers: Array<{ route: MemoryRoute; eventId: string }>;
  /** The turn's human no longer reads its conversation: every /memory route answers 403 `no_trigger` for it. */
  endTurn(eventId: string): void;
  /** Every card stored by POST /cards (idempotent retries are not stored twice); `version` follows the patches. */
  cards: StoredCard[];
  /** Every PATCH /cards/:id attempt with the status it got. */
  cardPatches: StoredCardPatch[];
  /** Every board card stored by POST /board/cards (idempotent retries are not stored twice). */
  boardCards: StoredBoardCard[];
  /** Every PATCH /board/cards/:id attempt with the status it got. */
  boardPatches: StoredBoardPatch[];
  /** Every POST /board/read (event ids). */
  boardReads: string[];
  /** Event id → the board card whose thread the turn runs in (what the real API reads from the stored turn). */
  boardTurnCards: Map<string, string>;
  /** Every POST /connectors/call body, in order (refused ones included), with when it arrived and was answered. */
  connectorCalls: StoredConnectorCall[];
  /** Every POST /connectors/list body, in order. */
  connectorLists: Array<Record<string, unknown>>;
  /** Every POST /http-requests body, in order (refused ones included). */
  httpRequests: Array<Record<string, unknown>>;
  /** The knobs of the connector routes. */
  connectorControl: ConnectorControl;
  /** The Work Zone proposal routes' records and knobs (07.5-10). */
  workZone: FakeWorkZone;
  /** The automation proposal and watched-record update routes' records and knobs (07.6). */
  automations: FakeAutomations;
  /** The sandbox routes' records and knobs (07.8). */
  sandbox: FakeSandbox;
  /** Every POST /consultations body, in order (refused ones included; 07.7). */
  consultations: Array<Record<string, unknown>>;
  /** Every POST /turns/:eventId/done attempt, in order (07.7). */
  turnsDone: StoredTurnDone[];
  /** The browser routes' records and knobs (07.8). */
  browser: FakeBrowser;
  /** The attachment read route's records and knobs (07.15). */
  attachments: FakeAttachments;
  /** The bot Work Zone session routes' records and knobs (07.16). */
  workSessions: FakeWorkSessions;
  /** Every POST /conversations/open body, in order (refused ones included; 07.17). */
  conversationOpens: Array<Record<string, unknown>>;
  /** The open route's knobs (07.17). */
  conversationOpen: FakeConversationOpen;
  /** Every POST /chats/open body, in order (refused ones included; 07.23). */
  chatOpens: Array<Record<string, unknown>>;
  readonly delegationRequests: ReadonlyArray<{ eventId: string; agentId: string; approvalId: string }>;
  /** The chat-open route's knobs (07.23). */
  chatOpen: FakeChatOpen;
  /** Every POST /questions body, in order (refused ones included; 07.24). */
  questions: Array<Record<string, unknown>>;
  /** The question route's knobs (07.24). */
  question: FakeAskNotice;
  /** Every POST /notices body, in order (refused ones included; 07.24). */
  notices: Array<Record<string, unknown>>;
  /** The notice route's knobs (07.24). */
  notice: FakeAskNotice;
  /** Every POST /files/send body, in order (refused ones included; 07.25). */
  fileSends: Array<Record<string, unknown>>;
  /** The file-send route's knobs (07.25). */
  fileSend: FakeFileSend;
  /** Every POST /reminders body, in order (refused ones included; 07.24). */
  reminderCreates: Array<Record<string, unknown>>;
  /** Every POST /reminders/list body, in order (07.24). */
  reminderLists: Array<Record<string, unknown>>;
  /** Every POST /watch-reports body, in order (ADR-0157). */
  watchReports: Array<Record<string, unknown>>;
  /** The watch report route's knobs. */
  watchReport: FakeAskNotice;
  /** Every POST /pulse-reports body, in order (ADR-0198), and the route's knobs. */
  pulseReports: Array<Record<string, unknown>>;
  pulseReport: FakeAskNotice;
  /** Every POST /reminders/cancel body, in order (07.24). */
  reminderCancels: Array<Record<string, unknown>>;
  /** The reminder routes' knobs (07.24). */
  reminders: FakeReminders;
  /** Every POST /tasks/{start,continue,finish} body, in order (refused ones included; 07.17.1.1.2). */
  backgroundCalls: BackgroundCall[];
  backgroundAnswers: Map<string, unknown>;
  taskCalls: Array<{ route: FakeTaskRoute; body: Record<string, unknown> }>;
  /** The task routes' knobs (07.17.1.1.2). */
  tasks: FakeTasks;
  /** Snapshot `mcpServers` (header values included, as the real API sends them); `[]` = none. */
  mcpServers: CellMcpServer[];
  /** Every POST /mcp/probe-results, in order. */
  mcpProbes: AgentChannelMcpProbeResult[];
  /** Every accepted POST /pool-health, in order (07.13.1.1.1). */
  poolHealth: AgentChannelPoolHealthReport[];
  /** Every accepted POST /chat-titles/:requestId/result, in order (ADR-0156). */
  chatTitles: Array<AgentChannelChatTitleResult & { requestId: string }>;
  /** Every accepted POST /runtime-heal, in order (07.13.1.1.1 D-03). */
  runtimeHeal: AgentChannelRuntimeHealReport[];
  /** Number of GET /cell requests served. */
  cellReads: number;
  /** Snapshot `plugins` (approved marketplace plugins); publishing a plugin event moves its row's status. */
  plugins: CellApprovedPlugin[];
  /** Every POST /plugins/report attempt, in order (404s for unknown rows included). */
  pluginReports: AgentChannelPluginReport[];
  /** Every POST /plugins/verify-install (the install gate's questions) with the answer. */
  verifyCalls: VerifyCall[];
  events: StoredEvent[];
  authReports: AgentChannelProviderAuthReport[];
  /** HTTP status for each POST /provider-auth (default 200). */
  authResponder: (report: AgentChannelProviderAuthReport) => number;
  messages: StoredMessage[];
  /** Every POST /messages attempt, including retries and failures. */
  messageAttempts: AgentChannelPostMessage[];
  typing: AgentChannelTyping[];
  statusReports: StatusReport[];
  /** Every POST /runtime (why the cell runs without its channel), in order. */
  runtimeReports: AgentChannelRuntimeReport[];
  /** `afterSeq` of every accepted `sub` (null = live), in order. */
  subscriptions: Array<number | null>;
  steerSubscriptions: boolean[];
  privateSubscriptions: unknown[];
  authFailures: number;
  publish(type: string, data: Record<string, unknown>): StoredEvent;
  publishMention(input: MentionInput): StoredEvent;
  /** Replace agents/providers and emit `cell.config.changed` (`agentId` names the bot it is about). */
  updateCell(
    next: {
      agents?: CellAgent[];
      providers?: CellProvider[];
      subscriptions?: CellSubscription[];
      mcpServers?: CellMcpServer[];
    },
    reason?: string,
    agentId?: string | null,
  ): StoredEvent;
  /** Next `n` POST /messages respond with `status` (before idempotency handling). */
  failNextPosts(n: number, status?: number): void;
  /** Close every open plugin socket (simulates an API restart / network blip). */
  dropConnections(): void;
  /** Send `{op:"resync"}` to every subscribed socket. */
  sendResync(): void;
  openSockets(): number;
  waitFor<T>(fn: () => T | undefined | false | null, timeoutMs?: number): Promise<T>;
  close(): Promise<void>;
};

const BASE = "/agent-channel/v1";

/** The fake board every board route acts on (the real API reads it from the stored turn). */
const FAKE_BOARD_ID = "0199a000-0000-7000-8000-0000000b0a2d";
export const FAKE_BOARD_COLUMNS = [
  {
    id: "0199a000-0000-7000-8000-0000000b0c01",
    conversationId: FAKE_BOARD_ID,
    name: "Backlog",
    rank: "a0",
    category: "backlog",
    defaultWaitingOn: null,
  },
  {
    id: "0199a000-0000-7000-8000-0000000b0c02",
    conversationId: FAKE_BOARD_ID,
    name: "In progress",
    rank: "a1",
    category: "started",
    defaultWaitingOn: null,
  },
];

function boardCardOut(c: StoredBoardCard) {
  const firstLine = (c.description ?? "").split("\n").find((l) => l.trim()) ?? "";
  return {
    messageId: c.messageId,
    conversationId: FAKE_BOARD_ID,
    columnId: c.columnId,
    rank: "a0",
    waitingOn: c.waitingOn,
    title: c.title ?? firstLine.trim().slice(0, 80),
    titleSource: c.title ? "user" : "heuristic",
    description: c.description ?? "",
    number: null,
    fields: {},
    authorKind: "agent",
    authorId: c.agentId,
    replyCount: 0,
    lastReplyAt: null,
    createdAt: "2026-10-12T10:00:00.000Z",
    movedAt: "2026-10-12T10:00:00.000Z",
    version: c.version,
  };
}

/** The keys each connector / keychain body may carry: never a user (the API reads the stored turn's human). */
const CONNECTOR_BODY_KEYS = {
  list: ["eventId", "agentId"],
  call: ["eventId", "agentId", "connector", "tool", "arguments", "account", "toolCallId"],
  http: ["eventId", "agentId", "handle", "method", "url", "headers", "body", "account", "toolCallId"],
} as const;

/** The refusal (and the approval it waits on) a tool's approval control answers; undefined = allowed. */
function approvalRefusalOf(control: ToolApprovalControl | undefined):
  | {
      code: string;
      approval?: { id: string; created: boolean; waitingFor: string; requesterName: string };
    }
  | undefined {
  if (!control || control.reply === "allow" || control.reply === "grant") return undefined;
  const waits = control.reply === "approval_required" || control.reply === "approval_pending";
  return {
    code: control.reply,
    ...(waits
      ? {
          approval: {
            id: randomUUID(),
            created: control.reply === "approval_required",
            waitingFor: control.waitingFor ?? "a lead of Sales",
            requesterName: control.requesterName ?? "Ana Pérez",
          },
        }
      : {}),
  };
}

/** The status the real API answers a refusal code with. */
function refusalStatus(code: string): number {
  if (code === "unknown_turn") return 404;
  if (code === "upstream_error" || code === "egress_refused" || code === "timeout") return 502;
  return 409;
}

/** A stable id per fake file (assigned on first use). */
function memoryFileId(f: FakeMemoryFile): string {
  f.id ??= randomUUID();
  return f.id;
}

/** The keys each /memory body may carry (the contract's strict objects): never an owner or user id. */
const MEMORY_BODY_KEYS: Record<MemoryRoute, readonly string[]> = {
  list: ["eventId", "agentId", "scope", "folder"],
  read: ["eventId", "agentId", "scope", "path"],
  write: ["eventId", "agentId", "scope", "path", "mode", "content", "expectedVersion"],
  propose: ["eventId", "agentId", "scope", "path", "op", "content", "baseVersion", "reason"],
};

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

export async function startFakeAgentChannelApi(
  opts: {
    token?: string;
    external?: (route: string, body: unknown) => Promise<unknown>;
    cellId?: string;
    agents?: CellAgent[];
    providers?: CellProvider[];
    subscriptions?: CellSubscription[];
    webSearchProvider?: string;
    /** Snapshot `conversations` (quick 261113-id6); omitted = not sent (an older API). */
    conversations?: CellConversations;
    denyTools?: string[];
    mcpServers?: CellMcpServer[];
    plugins?: CellApprovedPlugin[];
    /** The member credential the real API would use upstream: held here only, never sent anywhere (07.4 C-01). */
    connectorToken?: string;
    port?: number;
    host?: string;
  } = {},
): Promise<FakeAgentChannelApi> {
  const token = opts.token ?? "test-cell-token";
  const cellId = opts.cellId ?? "0199a000-0000-7000-8000-0000000000c1";
  const topic = `cell:${cellId}`;
  const subscribed = new Set<WebSocket>();
  const sockets = new Set<WebSocket>();
  let failures = { n: 0, status: 503 };
  const byKey = new Map<string, StoredMessage>();
  /** Work Zone proposal → approval id (a retry of the same proposal gets the same approval). */
  const workZoneApprovals = new Map<string, string>();
  /** 07.7: (agent, idempotency key) → the hop a consult created (a retry of the same key answers the same hop). */
  const consultHops = new Map<string, { chainId: string; hopId: string; questionMessageId: string }>();
  /** Current flow per plugin row (set when a plugin command is published), as `cell_plugins.flow_id`. */
  const pluginFlows = new Map<string, string>();

  const state = {
    agents: opts.agents ?? [],
    providers: opts.providers ?? [],
    cellSubscriptions: opts.subscriptions as CellSubscription[] | undefined,
    authReports: [] as AgentChannelProviderAuthReport[],
    authResponder: (() => 200) as (report: AgentChannelProviderAuthReport) => number,
    events: [] as StoredEvent[],
    messages: [] as StoredMessage[],
    messageAttempts: [] as AgentChannelPostMessage[],
    typing: [] as AgentChannelTyping[],
    statusReports: [] as StatusReport[],
    runtimeReports: [] as AgentChannelRuntimeReport[],
    subscriptions: [] as Array<number | null>,
    steerSubscriptions: [] as boolean[],
    privateSubscriptions: [] as unknown[],
    authFailures: 0,
    webSearchProvider: opts.webSearchProvider,
    denyTools: new Set(opts.denyTools ?? []),
    toolApprovals: new Map<string, ToolApprovalControl>(),
    toolCalls: [] as StoredToolCall[],
    toolResults: [] as StoredToolResult[],
    memories: [] as StoredMemory[],
    refuseMemoryEvents: new Set<string>(),
    memoryFileStore: [] as FakeMemoryFile[],
    memoryScopes: [] as FakeMemoryScope[],
    memoryReaderCount: 1,
    memoryCalls: [] as StoredMemoryCall[],
    memoryRefusals: new Map<string, string>(),
    endedTurns: new Set<string>(),
    approvalCards: [] as StoredApprovalCard[],
    memoryNoTriggers: [] as Array<{ route: MemoryRoute; eventId: string }>,
    cards: [] as StoredCard[],
    cardPatches: [] as StoredCardPatch[],
    boardCards: [] as StoredBoardCard[],
    boardPatches: [] as StoredBoardPatch[],
    boardReads: [] as string[],
    boardTurnCards: new Map<string, string>(),
    connectorCalls: [] as StoredConnectorCall[],
    connectorLists: [] as Array<Record<string, unknown>>,
    httpRequests: [] as Array<Record<string, unknown>>,
    connectorControl: {} as ConnectorControl,
    workZone: { projectLists: [], proposals: [], projects: fakeWorkZoneProjects() } as FakeWorkZone,
    automations: { proposals: [], recordUpdates: [] } as FakeAutomations,
    sandbox: { calls: [], results: {} } as FakeSandbox,
    browser: { calls: [], results: {} } as FakeBrowser,
    attachments: { calls: [], results: {} } as FakeAttachments,
    workSessions: fakeWorkSessions(),
    conversationOpens: [] as Array<Record<string, unknown>>,
    conversationOpen: {} as FakeConversationOpen,
    chatOpens: [] as Array<Record<string, unknown>>,
    delegationRequests: [] as Array<{ eventId: string; agentId: string; approvalId: string }>,
    chatOpen: {} as FakeChatOpen,
    questions: [] as Array<Record<string, unknown>>,
    question: {} as FakeAskNotice,
    notices: [] as Array<Record<string, unknown>>,
    watchReports: [] as Array<Record<string, unknown>>,
    watchReport: {} as FakeAskNotice,
    pulseReports: [] as Array<Record<string, unknown>>,
    pulseReport: {} as FakeAskNotice,
    notice: {} as FakeAskNotice,
    fileSends: [] as Array<Record<string, unknown>>,
    fileSend: {} as FakeFileSend,
    reminderCreates: [] as Array<Record<string, unknown>>,
    reminderLists: [] as Array<Record<string, unknown>>,
    reminderCancels: [] as Array<Record<string, unknown>>,
    reminders: {} as FakeReminders,
    backgroundCalls: [] as BackgroundCall[],
    backgroundAnswers: new Map<string, unknown>(),
    taskCalls: [] as Array<{ route: FakeTaskRoute; body: Record<string, unknown> }>,
    tasks: {} as FakeTasks,
    consultations: [] as Array<Record<string, unknown>>,
    consultOutcome: undefined as ConsultOutcome | undefined,
    turnsDone: [] as StoredTurnDone[],
    turnDoneStatus: 204,
    // Never serialized: not in /cell, not in an answer, not in the state dump.
    connectorToken: opts.connectorToken ?? "fake-connector-token",
    mcpServers: opts.mcpServers ?? ([] as CellMcpServer[]),
    mcpProbes: [] as AgentChannelMcpProbeResult[],
    poolHealth: [] as AgentChannelPoolHealthReport[],
    chatTitles: [] as Array<AgentChannelChatTitleResult & { requestId: string }>,
    runtimeHeal: [] as AgentChannelRuntimeHealReport[],
    cellReads: 0,
    plugins: opts.plugins ?? ([] as CellApprovedPlugin[]),
    pluginReports: [] as AgentChannelPluginReport[],
    verifyCalls: [] as VerifyCall[],
  };

  const snapshot = (): CellSnapshot => ({
    protocolVersion: 1,
    cellId,
    organizationId: cellId,
    topic,
    lastSeq: state.events.at(-1)?.seq ?? 0,
    agents: state.agents,
    providers: state.providers,
    ...(state.cellSubscriptions ? { subscriptions: state.cellSubscriptions } : {}),
    ...(state.webSearchProvider ? { webSearch: { provider: state.webSearchProvider } } : {}),
    ...(opts.conversations ? { conversations: opts.conversations } : {}),
    ...(state.mcpServers.length > 0 ? { mcpServers: state.mcpServers } : {}),
    plugins: state.plugins.filter((p) => p.status !== "uninstalled"),
  });
  const frameFor = (ev: StoredEvent) =>
    JSON.stringify({ op: "ev", topic, seq: ev.seq, type: ev.type, data: ev.data });
  const authorized = (req: IncomingMessage) => req.headers.authorization === `Bearer ${token}`;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname.startsWith("/__test/")) {
        if (req.method === "POST" && url.pathname === "/__test/mention") {
          return json(res, 200, api.publishMention((await readJson(req)) as MentionInput));
        }
        if (req.method === "POST" && url.pathname === "/__test/cell") {
          const body = (await readJson(req)) as {
            agents?: CellAgent[];
            providers?: CellProvider[];
            mcpServers?: CellMcpServer[];
            reason?: string;
            agentId?: string | null;
          };
          return json(res, 200, api.updateCell(body, body.reason, body.agentId ?? null));
        }
        if (req.method === "POST" && url.pathname === "/__test/plugins") {
          // Replace the approved list without an event (the smoke publishes the install event next).
          state.plugins = ((await readJson(req)) as { plugins: CellApprovedPlugin[] }).plugins ?? [];
          return json(res, 200, { ok: true, plugins: state.plugins });
        }
        if (req.method === "POST" && url.pathname === "/__test/memory") {
          // Seed the fake memory store (files, scopes, the reader count proposals answer).
          const body = (await readJson(req)) as {
            files?: FakeMemoryFile[];
            scopes?: FakeMemoryScope[];
            readerCount?: number;
          };
          state.memoryFileStore.push(...(body.files ?? []));
          state.memoryScopes.push(...(body.scopes ?? []));
          if (typeof body.readerCount === "number") state.memoryReaderCount = body.readerCount;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/connectors") {
          // Replace the connector knobs ({} resets them).
          const body = ((await readJson(req)) ?? {}) as ConnectorControl;
          state.connectorControl = {
            ...(typeof body.slowMs === "number" ? { slowMs: body.slowMs } : {}),
            ...(typeof body.refusal === "string" ? { refusal: body.refusal } : {}),
            ...(typeof body.result === "string" ? { result: body.result } : {}),
          };
          return json(res, 200, { ok: true, control: state.connectorControl });
        }
        if (req.method === "POST" && url.pathname === "/__test/work-zone") {
          // Replace the Work Zone knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as {
            refused?: unknown;
            projects?: AgentChannelWorkZoneProjectsResponse["projects"];
          };
          state.workZone.projects = Array.isArray(body.projects) ? body.projects : fakeWorkZoneProjects();
          if (typeof body.refused === "string") state.workZone.refused = body.refused;
          else delete state.workZone.refused;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/automations") {
          // Replace the 07.6 knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as { propose?: unknown; record?: unknown };
          const propose = refusalKnob(body.propose);
          const record = refusalKnob(body.record);
          if (propose) state.automations.proposeRefusal = propose;
          else delete state.automations.proposeRefusal;
          if (record) state.automations.recordRefusal = record;
          else delete state.automations.recordRefusal;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/sandbox") {
          // Replace the sandbox knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as Partial<FakeSandbox>;
          const sb = state.sandbox;
          if (body.exec && typeof body.exec === "object") sb.exec = body.exec;
          else delete sb.exec;
          sb.results = body.results && typeof body.results === "object" ? body.results : {};
          if (typeof body.refusal === "string") sb.refusal = body.refusal;
          else delete sb.refusal;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/browser") {
          // Replace the browser knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as Partial<FakeBrowser>;
          const br = state.browser;
          br.results = body.results && typeof body.results === "object" ? body.results : {};
          if (typeof body.refusal === "string") br.refusal = body.refusal;
          else delete br.refusal;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/attachments") {
          // 07.15: replace the attachment read knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as Partial<FakeAttachments>;
          const at = state.attachments;
          at.results = body.results && typeof body.results === "object" ? body.results : {};
          if (body.noTrigger === true) at.noTrigger = true;
          else delete at.noTrigger;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/work-sessions") {
          // 07.16: replace the session route knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as Partial<FakeWorkSessions>;
          const ws = state.workSessions;
          ws.answers = body.answers && typeof body.answers === "object" ? body.answers : {};
          if (typeof body.status === "number") ws.status = body.status;
          else delete ws.status;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/conversations") {
          // 07.17: replace the open route's knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as FakeConversationOpen;
          state.conversationOpen = {
            ...(body.answer !== undefined ? { answer: body.answer } : {}),
            ...(typeof body.status === "number" ? { status: body.status } : {}),
          };
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/chats") {
          // 07.23: replace the chat-open route's knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as FakeChatOpen;
          state.chatOpen = {
            ...(body.answer !== undefined ? { answer: body.answer } : {}),
            ...(typeof body.status === "number" ? { status: body.status } : {}),
          };
          return json(res, 200, { ok: true });
        }
        if (
          req.method === "POST" &&
          (url.pathname === "/__test/questions" || url.pathname === "/__test/notices")
        ) {
          // 07.24: replace the question or notice route's knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as FakeAskNotice;
          const knobs: FakeAskNotice = {
            ...(body.answer !== undefined ? { answer: body.answer } : {}),
            ...(typeof body.status === "number" ? { status: body.status } : {}),
          };
          if (url.pathname === "/__test/questions") state.question = knobs;
          else state.notice = knobs;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/file-sends") {
          // 07.25: replace the file-send route's knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as FakeFileSend;
          state.fileSend = {
            ...(body.answer !== undefined ? { answer: body.answer } : {}),
            ...(typeof body.status === "number" ? { status: body.status } : {}),
          };
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/reminders") {
          // 07.24: replace the reminder routes' knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as FakeReminders;
          state.reminders = {
            ...(body.answers && typeof body.answers === "object" ? { answers: body.answers } : {}),
            ...(typeof body.status === "number" ? { status: body.status } : {}),
          };
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/tasks") {
          // 07.17.1.1.2: replace the task routes' knobs ({} resets them; the records stay).
          const body = ((await readJson(req)) ?? {}) as FakeTasks;
          state.tasks = {
            ...(body.answers && typeof body.answers === "object" ? { answers: body.answers } : {}),
            ...(typeof body.status === "number" ? { status: body.status } : {}),
          };
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/consult-outcome") {
          // 07.7: the consult route's answer ({} resets it; the records stay).
          const body = ((await readJson(req)) ?? {}) as { status?: unknown; body?: unknown };
          state.consultOutcome =
            typeof body.status === "number" && body.body && typeof body.body === "object"
              ? { status: body.status, body: body.body as Record<string, unknown> }
              : undefined;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/turn-done") {
          // 07.7: the turn-done route's status ({} resets it to 204; the records stay).
          const body = ((await readJson(req)) ?? {}) as { status?: unknown };
          state.turnDoneStatus = typeof body.status === "number" ? body.status : 204;
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/tool-approval") {
          // One tool's approval reply; no reply clears it.
          const body = ((await readJson(req)) ?? {}) as Partial<ToolApprovalControl> & { tool?: string };
          if (typeof body.tool !== "string" || !body.tool)
            return json(res, 400, { error: { code: "bad_request" } });
          if (typeof body.reply !== "string") state.toolApprovals.delete(body.tool);
          else {
            state.toolApprovals.set(body.tool, {
              reply: body.reply,
              ...(typeof body.waitingFor === "string" ? { waitingFor: body.waitingFor } : {}),
              ...(typeof body.requesterName === "string" ? { requesterName: body.requesterName } : {}),
            });
          }
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/end-turn") {
          api.endTurn(String(((await readJson(req)) as { eventId?: string }).eventId ?? ""));
          return json(res, 200, { ok: true });
        }
        if (req.method === "POST" && url.pathname === "/__test/event") {
          const { type, data } = (await readJson(req)) as { type: string; data: Record<string, unknown> };
          return json(res, 200, api.publish(type, data));
        }
        if (req.method === "GET" && url.pathname === "/__test/state") {
          return json(res, 200, {
            messages: state.messages,
            typing: state.typing,
            statusReports: state.statusReports,
            runtimeReports: state.runtimeReports,
            subscriptions: state.subscriptions,
            authReports: state.authReports,
            events: state.events.length,
            toolCalls: state.toolCalls,
            toolResults: state.toolResults,
            memories: state.memories,
            memoryCalls: state.memoryCalls,
            memoryFileStore: state.memoryFileStore,
            memoryNoTriggers: state.memoryNoTriggers,
            approvalCards: state.approvalCards,
            cards: state.cards,
            cardPatches: state.cardPatches,
            boardCards: state.boardCards,
            boardPatches: state.boardPatches,
            boardReads: state.boardReads,
            connectorCalls: state.connectorCalls,
            connectorLists: state.connectorLists,
            httpRequests: state.httpRequests,
            workZone: state.workZone,
            automations: state.automations,
            sandbox: state.sandbox,
            browser: state.browser,
            attachments: state.attachments,
            workSessions: state.workSessions,
            conversationOpens: state.conversationOpens,
            chatOpens: state.chatOpens,
            questions: state.questions,
            notices: state.notices,
            watchReports: state.watchReports,
            pulseReports: state.pulseReports,
            fileSends: state.fileSends,
            reminderCreates: state.reminderCreates,
            reminderLists: state.reminderLists,
            reminderCancels: state.reminderCancels,
            taskCalls: state.taskCalls,
            consultations: state.consultations,
            turnsDone: state.turnsDone,
            mcpProbes: state.mcpProbes,
            poolHealth: state.poolHealth,
            chatTitles: state.chatTitles,
            runtimeHeal: state.runtimeHeal,
            cellReads: state.cellReads,
            plugins: state.plugins,
            pluginReports: state.pluginReports,
            verifyCalls: state.verifyCalls,
          });
        }
        return json(res, 404, { error: { code: "not_found" } });
      }
      if (!url.pathname.startsWith(BASE)) return json(res, 404, { error: { code: "not_found" } });
      if (!authorized(req)) {
        state.authFailures++;
        return json(res, 401, { error: { code: "invalid_cell_token" } });
      }
      const route = url.pathname.slice(BASE.length);
      if (
        req.method === "POST" &&
        (route === "/external/claim" || route === "/external/generate") &&
        opts.external
      )
        return json(res, 200, await opts.external(route, await readJson(req)));
      if (req.method === "GET" && route === "/cell") {
        state.cellReads++;
        return json(res, 200, snapshot());
      }
      if (req.method === "POST" && route === "/pool-health") {
        const parsed = AgentChannelPoolHealthReport.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { error: { code: "bad_request" } });
        state.poolHealth.push(parsed.data);
        return json(res, 200, { ok: true });
      }
      const titled = /^\/chat-titles\/([0-9a-f-]{36})\/result$/.exec(route)?.[1];
      if (req.method === "POST" && titled) {
        const parsed = AgentChannelChatTitleResult.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { error: { code: "bad_request" } });
        state.chatTitles.push({ requestId: titled, ...parsed.data });
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && route === "/runtime-heal") {
        const parsed = AgentChannelRuntimeHealReport.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { error: { code: "bad_request" } });
        state.runtimeHeal.push(parsed.data);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && route === "/mcp/probe-results") {
        const body = (await readJson(req)) as AgentChannelMcpProbeResult;
        if (!body.probeId || !body.serverId || typeof body.ok !== "boolean") {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        state.mcpProbes.push(body);
        return json(res, 200, { ok: true, applied: true });
      }
      if (req.method === "POST" && route === "/plugins/report") {
        const body = (await readJson(req)) as AgentChannelPluginReport;
        if (!body.flowId || !body.pluginRowId || !body.state) {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        // Every attempt is recorded (also the ones answered 404, like a report for a row the API never approved).
        state.pluginReports.push(body);
        const row = state.plugins.find((p) => p.pluginRowId === body.pluginRowId);
        // Like the API: only the row's current flow (the last command published for it) may change it.
        const current = row ? pluginFlows.get(row.pluginRowId) : undefined;
        if (!row || (current !== undefined && current !== body.flowId)) {
          return json(res, 404, { error: { code: "plugin_flow_not_found" } });
        }
        if (body.state === "installed") {
          row.status = "installed";
          if (body.pluginId) row.pluginId = body.pluginId;
        } else if (body.state === "failed") row.status = "failed";
        else if (body.state === "uninstalled") row.status = "uninstalled";
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && route === "/plugins/verify-install") {
        const body = (await readJson(req)) as { packageName?: string; version?: string; sha256?: string };
        if (!body.packageName || !body.version || !/^[0-9a-f]{64}$/u.test(body.sha256 ?? "")) {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        const same = state.plugins.filter((p) => p.packageName === body.packageName);
        const row = same.find(
          (p) => p.status === "installing" && p.version === body.version && p.sha256 === body.sha256,
        );
        const reason = row
          ? null
          : same.length === 0
            ? "not_approved"
            : !same.some((p) => p.status === "installing")
              ? "not_in_flight"
              : !same.some((p) => p.version === body.version)
                ? "version_mismatch"
                : "digest_mismatch";
        const call: VerifyCall = {
          packageName: body.packageName,
          version: body.version,
          sha256: body.sha256 as string,
          approved: Boolean(row),
          reason,
        };
        state.verifyCalls.push(call);
        return json(res, 200, { approved: call.approved, reason });
      }
      if (req.method === "GET" && route === "/plugins") {
        const plugins = state.plugins
          .filter((p) => p.pluginId && ["installing", "installed", "uninstalling"].includes(p.status))
          .map((p) => ({
            pluginId: p.pluginId,
            packageName: p.packageName,
            version: p.version,
            status: p.status,
          }));
        return json(res, 200, { plugins });
      }
      if (req.method === "POST" && route === "/messages") {
        const body = (await readJson(req)) as AgentChannelPostMessage;
        state.messageAttempts.push(body);
        if (failures.n > 0) {
          failures.n--;
          return json(res, failures.status, { error: { code: "unavailable", message: "injected failure" } });
        }
        if (
          !body.agentId ||
          !body.conversationId ||
          !body.text ||
          !body.idempotencyKey ||
          !("threadRootMessageId" in body)
        ) {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        if (!state.agents.some((a) => a.id === body.agentId))
          return json(res, 404, { error: { code: "agent_not_found" } });
        const key = `${body.agentId}:${body.idempotencyKey}`;
        const existing = byKey.get(key);
        const reply = (m: StoredMessage, created: boolean) => ({
          messageId: m.messageId,
          created,
          conversationId: m.conversationId,
          threadRootMessageId: m.threadRootMessageId,
        });
        if (existing) return json(res, 200, reply(existing, false));
        const stored: StoredMessage = { ...body, messageId: randomUUID(), receivedAt: Date.now() };
        byKey.set(key, stored);
        state.messages.push(stored);
        return json(res, 200, reply(stored, true));
      }
      if (req.method === "POST" && route === "/provider-auth") {
        const report = (await readJson(req)) as AgentChannelProviderAuthReport;
        state.authReports.push(report);
        const status = state.authResponder(report);
        return status === 200
          ? json(res, 200, { ok: true })
          : json(res, status, { error: { code: status === 409 ? "flow_claimed" : "error" } });
      }
      if (req.method === "POST" && route === "/tool-calls") {
        const body = (await readJson(req)) as AgentChannelToolCallRequest;
        const refusal = approvalRefusalOf(state.toolApprovals.get(body.tool));
        const allowed = !state.denyTools.has(body.tool) && !refusal;
        const stored: StoredToolCall = { ...body, callId: randomUUID(), allowed };
        state.toolCalls.push(stored);
        return json(res, 200, {
          callId: stored.callId,
          allowed,
          reason: allowed ? null : (refusal?.code ?? "denied_by_test"),
          ...(refusal?.approval ? { approval: refusal.approval } : {}),
        });
      }
      const resultMatch = /^\/tool-calls\/([^/]+)\/result$/u.exec(route);
      if (req.method === "POST" && resultMatch?.[1]) {
        const callId = decodeURIComponent(resultMatch[1]);
        if (!state.toolCalls.some((c) => c.callId === callId && c.allowed)) {
          return json(res, 404, { error: { code: "unknown_call" } });
        }
        state.toolResults.push({ ...((await readJson(req)) as AgentChannelToolCallResult), callId });
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && route === "/memories") {
        const body = (await readJson(req)) as AgentChannelMemorySave;
        if (!body.eventId || !body.agentId || typeof body.text !== "string" || body.text.length > 500) {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        if (state.refuseMemoryEvents.has(body.eventId)) {
          state.memories.push({ ...body, memoryId: "", created: false });
          return json(res, 409, { error: { code: "tainted", message: "refused by test" } });
        }
        const same = state.memories.find(
          (m) => m.memoryId && m.agentId === body.agentId && m.text === body.text,
        );
        const stored: StoredMemory = { ...body, memoryId: same?.memoryId ?? randomUUID(), created: !same };
        state.memories.push(stored);
        return json(res, 200, { memoryId: stored.memoryId, created: stored.created });
      }
      const connectorRoute =
        route === "/connectors/list"
          ? "list"
          : route === "/connectors/call"
            ? "call"
            : route === "/http-requests"
              ? "http"
              : undefined;
      if (req.method === "POST" && connectorRoute) {
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const stored: StoredConnectorCall = { ...body };
        if (connectorRoute === "list") state.connectorLists.push(stored);
        else if (connectorRoute === "call") state.connectorCalls.push(stored);
        else state.httpRequests.push(stored);
        const allowed: readonly string[] = CONNECTOR_BODY_KEYS[connectorRoute];
        const required =
          connectorRoute === "call"
            ? ["connector", "tool"]
            : connectorRoute === "http"
              ? ["handle", "method", "url"]
              : [];
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          required.some((k) => typeof body[k] !== "string") ||
          Object.keys(body).some((k) => !allowed.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        const control = state.connectorControl;
        if (connectorRoute === "list") {
          return json(res, 200, {
            connectors: [
              {
                connector: "m1a2b3c4d",
                name: "Smoke CRM",
                status: "connected",
                tools: [
                  {
                    name: "whoami",
                    description: "Who the signed-in member is.",
                    inputSchema: { type: "object" },
                  },
                ],
              },
            ],
            keys: [{ handle: "k_abcdefgh23", name: "Smoke API", allowedHosts: ["api.example.com"] }],
          });
        }
        if (connectorRoute === "call") {
          stored.receivedAt = Date.now();
          if (control.slowMs) await new Promise((r) => setTimeout(r, control.slowMs));
        }
        const approvalRefusal = approvalRefusalOf(
          state.toolApprovals.get(
            connectorRoute === "call"
              ? `${String(body.connector)}__${String(body.tool)}`
              : "ocw_http_request",
          ),
        );
        if (approvalRefusal) {
          stored.answeredAt = Date.now();
          return json(res, refusalStatus(approvalRefusal.code), {
            error: {
              code: approvalRefusal.code,
              message: `refused by test ${FAKE_ERROR_CANARY}`,
              ...(approvalRefusal.approval ? { details: { approval: approvalRefusal.approval } } : {}),
            },
          });
        }
        if (control.refusal) {
          stored.answeredAt = Date.now();
          return json(res, refusalStatus(control.refusal), {
            error: { code: control.refusal, message: `refused by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (connectorRoute === "call") {
          stored.answeredAt = Date.now();
          return json(res, 200, {
            content: control.result ?? "whoami: sub_smoke",
            truncated: false,
            isError: false,
          });
        }
        return json(res, 200, {
          status: 200,
          contentType: "application/json",
          body: '{"login":"smoke"}',
          truncated: false,
          redirectHost: null,
        });
      }
      const sandboxRoute = /^\/sandbox\/(exec|process|read|write|list|delete|share|import)$/u.exec(
        route,
      )?.[1];
      if (req.method === "POST" && sandboxRoute) {
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const sb = state.sandbox;
        sb.calls.push({ route: sandboxRoute, body: { ...body } });
        const allowed = SANDBOX_BODY_KEYS[sandboxRoute] ?? [];
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          Object.keys(body).some((k) => !allowed.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        if (sb.refusal) {
          return json(res, confinedRefusalStatus(sb.refusal), {
            error: { code: sb.refusal, message: `refused by test ${FAKE_ERROR_CANARY}` },
          });
        }
        const canned = sandboxRoute === "exec" && sb.exec ? sb.exec : sb.results[sandboxRoute];
        return json(res, 200, canned ?? fakeSandboxResult(sandboxRoute, body));
      }
      const workSessionRoute = /^\/work-sessions\/(start|prompt|read|stop|upload|download)$/u.exec(
        route,
      )?.[1] as FakeWorkSessionRoute | undefined;
      if (req.method === "POST" && workSessionRoute) {
        // 07.16 (PD-09): only the turn's ids and the tool's own fields; the real API derives everything else.
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const ws = state.workSessions;
        ws[WORK_SESSION_RECORDS[workSessionRoute]].push({ ...body });
        const shape = WORK_SESSION_BODIES[workSessionRoute];
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          shape.required.some((k) => body[k] === undefined) ||
          Object.keys(body).some((k) => !shape.keys.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        if (ws.status !== undefined) {
          return json(res, ws.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (state.endedTurns.has(body.eventId)) {
          return json(res, 404, {
            error: { code: "unknown_turn", message: `turn ended ${FAKE_ERROR_CANARY}` },
          });
        }
        return json(res, 200, ws.answers[workSessionRoute] ?? fakeWorkSessionAnswer(workSessionRoute, body));
      }
      if (req.method === "POST" && route === "/conversations/open") {
        // 07.17 (PD-07): only the turn's ids and the items; the real API derives the automation, the run and the target.
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        state.conversationOpens.push(structuredClone(body));
        const items = Array.isArray(body.items) ? (body.items as unknown[]) : undefined;
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          !items ||
          items.length > 25 ||
          Object.keys(body).some((k) => !CONVERSATION_OPEN_KEYS.includes(k)) ||
          items.some(
            (i) =>
              !i ||
              typeof i !== "object" ||
              typeof (i as Record<string, unknown>).externalKey !== "string" ||
              typeof (i as Record<string, unknown>).title !== "string" ||
              Object.keys(i).some((k) => !CONVERSATION_OPEN_ITEM_KEYS.includes(k)),
          )
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        const knobs = state.conversationOpen;
        if (knobs.status !== undefined) {
          return json(res, knobs.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (state.endedTurns.has(body.eventId)) {
          return json(res, 404, {
            error: { code: "unknown_turn", message: `turn ended ${FAKE_ERROR_CANARY}` },
          });
        }
        return json(
          res,
          200,
          knobs.answer ?? fakeConversationOpenAnswer(items as Array<Record<string, unknown>>),
        );
      }
      if (req.method === "POST" && route === "/delegation/propose") {
        const parsed = AgentChannelDelegate.safeParse(await readJson(req));
        if (!parsed.success) return json(res, 400, { error: { code: "bad_request" } });
        const { agentId, eventId } = parsed.data;
        if (state.endedTurns.has(eventId)) return json(res, 404, { error: { code: "unknown_turn" } });
        const prior = state.delegationRequests.find((r) => r.eventId === eventId);
        if (prior) return json(res, 409, { error: { code: "delegation_conflict" } });
        const approvalId = randomUUID();
        state.delegationRequests.push({ eventId, agentId, approvalId });
        return json(res, 200, { status: "proposed", approvalId });
      }
      if (req.method === "POST" && route === "/chats/open") {
        // 07.23 (D-03): only the turn's ids, the bot's key and the chat's own fields; the real API takes the owner from
        // the stored turn and decides.
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        state.chatOpens.push(structuredClone(body));
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          typeof body.key !== "string" ||
          typeof body.title !== "string" ||
          typeof body.message !== "string" ||
          (body.emoji !== undefined && typeof body.emoji !== "string") ||
          Object.keys(body).some((k) => !CHAT_OPEN_KEYS.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        const knobs = state.chatOpen;
        if (knobs.status !== undefined) {
          return json(res, knobs.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (state.endedTurns.has(body.eventId)) {
          return json(res, 404, {
            error: { code: "unknown_turn", message: `turn ended ${FAKE_ERROR_CANARY}` },
          });
        }
        return json(res, 200, knobs.answer ?? { ok: true, conversationId: FAKE_OPENED_CHAT, created: true });
      }
      if (req.method === "POST" && (route === "/questions" || route === "/notices")) {
        // 07.24 (D-10, D-05): only the turn's ids and the model's own fields; the real API takes the person asked (or
        // the owner) from the stored turn and decides.
        const asking = route === "/questions";
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        (asking ? state.questions : state.notices).push(structuredClone(body));
        const valid = asking
          ? typeof body.question === "string" &&
            Array.isArray(body.options) &&
            body.options.every((o) => typeof o === "string") &&
            (body.allowOther === undefined || typeof body.allowOther === "boolean")
          : typeof body.text === "string";
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          !valid ||
          Object.keys(body).some((k) => !(asking ? ASK_KEYS : NOTICE_KEYS).includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        const knobs = asking ? state.question : state.notice;
        if (knobs.status !== undefined) {
          return json(res, knobs.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (state.endedTurns.has(body.eventId)) {
          return json(res, 404, {
            error: { code: "unknown_turn", message: `turn ended ${FAKE_ERROR_CANARY}` },
          });
        }
        const fallback = asking
          ? { ok: true, questionId: FAKE_QUESTION_ID, cardMessageId: FAKE_QUESTION_CARD }
          : { ok: true, noticeId: FAKE_NOTICE_ID, delivered: true };
        return json(res, 200, knobs.answer ?? fallback);
      }
      if (req.method === "POST" && route === "/watch-reports") {
        // ADR-0157: only the turn's ids and the report; the real API decides what is told.
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        state.watchReports.push(structuredClone(body));
        if (!Array.isArray(body.items) || Object.keys(body).some((k) => !WATCH_REPORT_KEYS.includes(k))) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        if (state.watchReport.status !== undefined) {
          return json(res, state.watchReport.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        }
        return json(
          res,
          200,
          state.watchReport.answer ?? { ok: true, told: body.items.length, held: 0, known: 0 },
        );
      }
      if (req.method === "POST" && route === "/pulse-reports") {
        // ADR-0198: only the turn's ids and the report; the real API decides whether its message is sent.
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        state.pulseReports.push(structuredClone(body));
        if (Object.keys(body).some((k) => !PULSE_REPORT_KEYS.includes(k)))
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        if (state.pulseReport.status !== undefined)
          return json(res, state.pulseReport.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        return json(res, 200, state.pulseReport.answer ?? { ok: true });
      }
      if (req.method === "POST" && route === "/files/send") {
        // 07.25 (D-06): only the turn's ids, the name and the content; the real API decides the turn, the tool, the caps
        // and outside content, stores the bytes and attaches them to the turn's reply.
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        state.fileSends.push(structuredClone(body));
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          typeof body.name !== "string" ||
          typeof body.content !== "string" ||
          Object.keys(body).some((k) => !FILE_SEND_KEYS.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        if (state.fileSend.status !== undefined) {
          return json(res, state.fileSend.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (state.endedTurns.has(body.eventId)) {
          return json(res, 404, {
            error: { code: "unknown_turn", message: `turn ended ${FAKE_ERROR_CANARY}` },
          });
        }
        return json(
          res,
          200,
          state.fileSend.answer ?? {
            ok: true,
            attachmentId: FAKE_FILE_SEND_ID,
            name: body.name,
            size: Buffer.byteLength(body.content, "utf8"),
          },
        );
      }
      const reminderRoute: FakeReminderRoute | undefined =
        route === "/reminders"
          ? "create"
          : route === "/reminders/list"
            ? "list"
            : route === "/reminders/cancel"
              ? "cancel"
              : undefined;
      if (req.method === "POST" && reminderRoute) {
        // 07.24 (D-19): only the turn's ids and the reminder's own fields; the real API takes the owner from the stored
        // turn and decides everything (created or proposed included).
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const records = {
          create: state.reminderCreates,
          list: state.reminderLists,
          cancel: state.reminderCancels,
        }[reminderRoute];
        records.push(structuredClone(body));
        const valid =
          reminderRoute === "create"
            ? (body.kind === "notice" || body.kind === "agent_run") &&
              typeof body.name === "string" &&
              !!body.when &&
              typeof body.when === "object" &&
              [body.note, body.prompt, body.boardId].every((v) => v === undefined || typeof v === "string")
            : reminderRoute === "cancel"
              ? typeof body.automationId === "string"
              : true;
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          !valid ||
          Object.keys(body).some((k) => !REMINDER_KEYS[reminderRoute].includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        const knobs = state.reminders;
        if (knobs.status !== undefined) {
          return json(res, knobs.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (state.endedTurns.has(body.eventId)) {
          return json(res, 404, {
            error: { code: "unknown_turn", message: `turn ended ${FAKE_ERROR_CANARY}` },
          });
        }
        const fallback =
          reminderRoute === "list"
            ? { ok: true, items: [] }
            : reminderRoute === "cancel"
              ? { ok: true }
              : body.kind === "agent_run"
                ? { ok: true, status: "proposed", approvalId: FAKE_REMINDER_APPROVAL_ID }
                : { ok: true, status: "created", automationId: FAKE_REMINDER_ID };
        return json(res, 200, knobs.answers?.[reminderRoute] ?? fallback);
      }
      if (req.method === "POST" && Object.hasOwn(backgroundRoutes, route)) {
        const schema = backgroundRoutes[route as keyof typeof backgroundRoutes];
        const body = await readJson(req);
        const parsed = schema.safeParse(body);
        if (!parsed.success)
          return json(res, 400, { error: { code: "bad_request", message: "Invalid background request" } });
        const laneId = req.headers["x-ocw-private-lane"],
          connectionId = req.headers["x-ocw-private-connection"];
        const binding =
          typeof laneId === "string" && typeof connectionId === "string" ? { laneId, connectionId } : null;
        if ((route === "/subagents/result") !== !!binding || state.endedTurns.has(parsed.data.eventId))
          return json(res, 404, { error: { code: "unknown_turn", message: "Unknown turn" } });
        state.backgroundCalls.push({ route, body: parsed.data, ...binding });
        const answer =
          route === "/missions/propose"
            ? { missionId: randomUUID(), version: 1 }
            : route === "/missions/progress"
              ? { version: 2, met: 1 }
              : route === "/subagents/list"
                ? { items: [] }
                : route === "/subagents/result"
                  ? { status: "complete" }
                  : {
                      status: route === "/subagents/stop" ? "stopped" : "queued",
                      helperId: "helperId" in parsed.data ? parsed.data.helperId : randomUUID(),
                    };
        return json(res, 200, state.backgroundAnswers.get(route) ?? { ok: true, ...answer });
      }
      const taskRoute = /^\/tasks\/(start|continue|finish)$/u.exec(route)?.[1] as FakeTaskRoute | undefined;
      if (req.method === "POST" && taskRoute) {
        // 07.17.1.1.2 (PD-04, P6): only the turn's ids and the bot's own fields; the real API derives the rest.
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        state.taskCalls.push({ route: taskRoute, body: structuredClone(body) });
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          Object.keys(body).some((k) => !TASK_KEYS[taskRoute].includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        const knobs = state.tasks;
        if (knobs.status !== undefined) {
          return json(res, knobs.status, {
            error: { code: "internal", message: `failed by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (state.endedTurns.has(body.eventId)) {
          return json(res, 404, {
            error: { code: "unknown_turn", message: `turn ended ${FAKE_ERROR_CANARY}` },
          });
        }
        return json(res, 200, knobs.answers?.[taskRoute] ?? fakeTaskAnswer(taskRoute));
      }
      if (req.method === "POST" && route === "/attachments/read") {
        // 07.15 (D-03): only the turn's ids and the attachment id; the real API derives everything else.
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const at = state.attachments;
        at.calls.push({ ...body });
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          typeof body.attachmentId !== "string" ||
          Object.keys(body).some((k) => !ATTACHMENT_READ_KEYS.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        if (at.noTrigger) {
          return json(res, 403, {
            error: { code: "no_trigger", message: `turn ended ${FAKE_ERROR_CANARY}` },
          });
        }
        return json(
          res,
          200,
          at.results[body.attachmentId] ?? {
            kind: "refused",
            attachmentId: body.attachmentId,
            code: "not_found",
            sentence: ATTACHMENT_NOT_FOUND_SENTENCE,
          },
        );
      }
      const browserRoute = /^\/browser\/(open|snapshot|act|screenshot|wait|signin|close)$/u.exec(route)?.[1];
      if (req.method === "POST" && browserRoute) {
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const br = state.browser;
        br.calls.push({ route: browserRoute, body: { ...body } });
        const allowed = BROWSER_BODY_KEYS[browserRoute] ?? [];
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          Object.keys(body).some((k) => !allowed.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        if (br.refusal) {
          return json(res, confinedRefusalStatus(br.refusal), {
            error: { code: br.refusal, message: `refused by test ${FAKE_ERROR_CANARY}` },
          });
        }
        return json(res, 200, br.results[browserRoute] ?? fakeBrowserResult(browserRoute, body));
      }
      if (req.method === "POST" && route === "/consultations") {
        // 07.7: record the body; 400 for any key beyond the contract's (the API takes everything else from the turn).
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        state.consultations.push({ ...body });
        if (
          ["eventId", "agentId", "target", "question", "idempotencyKey"].some(
            (k) => typeof body[k] !== "string",
          ) ||
          Object.keys(body).some((k) => !(CONSULT_KEYS as readonly string[]).includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        if (state.consultOutcome) return json(res, state.consultOutcome.status, state.consultOutcome.body);
        const key = `${String(body.agentId)}\u0000${String(body.idempotencyKey)}`;
        let hop = consultHops.get(key);
        if (!hop) {
          hop = { chainId: randomUUID(), hopId: randomUUID(), questionMessageId: randomUUID() };
          consultHops.set(key, hop);
        }
        const handle = state.agents.find((a) => a.id === body.target)?.handle ?? "the bot";
        return json(res, 200, {
          ok: true,
          ...hop,
          sentence: `Question sent to @${handle}. Their answer will arrive as a new message in this thread. Tell the person in one line that you are checking.`,
        });
      }
      const turnDone = /^\/turns\/([^/]+)\/done$/u.exec(route);
      if (req.method === "POST" && turnDone) {
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const status = state.turnDoneStatus;
        state.turnsDone.push({
          eventId: decodeURIComponent(turnDone[1] ?? ""),
          agentId: body.agentId,
          outcome: body.outcome,
          status,
        });
        if (status >= 400) {
          return json(res, status, { error: { code: "test_failure", message: `done ${FAKE_ERROR_CANARY}` } });
        }
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && (route === "/automations/propose" || route === "/records/update")) {
        // 07.6: record the body; 400 for any key beyond the contract's (a conversation, a person, a record id, a hash).
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const propose = route === "/automations/propose";
        const auto = state.automations;
        (propose ? auto.proposals : auto.recordUpdates).push({ ...body });
        const allowed: readonly string[] = propose ? AUTOMATION_PROPOSE_KEYS : RECORD_UPDATE_KEYS;
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          Object.keys(body).some((k) => !allowed.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        const refusal = propose ? auto.proposeRefusal : auto.recordRefusal;
        if (refusal) {
          return json(res, refusal.status, { ok: false, code: refusal.code, sentence: refusal.sentence });
        }
        if (propose) {
          const name = typeof body.name === "string" ? body.name : "it";
          return json(res, 200, {
            ok: true,
            approvalId: randomUUID(),
            sentence: `I posted a card proposing “${name}”. The person has to confirm it. Tell them in one short sentence, without repeating the details.`,
          });
        }
        return json(res, 200, { ok: true, code: null, sentence: "Updated SO-10442 in ERP." });
      }
      const workZoneRoute =
        route === "/work-zone/projects"
          ? "projects"
          : route === "/work-zone/proposals"
            ? "proposals"
            : undefined;
      if (req.method === "POST" && workZoneRoute) {
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        const wz = state.workZone;
        (workZoneRoute === "projects" ? wz.projectLists : wz.proposals).push({ ...body });
        const allowed: readonly string[] = WORK_ZONE_BODY_KEYS[workZoneRoute];
        const required = workZoneRoute === "proposals" ? ["projectId", "deviceId", "prompt"] : [];
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          required.some((k) => typeof body[k] !== "string") ||
          Object.keys(body).some((k) => !allowed.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request", message: `bad body ${FAKE_ERROR_CANARY}` } });
        }
        if (workZoneRoute === "projects") return json(res, 200, { projects: wz.projects });
        if (wz.refused === "unknown_turn") {
          return json(res, 404, {
            error: { code: "unknown_turn", message: `refused by test ${FAKE_ERROR_CANARY}` },
          });
        }
        if (wz.refused) return json(res, 200, { refused: wz.refused });
        const key = JSON.stringify([
          body.eventId,
          body.projectId,
          body.deviceId,
          body.prompt,
          body.runtime ?? null,
        ]);
        const known = workZoneApprovals.get(key);
        const approvalId = known ?? randomUUID();
        workZoneApprovals.set(key, approvalId);
        return json(res, 200, { approvalId, created: !known });
      }
      const memoryRoute = /^\/memory\/(list|read|write|propose)$/u.exec(route)?.[1] as
        | MemoryRoute
        | undefined;
      if (req.method === "POST" && memoryRoute) {
        const body = ((await readJson(req)) ?? {}) as Record<string, unknown>;
        state.memoryCalls.push({ route: memoryRoute, body });
        const allowed = MEMORY_BODY_KEYS[memoryRoute];
        if (
          typeof body.eventId !== "string" ||
          typeof body.agentId !== "string" ||
          Object.keys(body).some((k) => !allowed.includes(k))
        ) {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        if (state.endedTurns.has(body.eventId)) {
          state.memoryNoTriggers.push({ route: memoryRoute, eventId: body.eventId });
          return json(res, 403, { error: { code: "no_trigger", message: "This call answers no live turn" } });
        }
        const forced = state.memoryRefusals.get(body.eventId);
        if (forced) return json(res, 200, { refused: forced });
        const key = (p: unknown) => String(p).normalize("NFC").toLowerCase();
        const find = (scope: unknown, p: unknown) =>
          state.memoryFileStore.find((f) => f.scope === scope && key(f.path) === key(p));
        if (memoryRoute === "list") {
          if (body.scope === undefined) return json(res, 200, { scopes: state.memoryScopes });
          const folder = typeof body.folder === "string" ? key(body.folder) : "";
          const files = state.memoryFileStore
            .filter((f) => f.scope === body.scope && key(f.path).startsWith(folder))
            .map((f) => ({
              id: memoryFileId(f),
              scopeId: f.scope,
              path: f.path,
              version: f.version,
              bytes: Buffer.byteLength(f.content),
              updatedAt: new Date(0).toISOString(),
              updatedBy: { kind: "agent", id: body.agentId, displayName: "fake", onBehalfOf: null },
            }));
          return json(res, 200, { files });
        }
        if (memoryRoute === "read") {
          const file = find(body.scope, body.path);
          if (!file) return json(res, 200, { refused: "not_found" });
          return json(res, 200, { file: { path: file.path, version: file.version, content: file.content } });
        }
        if (memoryRoute === "write") {
          if (body.scope !== "personal" && body.scope !== "agent")
            return json(res, 200, { refused: "own_scope_only" });
          const file = find(body.scope, body.path);
          const content = String(body.content);
          if (body.mode === "replace" && file && body.expectedVersion !== file.version) {
            return json(res, 200, { refused: "version_conflict" });
          }
          if (!file) {
            const created = { scope: body.scope, path: String(body.path), version: 1, content };
            state.memoryFileStore.push(created);
            return json(res, 200, { fileId: memoryFileId(created), version: 1 });
          }
          file.content =
            body.mode === "append"
              ? `${file.content}${file.content.endsWith("\n") || !file.content ? "" : "\n"}${content}`
              : content;
          file.version++;
          return json(res, 200, { fileId: memoryFileId(file), version: file.version });
        }
        const proposed = String(body.content);
        if (/sk-[A-Za-z0-9_-]{16,}/u.test(proposed)) return json(res, 200, { refused: "secret_detected" });
        const emails = proposed.match(/[^\s@]+@[^\s@]+\.[a-z]{2,}/giu) ?? [];
        const approvalId = randomUUID();
        // The turn's conversation, as the real API reads it from the stored turn (only a published one here).
        const delivered = state.events.find(
          (e) => e.type === "agent.mention.v1" && e.data.eventId === body.eventId,
        )?.data as
          | {
              conversation?: { id?: string };
              thread?: { rootMessageId?: string | null };
              message?: { id?: string };
            }
          | undefined;
        if (delivered?.conversation?.id && delivered.message?.id) {
          const op = String(body.op);
          const title = `${op === "create" ? "Create" : op === "replace" ? "Rewrite" : "Append to"} ${String(body.path)}`;
          state.approvalCards.push({
            approvalId,
            messageId: randomUUID(),
            eventId: body.eventId,
            agentId: body.agentId,
            conversationId: delivered.conversation.id,
            threadRootId: delivered.thread?.rootMessageId ?? null,
            inReplyToMessageId: delivered.message.id,
            platformOwned: true,
            card: {
              kind: "approval",
              title,
              status: "pending",
              fields: [
                { label: "Readers", value: `${state.memoryReaderCount} people` },
                { label: "Found", value: emails.length > 0 ? "Email" : "Nothing" },
              ],
              actions: [{ kind: "open", label: "Review changes", target: `/memory/proposals/${approvalId}` }],
              summary: proposed
                .split("\n")
                .map((l) => `+ ${l}`)
                .join("\n"),
            },
          });
        }
        return json(res, 200, {
          approvalId,
          findings:
            emails.length > 0
              ? [
                  {
                    kind: "email",
                    severity: "warn",
                    source: "builtin",
                    count: emails.length,
                    samples: [],
                    lines: [],
                  },
                ]
              : [],
          readerCount: state.memoryReaderCount,
        });
      }
      if (req.method === "POST" && route === "/cards") {
        const body = (await readJson(req)) as AgentChannelPostCard;
        if (
          !body.agentId ||
          !body.conversationId ||
          !("threadRootId" in body) ||
          typeof body.idempotencyKey !== "string" ||
          body.idempotencyKey.length < 8 ||
          !body.card?.summary
        ) {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        if (!state.agents.some((a) => a.id === body.agentId)) {
          return json(res, 404, { error: { code: "agent_not_found" } });
        }
        const same = state.cards.find(
          (c) => c.agentId === body.agentId && c.idempotencyKey === body.idempotencyKey,
        );
        if (same) return json(res, 200, { messageId: same.messageId, created: false, version: same.version });
        const stored: StoredCard = { ...body, messageId: randomUUID(), version: 1 };
        state.cards.push(stored);
        return json(res, 201, { messageId: stored.messageId, created: true, version: 1 });
      }
      const cardMatch = /^\/cards\/([^/]+)$/u.exec(route);
      if (req.method === "PATCH" && cardMatch?.[1]) {
        const messageId = decodeURIComponent(cardMatch[1]);
        const body = (await readJson(req)) as AgentChannelPatchCard;
        const card = state.cards.find((c) => c.messageId === messageId);
        const status = !card
          ? 404
          : card.agentId !== body.agentId
            ? 403
            : card.version !== body.patch?.expectedVersion
              ? 409
              : 200;
        state.cardPatches.push({ ...body, messageId, status });
        if (status === 404) return json(res, 404, { error: { code: "card_not_found" } });
        if (status === 403) return json(res, 403, { error: { code: "not_card_author" } });
        if (status === 409) return json(res, 409, { error: { code: "card_version_conflict" } });
        const c = card as StoredCard;
        c.version++;
        return json(res, 200, { messageId, version: c.version });
      }
      if (req.method === "POST" && route === "/board/read") {
        const body = (await readJson(req)) as { eventId?: string; agentId?: string };
        if (!body.eventId || !body.agentId) return json(res, 400, { error: { code: "bad_request" } });
        state.boardReads.push(body.eventId);
        const turnCard = state.boardTurnCards.get(body.eventId);
        const card = state.boardCards.find((c) => c.messageId === turnCard);
        return json(res, 200, {
          board: {
            conversationId: FAKE_BOARD_ID,
            templateId: null,
            prefix: null,
            namingRule: null,
            fields: [],
            version: 1,
          },
          columns: FAKE_BOARD_COLUMNS,
          card: card ? boardCardOut(card) : null,
        });
      }
      if (req.method === "POST" && route === "/board/cards") {
        const body = (await readJson(req)) as AgentChannelBoardCreateCard;
        if (
          !body.eventId ||
          !body.agentId ||
          typeof body.idempotencyKey !== "string" ||
          !(body.title || body.description)
        ) {
          return json(res, 400, { error: { code: "bad_request" } });
        }
        const same = state.boardCards.find(
          (c) => c.agentId === body.agentId && c.idempotencyKey === body.idempotencyKey,
        );
        if (same) return json(res, 200, { card: boardCardOut(same) });
        const stored: StoredBoardCard = {
          ...body,
          messageId: randomUUID(),
          columnId: body.columnId ?? (FAKE_BOARD_COLUMNS[0] as { id: string }).id,
          waitingOn: body.waitingOn ?? "none",
          version: 1,
        };
        state.boardCards.push(stored);
        return json(res, 201, { card: boardCardOut(stored) });
      }
      const boardCardMatch = /^\/board\/cards\/([^/]+)$/u.exec(route);
      if (req.method === "PATCH" && boardCardMatch?.[1]) {
        const messageId = decodeURIComponent(boardCardMatch[1]);
        const body = (await readJson(req)) as AgentChannelBoardPatchCard & Record<string, unknown>;
        const card = state.boardCards.find((c) => c.messageId === messageId);
        const text = ["title", "description", "fields"].some((k) => k in body);
        const status = text ? 403 : !card ? 404 : card.version !== body.expectedVersion ? 409 : 200;
        state.boardPatches.push({ ...body, messageId, status });
        if (status === 403) return json(res, 403, { error: { code: "not_author" } });
        if (status === 404) return json(res, 404, { error: { code: "card_not_in_board" } });
        // Like the real API: the current card in `details.card` (07.17 D-06: a tainted turn retries with its version).
        if (status === 409) {
          return json(res, 409, {
            error: {
              code: "board_card_version_conflict",
              details: { card: boardCardOut(card as StoredBoardCard) },
            },
          });
        }
        const c = card as StoredBoardCard;
        if (body.move) c.columnId = body.move.columnId;
        if (body.waitingOn) c.waitingOn = body.waitingOn;
        c.version++;
        return json(res, 200, { card: boardCardOut(c) });
      }
      if (req.method === "POST" && route === "/typing") {
        state.typing.push((await readJson(req)) as AgentChannelTyping);
        return json(res, 200, { ok: true });
      }
      if (req.method === "POST" && route === "/runtime") {
        state.runtimeReports.push((await readJson(req)) as AgentChannelRuntimeReport);
        return json(res, 200, { ok: true });
      }
      const statusMatch = /^\/agents\/([^/]+)\/status$/u.exec(route);
      if (req.method === "POST" && statusMatch?.[1]) {
        const agentId = decodeURIComponent(statusMatch[1]);
        const body = (await readJson(req)) as AgentChannelStatusReport;
        const agent = state.agents.find((a) => a.id === agentId);
        if (!agent) return json(res, 404, { error: { code: "agent_not_found" } });
        state.statusReports.push({ agentId, ...body });
        if (agent.status !== "disabled") agent.status = body.status;
        return json(res, 200, agent);
      }
      return json(res, 404, { error: { code: "not_found" } });
    } catch (error) {
      return json(res, 500, { error: { message: error instanceof Error ? error.message : String(error) } });
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== `${BASE}/ws` || !authorized(req)) {
      state.authFailures++;
      socket.write("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (req.headers.origin) {
      socket.write("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.on("close", () => {
        sockets.delete(ws);
        subscribed.delete(ws);
      });
      ws.on("message", (raw) => {
        let frame: { op?: string; topic?: string; afterSeq?: number; privateTurns?: unknown };
        try {
          frame = JSON.parse(raw.toString());
        } catch {
          ws.send(JSON.stringify({ op: "err", code: "bad_frame" }));
          return;
        }
        if (frame.op === "ping") {
          ws.send(JSON.stringify({ op: "pong" }));
          return;
        }
        if (frame.op !== "sub") {
          ws.send(JSON.stringify({ op: "err", code: "bad_frame" }));
          return;
        }
        if (frame.topic !== topic) {
          ws.send(JSON.stringify({ op: "err", code: "forbidden", topic: frame.topic }));
          return;
        }
        const afterSeq = typeof frame.afterSeq === "number" ? frame.afterSeq : null;
        state.subscriptions.push(afterSeq);
        state.steerSubscriptions.push((frame as { caps?: { steer?: unknown } }).caps?.steer === 1);
        state.privateSubscriptions.push(frame.privateTurns);
        if (afterSeq !== null) for (const ev of state.events) if (ev.seq > afterSeq) ws.send(frameFor(ev));
        subscribed.add(ws);
        ws.send(JSON.stringify({ op: "subscribed", topic, lastSeq: state.events.at(-1)?.seq ?? 0 }));
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  const api: FakeAgentChannelApi = {
    url: `http://${opts.host && opts.host !== "0.0.0.0" ? opts.host : "127.0.0.1"}:${address.port}`,
    server,
    token,
    cellId,
    topic,
    get agents() {
      return state.agents;
    },
    set agents(value: CellAgent[]) {
      state.agents = value;
    },
    get providers() {
      return state.providers;
    },
    set providers(value: CellProvider[]) {
      state.providers = value;
    },
    get cellSubscriptions() {
      return state.cellSubscriptions;
    },
    set cellSubscriptions(value: CellSubscription[] | undefined) {
      state.cellSubscriptions = value;
    },
    get webSearchProvider() {
      return state.webSearchProvider;
    },
    set webSearchProvider(value: string | undefined) {
      state.webSearchProvider = value;
    },
    get denyTools() {
      return state.denyTools;
    },
    get toolApprovals() {
      return state.toolApprovals;
    },
    get toolCalls() {
      return state.toolCalls;
    },
    get toolResults() {
      return state.toolResults;
    },
    get memories() {
      return state.memories;
    },
    get refuseMemoryEvents() {
      return state.refuseMemoryEvents;
    },
    get memoryFileStore() {
      return state.memoryFileStore;
    },
    get memoryCalls() {
      return state.memoryCalls;
    },
    get memoryScopes() {
      return state.memoryScopes;
    },
    get memoryReaderCount() {
      return state.memoryReaderCount;
    },
    set memoryReaderCount(value: number) {
      state.memoryReaderCount = value;
    },
    get memoryRefusals() {
      return state.memoryRefusals;
    },
    get approvalCards() {
      return state.approvalCards;
    },
    get memoryNoTriggers() {
      return state.memoryNoTriggers;
    },
    endTurn(eventId) {
      state.endedTurns.add(eventId);
    },
    get cards() {
      return state.cards;
    },
    get cardPatches() {
      return state.cardPatches;
    },
    get boardCards() {
      return state.boardCards;
    },
    get boardPatches() {
      return state.boardPatches;
    },
    get boardReads() {
      return state.boardReads;
    },
    get boardTurnCards() {
      return state.boardTurnCards;
    },
    get connectorCalls() {
      return state.connectorCalls;
    },
    get connectorLists() {
      return state.connectorLists;
    },
    get httpRequests() {
      return state.httpRequests;
    },
    get connectorControl() {
      return state.connectorControl;
    },
    set connectorControl(value: ConnectorControl) {
      state.connectorControl = value;
    },
    get automations() {
      return state.automations;
    },
    get workZone() {
      return state.workZone;
    },
    get sandbox() {
      return state.sandbox;
    },
    get consultations() {
      return state.consultations;
    },
    get turnsDone() {
      return state.turnsDone;
    },
    get browser() {
      return state.browser;
    },
    get attachments() {
      return state.attachments;
    },
    get workSessions() {
      return state.workSessions;
    },
    get conversationOpens() {
      return state.conversationOpens;
    },
    get conversationOpen() {
      return state.conversationOpen;
    },
    set conversationOpen(value: FakeConversationOpen) {
      state.conversationOpen = value;
    },
    get delegationRequests() {
      return state.delegationRequests;
    },
    get chatOpens() {
      return state.chatOpens;
    },
    get chatOpen() {
      return state.chatOpen;
    },
    set chatOpen(value: FakeChatOpen) {
      state.chatOpen = value;
    },
    get questions() {
      return state.questions;
    },
    get question() {
      return state.question;
    },
    set question(value: FakeAskNotice) {
      state.question = value;
    },
    get pulseReports() {
      return state.pulseReports;
    },
    get pulseReport() {
      return state.pulseReport;
    },
    set pulseReport(value: FakeAskNotice) {
      state.pulseReport = value;
    },
    get watchReports() {
      return state.watchReports;
    },
    get watchReport() {
      return state.watchReport;
    },
    set watchReport(value: FakeAskNotice) {
      state.watchReport = value;
    },
    get notices() {
      return state.notices;
    },
    get notice() {
      return state.notice;
    },
    set notice(value: FakeAskNotice) {
      state.notice = value;
    },
    get fileSends() {
      return state.fileSends;
    },
    get fileSend() {
      return state.fileSend;
    },
    set fileSend(value: FakeFileSend) {
      state.fileSend = value;
    },
    get reminderCreates() {
      return state.reminderCreates;
    },
    get reminderLists() {
      return state.reminderLists;
    },
    get reminderCancels() {
      return state.reminderCancels;
    },
    get reminders() {
      return state.reminders;
    },
    set reminders(value: FakeReminders) {
      state.reminders = value;
    },
    get backgroundCalls() {
      return state.backgroundCalls;
    },
    get backgroundAnswers() {
      return state.backgroundAnswers;
    },
    get taskCalls() {
      return state.taskCalls;
    },
    get tasks() {
      return state.tasks;
    },
    set tasks(value: FakeTasks) {
      state.tasks = value;
    },
    get mcpServers() {
      return state.mcpServers;
    },
    set mcpServers(value: CellMcpServer[]) {
      state.mcpServers = value;
    },
    get mcpProbes() {
      return state.mcpProbes;
    },
    get poolHealth() {
      return state.poolHealth;
    },
    get chatTitles() {
      return state.chatTitles;
    },
    get runtimeHeal() {
      return state.runtimeHeal;
    },
    get cellReads() {
      return state.cellReads;
    },
    get plugins() {
      return state.plugins;
    },
    set plugins(value: CellApprovedPlugin[]) {
      state.plugins = value;
    },
    get pluginReports() {
      return state.pluginReports;
    },
    get verifyCalls() {
      return state.verifyCalls;
    },
    get authReports() {
      return state.authReports;
    },
    get authResponder() {
      return state.authResponder;
    },
    set authResponder(fn: (report: AgentChannelProviderAuthReport) => number) {
      state.authResponder = fn;
    },
    get events() {
      return state.events;
    },
    get messages() {
      return state.messages;
    },
    get messageAttempts() {
      return state.messageAttempts;
    },
    get typing() {
      return state.typing;
    },
    get statusReports() {
      return state.statusReports;
    },
    get runtimeReports() {
      return state.runtimeReports;
    },
    get steerSubscriptions() {
      return state.steerSubscriptions;
    },
    get privateSubscriptions() {
      return state.privateSubscriptions;
    },
    get subscriptions() {
      return state.subscriptions;
    },
    get authFailures() {
      return state.authFailures;
    },
    publish(type, data) {
      // Like the API: an install / uninstall command moves its row (installing / uninstalling) before it is sent.
      const row = state.plugins.find((p) => p.pluginRowId === data.pluginRowId);
      if (row && type === "plugin.install.v1") row.status = "installing";
      if (row && type === "plugin.uninstall.v1") row.status = "uninstalling";
      if (row && typeof data.flowId === "string" && type.startsWith("plugin.")) {
        pluginFlows.set(row.pluginRowId, data.flowId);
      }
      const seq = (state.events.at(-1)?.seq ?? 0) + 1;
      const ev: StoredEvent = { seq, type, data: { ...data, type, organizationId: cellId, cellId, seq } };
      state.events.push(ev);
      for (const ws of subscribed) ws.send(frameFor(ev));
      return ev;
    },
    publishMention(input) {
      return api.publish("agent.mention.v1", input as unknown as Record<string, unknown>);
    },
    updateCell(next, reason = "agent.updated", agentId = null) {
      if (next.agents) state.agents = next.agents;
      if (next.providers) state.providers = next.providers;
      if (next.subscriptions) state.cellSubscriptions = next.subscriptions;
      if (next.mcpServers) state.mcpServers = next.mcpServers;
      return api.publish("cell.config.changed", { reason: reason ?? "agent.updated", agentId });
    },
    failNextPosts(n, status = 503) {
      failures = { n, status };
    },
    dropConnections() {
      for (const ws of sockets) ws.terminate();
    },
    sendResync() {
      for (const ws of subscribed) ws.send(JSON.stringify({ op: "resync", topic }));
    },
    openSockets: () => subscribed.size,
    async waitFor(fn, timeoutMs = 12_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = fn();
        if (value) return value as never;
        if (Date.now() > deadline) throw new Error("waitFor timed out");
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    async close() {
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return api;
}
