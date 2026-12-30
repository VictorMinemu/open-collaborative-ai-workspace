import {
  ACCOUNT_LIST_LIMITS,
  AGENT_CHANNEL_BASE_PATH,
  type AgentChannelApiDraft,
  AgentChannelApiDraftResponse,
  type AgentChannelApprovalDenial,
  AgentChannelApprovalRefusalDetails,
  type AgentChannelAsk,
  AgentChannelAskResponse,
  type AgentChannelAttachmentRead,
  AgentChannelAttachmentReadResponse,
  type AgentChannelAutomationPropose,
  AgentChannelAutomationProposeResponse,
  AgentChannelBackgroundResult,
  AgentChannelBackgroundResultResponse,
  AgentChannelBoardCard,
  AgentChannelBoardCardResponse,
  type AgentChannelBoardCreateCard,
  type AgentChannelBoardPatchCard,
  type AgentChannelBoardRead,
  AgentChannelBoardReadResponse,
  type AgentChannelChatOpen,
  AgentChannelChatOpenResponse,
  AgentChannelChatTitleResult,
  AgentChannelCompactionResult,
  type AgentChannelConnect,
  type AgentChannelConnections,
  AgentChannelConnectionsResponse,
  type AgentChannelConnectorCall,
  AgentChannelConnectorCallResponse,
  type AgentChannelConnectorFind,
  AgentChannelConnectorFindResponse,
  type AgentChannelConnectorList,
  AgentChannelConnectorListResponse,
  AgentChannelConnectResponse,
  type AgentChannelConsultRequest,
  AgentChannelConsultResponse,
  type AgentChannelContextRead,
  AgentChannelContextReadResponse,
  type AgentChannelConversationOpen,
  AgentChannelConversationOpenResponse,
  AgentChannelDelegate,
  type AgentChannelFileSend,
  AgentChannelFileSendResponse,
  AgentChannelFolderGrant,
  type AgentChannelHttpRequest,
  AgentChannelHttpResponse,
  AgentChannelLocalFolder,
  AgentChannelLocalFolderResult,
  type AgentChannelMcpProbeResult,
  type AgentChannelMemoryList,
  AgentChannelMemoryListResponse,
  type AgentChannelMemoryPropose,
  AgentChannelMemoryProposeResponse,
  type AgentChannelMemoryRead,
  AgentChannelMemoryReadResponse,
  type AgentChannelMemorySave,
  AgentChannelMemorySaveResponse,
  type AgentChannelMemorySearch,
  type AgentChannelMemoryWrite,
  AgentChannelMemoryWriteResponse,
  AgentChannelMiniAppChange,
  AgentChannelMiniAppChangeResponse,
  AgentChannelMiniAppDraft,
  AgentChannelMiniAppDraftResponse,
  AgentChannelMiniAppQuery,
  AgentChannelMiniAppQueryResponse,
  AgentChannelMissionProgress,
  AgentChannelMissionProgressResponse,
  AgentChannelMissionPropose,
  AgentChannelMissionProposeResponse,
  type AgentChannelNotice,
  AgentChannelNoticeResponse,
  type AgentChannelPatchCard,
  AgentChannelPatchCardResponse,
  type AgentChannelPluginReport,
  type AgentChannelPoolHealthReport,
  type AgentChannelPostCard,
  AgentChannelPostCardResponse,
  type AgentChannelPostMessage,
  AgentChannelPostMessageResponse,
  AgentChannelPrivateAdmission,
  AgentChannelPrivateAdmit,
  type AgentChannelProfilePropose,
  AgentChannelProfileProposeResponse,
  type AgentChannelProviderAuthReport,
  type AgentChannelReact,
  AgentChannelReactResponse,
  type AgentChannelRecall,
  type AgentChannelRecordUpdate,
  AgentChannelRecordUpdateResponse,
  type AgentChannelReminderCancel,
  AgentChannelReminderCancelResponse,
  type AgentChannelReminderCreate,
  AgentChannelReminderCreateResponse,
  type AgentChannelReminderList,
  AgentChannelReminderListResponse,
  type AgentChannelResearchFinish,
  type AgentChannelResearchNote,
  type AgentChannelResearchPlan,
  AgentChannelResearchResponse,
  type AgentChannelResearchStart,
  AgentChannelRuntimeHealReport,
  type AgentChannelRuntimeReport,
  type AgentChannelSearch,
  AgentChannelSentenceAnswer,
  type AgentChannelSkillChange,
  type AgentChannelSkillDraft,
  AgentChannelSkillDraftResponse,
  type AgentChannelSkillFind,
  AgentChannelSkillFindResponse,
  type AgentChannelSkillRead,
  AgentChannelSkillReadResponse,
  type AgentChannelStatusReport,
  AgentChannelSubagentLaunch,
  AgentChannelSubagentLaunchResponse,
  AgentChannelSubagentList,
  AgentChannelSubagentListResponse,
  AgentChannelSubagentResult,
  AgentChannelSubagentResultResponse,
  AgentChannelSubagentSend,
  AgentChannelSubagentSendResponse,
  AgentChannelSubagentStop,
  AgentChannelSubagentStopResponse,
  type AgentChannelSubscriptionModels,
  type AgentChannelTaskContinue,
  AgentChannelTaskContinueResponse,
  type AgentChannelTaskFinish,
  AgentChannelTaskFinishResponse,
  type AgentChannelTaskStart,
  AgentChannelTaskStartResponse,
  type AgentChannelToolCallApproval,
  AgentChannelToolCallDecision,
  type AgentChannelToolCallRequest,
  type AgentChannelToolCallResult,
  type AgentChannelTurnDone,
  type AgentChannelTurnSteerReport,
  type AgentChannelTyping,
  type AgentChannelWatchReport,
  AgentChannelWatchReportResponse,
  type AgentChannelWebRead,
  type AgentChannelWebSearch,
  type AgentChannelWorkSessionDownload,
  AgentChannelWorkSessionDownloadResponse,
  type AgentChannelWorkSessionPrompt,
  AgentChannelWorkSessionPromptResponse,
  type AgentChannelWorkSessionRead,
  AgentChannelWorkSessionReadResponse,
  type AgentChannelWorkSessionStart,
  AgentChannelWorkSessionStartResponse,
  type AgentChannelWorkSessionStop,
  AgentChannelWorkSessionStopResponse,
  type AgentChannelWorkSessionUpload,
  AgentChannelWorkSessionUploadResponse,
  type AgentChannelWorkZoneProjects,
  AgentChannelWorkZoneProjectsResponse,
  type AgentChannelWorkZonePropose,
  AgentChannelWorkZoneProposeResponse,
  AgentUsageClaim,
  AgentUsageGrant,
  AgentUsageReceipt,
  BOT_FILE_LIMITS,
  BROWSER_TIMEOUTS_MS,
  BROWSER_TOOL_NAMES,
  BROWSER_TOOL_RESPONSES,
  BROWSER_TOOL_ROUTES,
  type BrowserToolBodies,
  type BrowserToolName,
  type BrowserToolResponses,
  CellSnapshot,
  DelegateResult,
  ExternalClaim,
  ExternalClaimResult,
  ExternalGenerate,
  ExternalResult,
  FolderWrite,
  HR_TOOL_LIMITS,
  HrToolAnswer,
  type HrToolBody,
  type HrToolName,
  SANDBOX_TIMEOUTS_MS,
  SANDBOX_TOOL_RESPONSES,
  SANDBOX_TOOL_ROUTES,
  type SandboxToolBodies,
  type SandboxToolName,
  type SandboxToolResponses,
  SEARCH_ROUTES,
  SearchToolResponse,
  type TurnActivityReport,
  WHATSAPP_VIEW,
  WHATSAPP_VIEW_HEADER,
  type WhatsAppDraftRequest,
  WhatsAppDraftResponse,
  type WhatsAppReadRequest,
  WhatsAppReadResponse,
  WorkProjectToolAnswer,
} from "./agent-channel-protocol.js";
import { backoffDelayMs, sleep } from "./backoff.js";
import { consentHeader, noteConsent } from "./consent-header.js";
import {
  type AgentChannelApprovalAnswer,
  AgentChannelApprovalAnswerResponse,
  type AgentChannelAutomationManage,
  AgentChannelAutomationManageResponse,
  type AgentChannelSettings,
  AgentChannelSettingsResponse,
  type AgentChannelWorkStatus,
  AgentChannelWorkStatusResponse,
  type AgentChannelWorkZoneControl,
  AgentChannelWorkZoneControlResponse,
  type AgentChannelWorkZoneSessions,
  AgentChannelWorkZoneSessionsResponse,
} from "./workspace-protocol.js";

/** Process-wide brand of an `AgentChannelHttpError`, shared by every module instance of this plugin. */
const HTTP_ERROR_BRAND = Symbol.for("ocw.openclaw-channel.agent-channel-http-error");

export class AgentChannelHttpError extends Error {
  readonly [HTTP_ERROR_BRAND] = true;

  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
    /** The API's machine error code (`error.code`), when the body carried a well-formed one. Never free text. */
    readonly code?: string,
    /** 07.5: the approval a 409 `approval_required` / `approval_pending` waits on (`error.details.approval`), if valid. */
    readonly approval?: AgentChannelToolCallApproval,
    /** 07.5-11: who denied a 409 `approval_denied` and their note (`error.details.denial`), if valid. */
    readonly denial?: AgentChannelApprovalDenial,
    /** 07.6: a refusal whose body carries the server's sentence (`{ok: false, code, sentence}`), if well-formed. */
    readonly answer?: AgentChannelSentenceAnswer,
    /**
     * 07.17 (D-06): the current card of a 409 `board_card_version_conflict` (`error.details.card`), if well-formed: a
     * board move on a turn that may not read the board retries once with its version.
     */
    readonly conflictCard?: AgentChannelBoardCard,
    readonly accounts?: string[],
    /** 07.41-22 follow-up: a 409 `account_choice_required` whose card the API posted (`error.details.asked === true`). */
    readonly choiceAsked?: boolean,
    /** ADR-0166: the model itself names one of `accounts` and calls again (`error.details.nameIt === true`). */
    readonly nameIt?: boolean,
    /** ADR-0191: how many accounts are not among `accounts`. */
    readonly accountsNotShown?: number,
  ) {
    super(message);
    this.name = "AgentChannelHttpError";
  }

  /**
   * OpenClaw loads this plugin once per registry (boot, discovery, tool-discovery; see active-account.ts), so the
   * shared client's errors can come from another module instance than the tool that catches them. `instanceof`
   * therefore matches the brand, not the class identity; otherwise every API refusal (403 `no_trigger`, 409 …) read
   * as "the workspace could not be reached" in a real cell (07.2-15 container smoke, scenario memory-files).
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    return (
      typeof value === "object" &&
      value !== null &&
      (value as { [HTTP_ERROR_BRAND]?: unknown })[HTTP_ERROR_BRAND] === true
    );
  }
}

/** `error.code` of an API error body: a short snake_case code, or undefined (never any other body content). */
export function errorCodeOf(body: string): string | undefined {
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } } | null)?.error?.code;
    return typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** The well-formed `error.details` of an API approval refusal (07.5), else undefined. */
function refusalDetailsOf(body: string): AgentChannelApprovalRefusalDetails | undefined {
  try {
    const details = (JSON.parse(body) as { error?: { details?: unknown } } | null)?.error?.details;
    const parsed = AgentChannelApprovalRefusalDetails.safeParse(details);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** 07.41-22 follow-up: the API posted the account choice card (`error.details.asked` is literally `true`). */
export function choiceAskedOf(body: string): boolean {
  try {
    return (
      (JSON.parse(body) as { error?: { details?: { asked?: unknown } } } | null)?.error?.details?.asked ===
      true
    );
  } catch {
    return false;
  }
}

/** ADR-0166: several accounts could make this change and the call named none (`error.details.nameIt`). */
export function nameItOf(body: string): boolean {
  try {
    return (
      (JSON.parse(body) as { error?: { details?: { nameIt?: unknown } } } | null)?.error?.details?.nameIt ===
      true
    );
  } catch {
    return false;
  }
}

/** The account names a refusal carries, in both of its lists, and how many it leaves out (ADR-0191). */
function accountNames(body: string): { names: string[]; notShown: number } | undefined {
  try {
    const details = JSON.parse(body)?.error?.details;
    const namesOf = (list: unknown, max: number) =>
      Array.isArray(list) && list.length <= max && list.every((v) => typeof v === "string" && v.length <= 60)
        ? (list as string[])
        : undefined;
    const names = namesOf(details?.accounts, ACCOUNT_LIST_LIMITS.accounts);
    if (!names) return undefined;
    const notShown: unknown = details.accountsNotShown;
    return {
      names: [...names, ...(namesOf(details.moreAccounts, ACCOUNT_LIST_LIMITS.more) ?? [])],
      notShown: typeof notShown === "number" && Number.isInteger(notShown) && notShown > 0 ? notShown : 0,
    };
  } catch {
    return undefined;
  }
}

/** `error.details.approval` of an API error body when it is a well-formed approval (07.5), else undefined. */
export function approvalOf(body: string): AgentChannelToolCallApproval | undefined {
  return refusalDetailsOf(body)?.approval;
}

/** `error.details.denial` of an API error body when it is a well-formed denial (07.5-11), else undefined. */
export function denialOf(body: string): AgentChannelApprovalDenial | undefined {
  return refusalDetailsOf(body)?.denial;
}

/** The `{ok: false, code, sentence}` body of a refusal (07.6 routes), when well-formed; never any other content. */
export function sentenceAnswerOf(body: string): AgentChannelSentenceAnswer | undefined {
  try {
    const parsed = AgentChannelSentenceAnswer.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** `error.details.card` of a board version conflict (07.17 D-06), when well-formed; never any other content. */
export function conflictCardOf(body: string): AgentChannelBoardCard | undefined {
  try {
    const details = (JSON.parse(body) as { error?: { details?: { card?: unknown } } } | null)?.error?.details;
    const parsed = AgentChannelBoardCard.safeParse(details?.card);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** 408/425/429 and 5xx are retried; every other 4xx is a permanent failure. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * How long the end of a turn (its reply, its done) waits for an API that is away, i.e. restarting for an update. Past it
 * the platform's own lost-turn rule tells the person (ADR-0156).
 */
export const API_OUTAGE_MS = 5 * 60_000;
/** The longest wait between two tries during an outage: an update takes seconds, so the answer lands right after it. */
const OUTAGE_RETRY_MS = 5_000;

/** The API could not be asked (no connection, a timeout, or the proxy in front of it), as opposed to its own answer. */
export function isApiAway(error: unknown): boolean {
  return error instanceof AgentChannelHttpError
    ? error.status === 502 || error.status === 503 || error.status === 504
    : !(error instanceof SyntaxError);
}

export type AgentChannelClientOptions = {
  /** API base, e.g. `http://api:4000`. Paths are appended as `${apiUrl}/agent-channel/v1/...`. */
  apiUrl: string;
  /** Returns the current cell token (re-read on every request so rotated secret files apply). */
  token: () => string;
  fetch?: typeof fetch;
  /** Max attempts for retryable failures (default 6). */
  maxAttempts?: number;
  backoff?: { baseMs?: number; maxMs?: number };
  requestTimeoutMs?: number;
};

export type AgentChannelClient = ReturnType<typeof createAgentChannelClient>;

/**
 * Client budget of a connector call or a keychain request: above the API's 30 s upstream timeout (07.4-11/12), so the
 * API answers `timeout` itself, and inside the cell turn (a 20 s call completes in the real cell, research A4).
 */
export const CONNECTOR_REQUEST_TIMEOUT_MS = 35_000;
/** ADR-0183: a connector call may also save a long answer in the sandbox (15 s at most) before it answers. */
export const CONNECTOR_CALL_TIMEOUT_MS = 55_000;

/** Per-attempt budget of the Work Zone proposal routes (07.5-10): two attempts at most, both idempotent server side. */
export const WORK_ZONE_REQUEST_TIMEOUT_MS = 20_000;
/** ADR-0181: after outside content the API asks a separate model first (at most 7 s). */
export const APPROVAL_ANSWER_REQUEST_TIMEOUT_MS = 20_000;

/** 07.6: one attempt of 10 s for an automation proposal (a retry after a lost answer could post a second card). */
export const AUTOMATION_PROPOSE_TIMEOUT_MS = 10_000;

/** 07.7: per-attempt budget of a consult (two attempts, the key answers the same hop) and of the turn-done signal. */
export const CONSULT_TIMEOUT_MS = 10_000;
export const TURN_DONE_TIMEOUT_MS = 10_000;

/**
 * 07.15 (IN-05): one `ocw_attachment_read` attempt. The API's worst case is a store read of at most 25 MiB (its fixed
 * PDF bound), the PDF extractor's 10 s deadline and two transactions; 35 s waits past it, so the bot reads what the API
 * answered (and charged), never the transport sentence for a read that was counted anyway.
 */
export const ATTACHMENT_READ_TIMEOUT_MS = 35_000;

/**
 * 07.16 (PD-09): one attempt of a bot's Work Zone session call. Starting, prompting and stopping are not idempotent (a
 * retry after a lost answer could start a second session or queue the prompt twice), and the start route waits for the
 * device's first answer; 30 s waits past it, so the bot reads what the API decided.
 */
export const WORK_SESSION_REQUEST_TIMEOUT_MS = 30_000;

/**
 * 07.17.1.1 (PD-18): one attempt of `ocw_work_session_upload` / `ocw_work_session_download`. The route waits for the
 * device to finish the transfer, bounded by the ledger's deadline (at most `BOT_FILE_LIMITS.transferMaxMs`, 10 min);
 * 15 s more lets the bot read what the API decided (moved, refused or `transfer_timeout`), never the transport sentence
 * for a move that happened anyway. A retry could move the file twice, so there is none.
 */
export const WORK_SESSION_FILE_REQUEST_TIMEOUT_MS = BOT_FILE_LIMITS.transferMaxMs + 15_000;

/**
 * 07.17 (PD-07): one `/conversations/open` call posts up to 25 cards or messages in one transaction; the budget is
 * longer than a plain write's, still under OpenClaw's per-tool budget.
 */
export const CONVERSATION_OPEN_REQUEST_TIMEOUT_MS = 30_000;

/**
 * 07.23 (D-03): one `/chats/open` call creates one chat and posts one message in one transaction: the plain write
 * budget, under OpenClaw's per-tool budget.
 */
export const CHAT_OPEN_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 07.24 (D-10): one `/questions` call stores one question and posts its card in one transaction: the chat-open budget,
 * under OpenClaw's per-tool budget.
 */
export const ASK_REQUEST_TIMEOUT_MS = 15_000;

/** 07.24 (D-05): one `/notices` call writes at most one notice (and its realtime event) in one transaction. */
export const NOTICE_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 07.25 (D-06): one `/files/send` call stores up to 1 MiB in object storage and attaches it to the reply inside its
 * transaction: twice the notice budget, still under OpenClaw's per-tool budget.
 */
export const FILE_SEND_REQUEST_TIMEOUT_MS = 30_000;

/**
 * 07.26 (D-06): one `/profile/propose` call creates the `memory.profile` approval and posts its card in one transaction:
 * the notice budget, under OpenClaw's per-tool budget.
 */
export const PROFILE_REQUEST_TIMEOUT_MS = 15_000;

/** 07.26 (D-22): one `/skills/read` call reads a server-shipped file from memory and counts the read: a short read. */
export const SKILL_REQUEST_TIMEOUT_MS = 10_000;

/**
 * 07.27 (D-11): one `/skills/draft` call scans the draft, stages it, creates the `skill.save` approval and posts the
 * card in one transaction: the profile budget, under OpenClaw's per-tool budget.
 */
export const SKILL_DRAFT_REQUEST_TIMEOUT_MS = 15_000;
/** Document fetch and parse have separate 20 s deadlines. */
export const API_DRAFT_REQUEST_TIMEOUT_MS = 50_000;

/**
 * 07.26 (D-25): one `/connectors/find` call searches the catalog and the directory, asks the MCP registry through egress
 * (5 s, cached) and may post one card: four times the registry's budget, still under OpenClaw's per-tool budget.
 */
export const CONNECTOR_FIND_REQUEST_TIMEOUT_MS = 20_000;

/**
 * 07.45 (D-24): one `/skills/find` call ranks the organization's catalog skills in memory (no model call) and may post
 * one suggestion card in its own transaction: the skill draft budget.
 */
export const SKILL_FIND_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 07.41 (D-01): one `/connect` call runs the fixed pipeline (the catalog, the way-in preview through egress, the request
 * row) and posts one card; one `/connections` call reads or stages one change and may post one card. The find budget
 * plus the preview's discovery for connect, the notice budget for connections, both under OpenClaw's per-tool budget.
 */
export const CONNECT_REQUEST_TIMEOUT_MS = 30_000;
export const CONNECTIONS_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 07.24 (D-19): one `/reminders`, `/reminders/list` or `/reminders/cancel` call is one short transaction (a create or a
 * proposal under the owner's cap lock, a list, an end): the notice budget, under OpenClaw's per-tool budget.
 */
export const REMINDER_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 07.17.1.1.2 (PD-08): a task call is one short transaction (a row lock, a card refresh, a job): 10 s like the other
 * small writes, well under OpenClaw's per-tool budget.
 */
export const TASK_REQUEST_TIMEOUT_MS = 10_000;

/** The API owns the per-turn counters. Never retry a claimed search or a research operation. */
export const WEB_SEARCH_REQUEST_TIMEOUT_MS = 30_000;
export const WEB_READ_REQUEST_TIMEOUT_MS = 60_000;
export const SEARCH_REQUEST_TIMEOUT_MS = 15_000;
export const RESEARCH_REQUEST_TIMEOUT_MS = 15_000;
const SEARCH_PATHS: ReadonlySet<string> = new Set(Object.values(SEARCH_ROUTES));

/**
 * 07.19 (D-30, PD-19): one attempt of an `ocw_hr_*` call. Each route claims a call on the turn (bounded by the API), so
 * there is no retry; 20 s covers a month computed with an exchange rate the API may fetch first, still under OpenClaw's
 * per-tool budget.
 */
export const HR_REQUEST_TIMEOUT_MS = 20_000;

/** The route verb of an HR tool: its name without `ocw_hr_` (`/agent-channel/v1/hr/<verb>`). */
export type HrToolVerb = HrToolName extends `ocw_hr_${infer V}` ? V : never;

/**
 * An HR answer with its `text` cut at `HR_TOOL_LIMITS.textMaxChars` (never between a surrogate pair), so a longer
 * server text still reaches the model bounded; everything else is left for the mirror's strict parse.
 */
function boundHrText(raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const t = (raw as { text?: unknown }).text;
  if (typeof t !== "string" || t.length <= HR_TOOL_LIMITS.textMaxChars) return raw;
  let cut = t.slice(0, HR_TOOL_LIMITS.textMaxChars);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { ...(raw as Record<string, unknown>), text: cut };
}

/**
 * 07.8: per-call budgets of the confined tools, each longer than the API's deadline of that call, so the model reads
 * what the API answered, never "the workspace could not be reached" while the call completes anyway. A sandbox call
 * waits 85 s (contracts `SANDBOX_TIMEOUTS_MS`, CI p142/p164/p178: any first call may start the bot's shell, and a cold
 * start on a loaded Docker daemon took up to 42 s, beyond the 35 s exec and 20 s file budgets of before). A browser call
 * waits 85 s for an open, which may start the bot's browser cold, 65 s otherwise (contracts `BROWSER_TIMEOUTS_MS`, CI
 * p64/p66). One attempt each: the route counts the call against the turn's budget, and neither an exec nor an open is
 * idempotent.
 */
const BROWSER_TOOLS: ReadonlySet<string> = new Set(BROWSER_TOOL_NAMES);
/** The budget of one confined call. */
export function confinedTimeoutMs(tool: string): number {
  if (tool === "ocw_browser_open") return BROWSER_TIMEOUTS_MS.cellOpen;
  if (BROWSER_TOOLS.has(tool)) return BROWSER_TIMEOUTS_MS.cellCall;
  return SANDBOX_TIMEOUTS_MS.cellCall;
}

export function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/u, "");
}

import { AppToolReply } from "./app-protocol.js";
import { type ComputerInput, ComputerResult } from "./computer-protocol.js";
import { type TeammateInput, TeammateResult } from "./teammate-protocol.js";
import { isPrivateTurn, privateRequestHeaders } from "./turn-auth.js";
export function createAgentChannelClient(opts: AgentChannelClientOptions) {
  const doFetch = opts.fetch ?? fetch;
  const base = `${trimTrailingSlash(opts.apiUrl)}${AGENT_CHANNEL_BASE_PATH}`;
  const maxAttempts = opts.maxAttempts ?? 6;
  const timeoutMs = opts.requestTimeoutMs ?? 15_000;

  // Bound before decoding, never retain an error body, never retry a
  // charged call, and never follow a redirect with the cell credential.
  async function folderRequest(
    path: "/local-folders" | "/local-folders/approved",
    body: unknown,
    signal?: AbortSignal,
  ) {
    const timeout = AbortSignal.timeout(20_000);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      stop.throwIfAborted();
      const response = await doFetch(base + path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.token()}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        redirect: "error",
        cache: "no-store",
        body: JSON.stringify(body),
        signal: stop,
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Error();
      }
      const chunks: Uint8Array[] = [];
      let n = 0;
      for await (const bytes of response.body) {
        stop.throwIfAborted();
        n += bytes.length;
        if (n > 512 * 1024) throw Error();
        chunks.push(bytes);
      }
      const value: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      );
      stop.throwIfAborted();
      return value;
    } catch {
      throw new Error("Local folder request was not completed");
    }
  }
  async function request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body: unknown,
    signal?: AbortSignal,
    attempts = maxAttempts,
    attemptTimeoutMs = timeoutMs,
    /** While the API is away, keep trying for this long whatever `attempts` says (idempotent requests only). */
    outageMs = 0,
  ): Promise<unknown> {
    const startedAt = Date.now();
    const privateHeaders = privateRequestHeaders(path, body);
    let lastError: unknown;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const timeout = AbortSignal.timeout(attemptTimeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        const res = await doFetch(`${base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${opts.token()}`,
            accept: "application/json",
            ...(privateHeaders ?? consentHeader()),
            // ADR-0190: this plugin reads every message kind and the link's status; view 3 also takes the
            // `action_unavailable` refusal (reads and drafts) and the status's freshness and link state.
            ...(path === "/whatsapp/read" || path === "/whatsapp/draft"
              ? { [WHATSAPP_VIEW_HEADER]: String(WHATSAPP_VIEW) }
              : {}),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: combined,
        });
        noteConsent(res);
        if (res.ok) {
          if (res.status === 204) return undefined;
          const text = await res.text();
          return text ? (JSON.parse(text) as unknown) : undefined;
        }
        // Search errors can quote a query, private hit or passage. Keep only the status, route and closed code.
        const raw = await res.text().catch(() => "");
        if (path === "/http-requests" && errorCodeOf(raw.slice(0, 4000))?.startsWith("key_use_")) {
          const code = errorCodeOf(raw.slice(0, 4000));
          throw new AgentChannelHttpError(
            res.status,
            path,
            `${method} ${path} → ${res.status}`,
            code &&
              ["key_use_pending", "key_use_declined", "key_use_unavailable", "key_use_unknown"].includes(code)
              ? code
              : "key_use_unavailable",
          );
        }
        if (privateHeaders) {
          throw new AgentChannelHttpError(
            res.status,
            path,
            "Private request declined",
            errorCodeOf(raw.slice(0, 4000)) ?? undefined,
          );
        }
        if (SEARCH_PATHS.has(path) || path.startsWith("/external/")) {
          const fragment = raw.slice(0, 4_000);
          throw new AgentChannelHttpError(
            res.status,
            path,
            `${method} ${path} → ${res.status}`,
            errorCodeOf(fragment) ?? sentenceAnswerOf(fragment)?.code ?? undefined,
          );
        }
        const named = accountNames(raw.slice(0, 4000));
        const detail =
          path === "/http-requests" ? "" : named ? "Account selection required" : raw.slice(0, 200);
        const err = new AgentChannelHttpError(
          res.status,
          path,
          `${method} ${path} → ${res.status} ${detail}`,
          errorCodeOf(raw.slice(0, 4_000)),
          approvalOf(raw.slice(0, 4_000)),
          denialOf(raw.slice(0, 4_000)),
          sentenceAnswerOf(raw.slice(0, 4_000)),
          res.status === 409 ? conflictCardOf(raw.slice(0, 64_000)) : undefined,
          res.status === 409 ? named?.names : undefined,
          res.status === 409 ? choiceAskedOf(raw.slice(0, 4000)) : undefined,
          res.status === 409 ? nameItOf(raw.slice(0, 4000)) : undefined,
          res.status === 409 ? named?.notShown : undefined,
        );
        if (!isRetryableStatus(res.status)) throw err;
        lastError = err;
      } catch (error) {
        if (error instanceof AgentChannelHttpError && !isRetryableStatus(error.status)) throw error;
        if (signal?.aborted) throw signal.reason ?? error;
        lastError = error;
      }
      const waiting = isApiAway(lastError) && Date.now() - startedAt < outageMs;
      if (attempt >= attempts - 1 && !waiting) break;
      const backoff = waiting ? { maxMs: OUTAGE_RETRY_MS, ...opts.backoff } : opts.backoff;
      await sleep(backoffDelayMs(attempt, backoff), signal);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** A task route's raw answer: a refusal carried by a 4xx body is the refusal (the consult rule). */
  async function taskRequest(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    try {
      return await request("POST", path, body, signal, 1, TASK_REQUEST_TIMEOUT_MS);
    } catch (error) {
      const answer = error instanceof AgentChannelHttpError ? error.answer : undefined;
      // The task answers bound the sentence at 300 characters (the generic refusal body allows 500).
      if (answer?.code) return { ok: false, code: answer.code, sentence: answer.sentence.slice(0, 300) };
      throw error;
    }
  }

  /** An HR route's raw answer: a refusal carried by a 4xx body is the refusal (the task rule). */
  async function hrRequest(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    try {
      return await request("POST", path, body, signal, 1, HR_REQUEST_TIMEOUT_MS);
    } catch (error) {
      const answer = error instanceof AgentChannelHttpError ? error.answer : undefined;
      if (answer?.code) return { ok: false, code: answer.code, sentence: answer.sentence.slice(0, 300) };
      throw error;
    }
  }

  function searchCall<T>(route: keyof typeof SEARCH_ROUTES, budget = SEARCH_REQUEST_TIMEOUT_MS) {
    return async (body: T, signal?: AbortSignal): Promise<SearchToolResponse> =>
      SearchToolResponse.parse(await request("POST", SEARCH_ROUTES[route], body, signal, 1, budget));
  }
  function researchCall<T>(route: keyof typeof SEARCH_ROUTES) {
    return async (body: T, signal?: AbortSignal): Promise<AgentChannelResearchResponse> =>
      AgentChannelResearchResponse.parse(
        await request("POST", SEARCH_ROUTES[route], body, signal, 1, RESEARCH_REQUEST_TIMEOUT_MS),
      );
  }

  return {
    baseUrl: base,
    async privateAdmit(input: AgentChannelPrivateAdmit, signal?: AbortSignal) {
      const body = AgentChannelPrivateAdmit.parse(input);
      const reply = AgentChannelPrivateAdmission.parse(
        await request("POST", "/background/admit", body, signal, 1, TASK_REQUEST_TIMEOUT_MS),
      );
      if (reply.laneId !== input.laneId || reply.agentId !== input.agentId || reply.eventId !== input.eventId)
        throw new Error("Unrelated private turn");
      return reply;
    },
    async missionPropose(input: AgentChannelMissionPropose, signal?: AbortSignal) {
      return AgentChannelMissionProposeResponse.parse(
        await request(
          "POST",
          "/missions/propose",
          AgentChannelMissionPropose.parse(input),
          signal,
          1,
          TASK_REQUEST_TIMEOUT_MS,
        ),
      );
    },
    async missionProgress(input: AgentChannelMissionProgress, signal?: AbortSignal) {
      return AgentChannelMissionProgressResponse.parse(
        await request(
          "POST",
          "/missions/progress",
          AgentChannelMissionProgress.parse(input),
          signal,
          1,
          TASK_REQUEST_TIMEOUT_MS,
        ),
      );
    },
    async subagentLaunch(input: AgentChannelSubagentLaunch, signal?: AbortSignal) {
      return AgentChannelSubagentLaunchResponse.parse(
        await request(
          "POST",
          "/subagents/launch",
          AgentChannelSubagentLaunch.parse(input),
          signal,
          1,
          TASK_REQUEST_TIMEOUT_MS,
        ),
      );
    },
    async subagentList(input: AgentChannelSubagentList, signal?: AbortSignal) {
      return AgentChannelSubagentListResponse.parse(
        await request(
          "POST",
          "/subagents/list",
          AgentChannelSubagentList.parse(input),
          signal,
          1,
          TASK_REQUEST_TIMEOUT_MS,
        ),
      );
    },
    async subagentSend(input: AgentChannelSubagentSend, signal?: AbortSignal) {
      return AgentChannelSubagentSendResponse.parse(
        await request(
          "POST",
          "/subagents/send",
          AgentChannelSubagentSend.parse(input),
          signal,
          1,
          TASK_REQUEST_TIMEOUT_MS,
        ),
      );
    },
    async subagentStop(input: AgentChannelSubagentStop, signal?: AbortSignal) {
      return AgentChannelSubagentStopResponse.parse(
        await request(
          "POST",
          "/subagents/stop",
          AgentChannelSubagentStop.parse(input),
          signal,
          1,
          TASK_REQUEST_TIMEOUT_MS,
        ),
      );
    },
    async subagentResult(input: AgentChannelSubagentResult, signal?: AbortSignal) {
      return AgentChannelSubagentResultResponse.parse(
        await request(
          "POST",
          "/subagents/result",
          AgentChannelSubagentResult.parse(input),
          signal,
          1,
          TASK_REQUEST_TIMEOUT_MS,
        ),
      );
    },
    async backgroundResult(input: AgentChannelBackgroundResult, signal?: AbortSignal) {
      return AgentChannelBackgroundResultResponse.parse(
        await request(
          "POST",
          "/background/result",
          AgentChannelBackgroundResult.parse(input),
          signal,
          1,
          TASK_REQUEST_TIMEOUT_MS,
        ),
      );
    },
    async localFolder(body: AgentChannelLocalFolder, signal?: AbortSignal) {
      const input = AgentChannelLocalFolder.safeParse(body);
      if (!input.success) throw Error("Invalid local folder request");
      const parsed = AgentChannelLocalFolderResult.safeParse(
        await folderRequest("/local-folders", input.data, signal),
      );
      if (!parsed.success) throw Error("Invalid local folder reply");
      return parsed.data;
    },
    async approvedFolder(body: AgentChannelFolderGrant, signal?: AbortSignal) {
      const input = AgentChannelFolderGrant.safeParse(body);
      if (!input.success) throw Error("Invalid local folder request");
      const parsed = FolderWrite.safeParse(
        await folderRequest("/local-folders/approved", input.data, signal),
      );
      if (!parsed.success) throw Error("Invalid local folder approval");
      return parsed.data;
    },
    async externalClaim(body: ExternalClaim, signal: AbortSignal) {
      return ExternalClaimResult.parse(
        await request("POST", "/external/claim", ExternalClaim.parse(body), signal, 1),
      );
    },
    async externalGenerate(body: ExternalGenerate, signal: AbortSignal) {
      return ExternalResult.parse(
        await request("POST", "/external/generate", ExternalGenerate.parse(body), signal, 1, 35000),
      );
    },
    webSearch: searchCall<AgentChannelWebSearch>("ocw_web_search", WEB_SEARCH_REQUEST_TIMEOUT_MS),
    webRead: searchCall<AgentChannelWebRead>("ocw_web_read", WEB_READ_REQUEST_TIMEOUT_MS),
    search: searchCall<AgentChannelSearch>("ocw_search"),
    recall: searchCall<AgentChannelRecall>("ocw_recall"),
    memorySearch: searchCall<AgentChannelMemorySearch>("ocw_memory_search"),
    researchStart: researchCall<AgentChannelResearchStart>("ocw_research_start"),
    researchPlan: researchCall<AgentChannelResearchPlan>("ocw_research_plan"),
    researchNote: researchCall<AgentChannelResearchNote>("ocw_research_note"),
    researchFinish: researchCall<AgentChannelResearchFinish>("ocw_research_finish"),
    /** The snapshot carries provider API keys: never log it. */
    async getCell(signal?: AbortSignal): Promise<CellSnapshot> {
      return CellSnapshot.parse(await request("GET", "/cell", undefined, signal));
    },
    /** Idempotent on (agentId, idempotencyKey): safe to retry after timeouts / 5xx. */
    /** Idempotent by its key, so an answer written while the API restarts waits for it instead of being lost. */
    async postMessage(
      msg: AgentChannelPostMessage,
      signal?: AbortSignal,
    ): Promise<AgentChannelPostMessageResponse> {
      return AgentChannelPostMessageResponse.parse(
        await request(
          "POST",
          "/messages",
          msg,
          signal,
          undefined,
          undefined,
          isPrivateTurn() ? 0 : API_OUTAGE_MS,
        ),
      );
    },
    /** Best effort, single attempt: a lost typing ping must never delay the reply. */
    async postTyping(msg: AgentChannelTyping, signal?: AbortSignal): Promise<void> {
      await request("POST", "/typing", msg, signal, 1);
    },
    /** Flips the bot's status chip (provisioning → ready | error). */
    async reportStatus(
      agentId: string,
      report: AgentChannelStatusReport,
      signal?: AbortSignal,
    ): Promise<void> {
      await request("POST", `/agents/${encodeURIComponent(agentId)}/status`, report, signal, 3);
    },
    /** Why the cell runs without its channel (or that it no longer does). Three attempts at most. */
    async reportRuntime(report: AgentChannelRuntimeReport, signal?: AbortSignal): Promise<void> {
      await request("POST", "/runtime", report, signal, 3);
    },
    /**
     * Subscription sign-in progress. The report may carry the one-time user code: never log it.
     * Throws AgentChannelHttpError (409 `flow_claimed` / `flow_closed` / `unknown_flow` → stop the flow).
     */
    async reportProviderAuth(report: AgentChannelProviderAuthReport, signal?: AbortSignal): Promise<void> {
      await request("POST", "/provider-auth", report, signal, 3);
    },
    /** 07.18-19 R2.2: the health of the Claude pool token profiles this cell holds (ids and flags, never a token). */
    async reportPoolHealth(report: AgentChannelPoolHealthReport, signal?: AbortSignal): Promise<void> {
      await request("POST", "/pool-health", report, signal, 3);
    },
    /** ADR-0187: the models of the ChatGPT plan signed in here (ids and what each declares, never a token). */
    async reportSubscriptionModels(
      report: AgentChannelSubscriptionModels,
      signal?: AbortSignal,
    ): Promise<void> {
      await request("POST", "/subscription-models", report, signal, 3);
    },
    /**
     * 07.13.1.1.1 (D-03): the cell's self-heal after repeated agent-database identity errors, and whether the gateway
     * process restarts; the API audits it (ids only). One attempt: a 404 (another organization's bot) and a 429 (the
     * API's hourly cap) must not be retried. Rejects with the status only, never the response body.
     */
    async reportRuntimeHeal(report: AgentChannelRuntimeHealReport, signal?: AbortSignal): Promise<void> {
      const body = AgentChannelRuntimeHealReport.parse(report);
      try {
        await request("POST", "/runtime-heal", body, signal, 1);
      } catch (error) {
        const status = error instanceof AgentChannelHttpError ? String(error.status) : "unreachable";
        throw new Error(`runtime heal report not sent (${status})`);
      }
    },
    /**
     * The tool gate's question for one call (D-08). Single attempt, bounded by `timeoutMs` (default 10 s, under
     * OpenClaw's 15 s hook budget) and the caller's signal: any failure rejects, and the caller blocks the call
     * (fail closed). Never logs params.
     */
    async authorizeToolCall(
      req: AgentChannelToolCallRequest,
      signal?: AbortSignal,
      timeoutMs = 10_000,
    ): Promise<AgentChannelToolCallDecision> {
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      return AgentChannelToolCallDecision.parse(await request("POST", "/tool-calls", req, combined, 1));
    },
    /** Outcome of an allowed call (never its content). Best effort: never throws. */
    async reportActivity(eventId: string, report: TurnActivityReport): Promise<void> {
      await request(
        "POST",
        `/turns/${encodeURIComponent(eventId)}/activity`,
        report,
        AbortSignal.timeout(2000),
        1,
        2000,
      );
    },
    async reportToolCallResult(callId: string, result: AgentChannelToolCallResult): Promise<void> {
      try {
        await request(
          "POST",
          `/tool-calls/${encodeURIComponent(callId)}/result`,
          result,
          AbortSignal.timeout(10_000),
          2,
        );
      } catch {
        /* the audit row keeps the decision; the outcome is optional */
      }
    },
    /**
     * `ocw_memory_save` (D-10): stores one note for the human of the turn. Two attempts at most (a duplicate
     * text is not stored twice); a refusal throws AgentChannelHttpError (404 unknown_turn, 409 otherwise).
     * Never logs the text.
     */
    async saveMemory(
      req: AgentChannelMemorySave,
      signal?: AbortSignal,
    ): Promise<AgentChannelMemorySaveResponse> {
      return AgentChannelMemorySaveResponse.parse(await request("POST", "/memories", req, signal, 2));
    },
    /**
     * `ocw_memory_list` (07.2-07): no scope = the scopes this turn may read; a scope = its files' metadata. A refusal
     * is a 200 `{refused}`. Reads change nothing, so two attempts at most. Never logs the request or the answer.
     */
    async memoryList(
      req: AgentChannelMemoryList,
      signal?: AbortSignal,
    ): Promise<AgentChannelMemoryListResponse> {
      return AgentChannelMemoryListResponse.parse(await request("POST", "/memory/list", req, signal, 2));
    },
    /** `ocw_memory_read` (07.2-07): one file, a generated index page, or `{refused}`. Two attempts at most. Never logs content. */
    async memoryRead(
      req: AgentChannelMemoryRead,
      signal?: AbortSignal,
    ): Promise<AgentChannelMemoryReadResponse> {
      return AgentChannelMemoryReadResponse.parse(await request("POST", "/memory/read", req, signal, 2));
    },
    /**
     * `ocw_memory_write` (07.2-07): the agent's own scopes only. One attempt: an append retried after a lost success
     * would be stored twice, and the route counts the call against the turn.
     */
    async memoryWrite(
      req: AgentChannelMemoryWrite,
      signal?: AbortSignal,
    ): Promise<AgentChannelMemoryWriteResponse> {
      return AgentChannelMemoryWriteResponse.parse(await request("POST", "/memory/write", req, signal, 1));
    },
    /**
     * `ocw_memory_propose` (07.2-07): a change to a shared scope that a person approves and the server applies. One
     * attempt: a retry after a lost success would open a second approval.
     */
    async memoryPropose(
      req: AgentChannelMemoryPropose,
      signal?: AbortSignal,
    ): Promise<AgentChannelMemoryProposeResponse> {
      return AgentChannelMemoryProposeResponse.parse(
        await request("POST", "/memory/propose", req, signal, 1),
      );
    },
    /**
     * `ocw_agent_card` create (06-14, P-11): a typed card where the turn's agent may post. Idempotent on
     * (agentId, idempotencyKey): two attempts at most. A refusal throws AgentChannelHttpError (400/403/404/410 with
     * the API's code). Never logs the card.
     */
    async postCard(req: AgentChannelPostCard, signal?: AbortSignal): Promise<AgentChannelPostCardResponse> {
      return AgentChannelPostCardResponse.parse(await request("POST", "/cards", req, signal, 2));
    },
    /**
     * `ocw_agent_card` update: only the posting agent, naming the version it saw (409 `card_version_conflict`
     * otherwise). Two attempts at most.
     */
    async patchCard(
      messageId: string,
      req: AgentChannelPatchCard,
      signal?: AbortSignal,
    ): Promise<AgentChannelPatchCardResponse> {
      return AgentChannelPatchCardResponse.parse(
        await request("PATCH", `/cards/${encodeURIComponent(messageId)}`, req, signal, 2),
      );
    },
    /**
     * `ocw_board_card` read (07.1-13): the turn's board, its columns and the turn thread's card. Counted against the
     * turn's tool budget by the API, so one attempt only.
     */
    async boardRead(
      req: AgentChannelBoardRead,
      signal?: AbortSignal,
    ): Promise<AgentChannelBoardReadResponse> {
      return AgentChannelBoardReadResponse.parse(await request("POST", "/board/read", req, signal, 1));
    },
    /**
     * `ocw_board_card` create: a card in the turn's board. Idempotent on (agentId, idempotencyKey): two attempts at
     * most. A refusal throws AgentChannelHttpError with the API's code. Never logs the card.
     */
    async boardCreateCard(
      req: AgentChannelBoardCreateCard,
      signal?: AbortSignal,
    ): Promise<AgentChannelBoardCardResponse> {
      return AgentChannelBoardCardResponse.parse(await request("POST", "/board/cards", req, signal, 2));
    },
    /**
     * `ocw_board_card` move / waiting state, naming the version seen. One attempt: a retried change would spend the
     * turn's budget twice and answer 409 `board_card_version_conflict` after a lost success.
     */
    async boardPatchCard(
      messageId: string,
      req: AgentChannelBoardPatchCard,
      signal?: AbortSignal,
    ): Promise<AgentChannelBoardCardResponse> {
      return AgentChannelBoardCardResponse.parse(
        await request("PATCH", `/board/cards/${encodeURIComponent(messageId)}`, req, signal, 1),
      );
    },
    /**
     * `ocw_connector_list` (07.4): the turn's per-member connectors with the asker's connection status, their tools and
     * the keychain handles the bot may use. Read-only, so two attempts at most. Never logs the answer.
     */
    async listConnectors(
      req: AgentChannelConnectorList,
      signal?: AbortSignal,
    ): Promise<AgentChannelConnectorListResponse> {
      return AgentChannelConnectorListResponse.parse(
        await request("POST", "/connectors/list", req, signal, 2),
      );
    },
    /**
     * `ocw_connector_call` (07.4): one logical tool with the turn's human's own account, decided and audited by the API.
     * One attempt (a connector tool may change things, and the route counts the call), 55 s budget. A refusal throws
     * AgentChannelHttpError with its AgentChannelToolRefusal code. Never logs arguments or content.
     */
    async callConnector(
      req: AgentChannelConnectorCall,
      signal?: AbortSignal,
    ): Promise<AgentChannelConnectorCallResponse> {
      return AgentChannelConnectorCallResponse.parse(
        await request("POST", "/connectors/call", req, signal, 1, CONNECTOR_CALL_TIMEOUT_MS),
      );
    },
    /**
     * `ocw_http_request` (07.4): one request with a keychain handle; the API injects the secret for allowed hosts only.
     * One attempt, 35 s budget. Never logs the URL, headers or body.
     */
    async httpRequest(req: AgentChannelHttpRequest, signal?: AbortSignal): Promise<AgentChannelHttpResponse> {
      return AgentChannelHttpResponse.parse(
        await request("POST", "/http-requests", req, signal, 1, CONNECTOR_REQUEST_TIMEOUT_MS),
      );
    },
    /**
     * `ocw_work_zone_projects` (07.5): the projects the turn's human may start a Work Zone session on, with device
     * state and runtimes (names and ids only, never a path). Read-only: two attempts of 10 s at most.
     */
    async workProject(
      operation: "create" | "update" | "targets",
      body: Record<string, unknown>,
      signal?: AbortSignal,
    ) {
      return WorkProjectToolAnswer.parse(
        await request("POST", "/work-projects/" + operation, body, signal, 1, WORK_ZONE_REQUEST_TIMEOUT_MS),
      );
    },
    async listWorkZoneProjects(
      req: AgentChannelWorkZoneProjects,
      signal?: AbortSignal,
    ): Promise<AgentChannelWorkZoneProjectsResponse> {
      return AgentChannelWorkZoneProjectsResponse.parse(
        await request("POST", "/work-zone/projects", req, signal, 2, WORK_ZONE_REQUEST_TIMEOUT_MS),
      );
    },
    /**
     * `ocw_start_work_zone` (07.5): a proposal the turn's human starts from a card; never a mode. Two attempts of 10 s
     * at most: the API returns the same approval for the same (event, project, device, prompt), so a retry after a
     * lost answer opens no second card. A refusal is a 200 `{refused}` (404 for an unknown turn). Never logs the prompt.
     */
    async proposeWorkZone(
      req: AgentChannelWorkZonePropose,
      signal?: AbortSignal,
    ): Promise<AgentChannelWorkZoneProposeResponse> {
      return AgentChannelWorkZoneProposeResponse.parse(
        await request("POST", "/work-zone/proposals", req, signal, 2, WORK_ZONE_REQUEST_TIMEOUT_MS),
      );
    },
    /**
     * `ocw_automation_propose` (07.6 AUTO-03): a scheduled automation as a card the turn's human confirms. One attempt (a
     * retry after a lost answer could post a second card). A refusal answered with a 4xx that still carries
     * `{ok: false, code, sentence}` resolves to that refusal; any other failure throws. Never logs the instructions.
     */
    async proposeAutomation(
      req: AgentChannelAutomationPropose,
      signal?: AbortSignal,
    ): Promise<AgentChannelAutomationProposeResponse> {
      try {
        return AgentChannelAutomationProposeResponse.parse(
          await request("POST", "/automations/propose", req, signal, 1, AUTOMATION_PROPOSE_TIMEOUT_MS),
        );
      } catch (error) {
        const answer = error instanceof AgentChannelHttpError ? error.answer : undefined;
        if (answer?.code) return { ok: false, code: answer.code, sentence: answer.sentence };
        throw error;
      }
    },
    /**
     * `ocw_record_update` (07.6 AUTO-04): compare-and-set on the watched record of the turn's card. One attempt (a write;
     * the API reads and writes through the record's connector, so the budget is a connector call's). A refusal answered
     * with a 4xx that still carries `{ok: false, code, sentence}` (409 `record_changed`, 403 `tainted`, …) resolves to
     * that refusal; any other failure throws. Never logs the changes.
     */
    async updateRecord(
      req: AgentChannelRecordUpdate,
      signal?: AbortSignal,
    ): Promise<AgentChannelRecordUpdateResponse> {
      try {
        return AgentChannelRecordUpdateResponse.parse(
          await request("POST", "/records/update", req, signal, 1, CONNECTOR_REQUEST_TIMEOUT_MS),
        );
      } catch (error) {
        const answer = error instanceof AgentChannelHttpError ? error.answer : undefined;
        if (answer) return { ok: false, code: answer.code, sentence: answer.sentence };
        throw error;
      }
    },
    /**
     * `ocw_consult_agent` (07.7 A2A-01, D-08): a question to another bot, posted in the turn's thread by the API. Two
     * attempts at most: the cell's key (`<eventId>:consult:<hash>`, consult-tool.ts) makes a retry after a lost answer
     * return the same hop.
     * A refusal answered with a 4xx that still carries `{ok: false, code, sentence}` resolves to that refusal; any other
     * failure throws. Never logs the question.
     */
    async consult(
      req: AgentChannelConsultRequest,
      signal?: AbortSignal,
    ): Promise<AgentChannelConsultResponse> {
      try {
        return AgentChannelConsultResponse.parse(
          await request("POST", "/consultations", req, signal, 2, CONSULT_TIMEOUT_MS),
        );
      } catch (error) {
        const answer = error instanceof AgentChannelHttpError ? error.answer : undefined;
        if (answer?.code) return { ok: false, code: answer.code, sentence: answer.sentence };
        throw error;
      }
    },
    /**
     * 07.7 (P-09): a turn that can belong to a consult chain ended (`replied` | `failed`). Idempotent on the server, so
     * two attempts of 10 s at most; the caller never fails or retries the turn on it (the `consult.tick` timeout is the
     * backstop).
     */
    async reportSteer(
      eventId: string,
      steerEventId: string,
      body: AgentChannelTurnSteerReport,
      signal?: AbortSignal,
    ): Promise<void> {
      await request(
        "POST",
        `/turns/${encodeURIComponent(eventId)}/steers/${encodeURIComponent(steerEventId)}`,
        body,
        signal,
        2,
        TURN_DONE_TIMEOUT_MS,
      );
    },
    async readContext(
      body: AgentChannelContextRead,
      signal?: AbortSignal,
    ): Promise<AgentChannelContextReadResponse> {
      return AgentChannelContextReadResponse.parse(
        await request("POST", "/context/read", body, signal, 1, ATTACHMENT_READ_TIMEOUT_MS),
      );
    },
    /** Phase 34 (D-03): `ocw_whatsapp_read`. The API decides every read; the answer is outside content. */
    async whatsappRead(body: WhatsAppReadRequest, signal?: AbortSignal): Promise<WhatsAppReadResponse> {
      return WhatsAppReadResponse.parse(
        await request("POST", "/whatsapp/read", body, signal, 1, ATTACHMENT_READ_TIMEOUT_MS),
      );
    },
    /** Phase 34 (D-03): `ocw_whatsapp_draft`. Never sends: the API posts a card the owner decides or returns the draft. */
    async whatsappDraft(body: WhatsAppDraftRequest, signal?: AbortSignal): Promise<WhatsAppDraftResponse> {
      return WhatsAppDraftResponse.parse(
        await request("POST", "/whatsapp/draft", body, signal, 1, ATTACHMENT_READ_TIMEOUT_MS),
      );
    },
    async claimUsage(eventId: string, body: AgentUsageClaim, signal?: AbortSignal) {
      // Validate once and retain exactly the same request key on a transport retry.
      return AgentUsageGrant.parse(
        await request(
          "POST",
          `/turns/${encodeURIComponent(eventId)}/usage-claims`,
          AgentUsageClaim.parse(body),
          signal,
          2,
          TURN_DONE_TIMEOUT_MS,
        ),
      );
    },
    async deliverUsage(eventId: string, agentId: string, receipt: AgentUsageReceipt, signal?: AbortSignal) {
      await request(
        "POST",
        "/usage-receipts",
        { eventId, agentId, receipt: AgentUsageReceipt.parse(receipt) },
        signal,
        2,
        TURN_DONE_TIMEOUT_MS,
      );
    },
    /** `outageMs` keeps reporting while the API is away: without it the chat would show a turn that never ends. */
    async turnDone(
      eventId: string,
      body: AgentChannelTurnDone,
      signal?: AbortSignal,
      outageMs = 0,
    ): Promise<void> {
      await request(
        "POST",
        `/turns/${encodeURIComponent(eventId)}/done`,
        body,
        signal,
        isPrivateTurn() ? 1 : 2,
        TURN_DONE_TIMEOUT_MS,
        outageMs,
      );
    },
    /**
     * The tools an `mcp.probe` discovered, or why it failed (D-13). Three attempts at most: the API applies only
     * the newest probe of a server, so a retried report is harmless. Never logs the report.
     */
    async reportMcpProbe(report: AgentChannelMcpProbeResult, signal?: AbortSignal): Promise<void> {
      await request("POST", "/mcp/probe-results", report, signal, 3);
    },
    /**
     * `ocw_sandbox_*` (07.8, D-02 b): one call to the tool's own route with the turn's ids and the tool's contract body
     * only. One attempt, 85 s budget, above the API's deadline of the call. A refusal throws AgentChannelHttpError
     * with its `SandboxRefusal` code. Never logs argv, paths, content or output.
     */
    async sandboxCall<T extends SandboxToolName>(
      tool: T,
      body: SandboxToolBodies[T],
      signal?: AbortSignal,
    ): Promise<SandboxToolResponses[T]> {
      const raw = await request("POST", SANDBOX_TOOL_ROUTES[tool], body, signal, 1, confinedTimeoutMs(tool));
      return SANDBOX_TOOL_RESPONSES[tool].parse(raw) as SandboxToolResponses[T];
    },
    /**
     * `ocw_browser_*` (07.8, D-05): one call to the tool's own route with the turn's ids and the tool's contract body
     * only. One attempt, 85 s (open) or 65 s budget, above the API's deadline of the call. A refusal throws
     * AgentChannelHttpError with its `BrowserRefusal` code. Never logs URLs, page text, typed text or images.
     */
    async browserCall<T extends BrowserToolName>(
      tool: T,
      body: BrowserToolBodies[T],
      signal?: AbortSignal,
    ): Promise<BrowserToolResponses[T]> {
      const raw = await request("POST", BROWSER_TOOL_ROUTES[tool], body, signal, 1, confinedTimeoutMs(tool));
      return BROWSER_TOOL_RESPONSES[tool].parse(raw) as BrowserToolResponses[T];
    },
    /**
     * `ocw_attachment_read` (07.15 D-03, PD-10): one read of a file the turn lists, with the turn's ids and the attachment
     * id only (the API derives the conversation and the human from the stored turn). One attempt of
     * `ATTACHMENT_READ_TIMEOUT_MS` (35 s, past the API's worst case): the route claims
     * the read against the turn's own budget. Every refusal is a 200 `{kind: "refused", code, sentence}`; only a turn that
     * ended throws (403 `no_trigger`). Never logs the file's name or content.
     */
    async attachmentRead(
      body: AgentChannelAttachmentRead,
      signal?: AbortSignal,
    ): Promise<AgentChannelAttachmentReadResponse> {
      const raw = await request("POST", "/attachments/read", body, signal, 1, ATTACHMENT_READ_TIMEOUT_MS);
      return AgentChannelAttachmentReadResponse.parse(raw);
    },
    /**
     * `ocw_work_session_start` (07.16 D-05, PD-09): the turn's ids, a project and the bot's optional choices; the API
     * takes the device, the runtime, the sponsor, the audience and the worktree from the bot's profile. One attempt of
     * `WORK_SESSION_REQUEST_TIMEOUT_MS`. Every refusal is a 200 `{kind: "refused", code, sentence}`; an ended turn
     * throws (404 `unknown_turn`). Never logs the prompt.
     */
    async workSessionStart(
      body: AgentChannelWorkSessionStart,
      signal?: AbortSignal,
    ): Promise<AgentChannelWorkSessionStartResponse> {
      const raw = await request(
        "POST",
        "/work-sessions/start",
        body,
        signal,
        1,
        WORK_SESSION_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelWorkSessionStartResponse.parse(raw);
    },
    /**
     * `ocw_work_session_prompt` (07.16 PD-13): one more prompt to a session this bot started, queued like a person's.
     * One attempt (a retry could queue it twice). Refusals are a 200 `{kind: "refused"}`. Never logs the prompt.
     */
    async workSessionPrompt(
      body: AgentChannelWorkSessionPrompt,
      signal?: AbortSignal,
    ): Promise<AgentChannelWorkSessionPromptResponse> {
      const raw = await request(
        "POST",
        "/work-sessions/prompt",
        body,
        signal,
        1,
        WORK_SESSION_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelWorkSessionPromptResponse.parse(raw);
    },
    /**
     * `ocw_work_session_read` (07.16 PD-14): the session's bounded, repo-relative state and output after `cursor`. One
     * attempt: the route counts the read against the turn's tool cap and audits it. The parse enforces the contract's
     * bounds, so an oversized answer never reaches the model. Never logs the output.
     */
    async workSessionRead(
      body: AgentChannelWorkSessionRead,
      signal?: AbortSignal,
    ): Promise<AgentChannelWorkSessionReadResponse> {
      const raw = await request(
        "POST",
        "/work-sessions/read",
        body,
        signal,
        1,
        WORK_SESSION_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelWorkSessionReadResponse.parse(raw);
    },
    /** `ocw_work_session_stop` (07.16 PD-13): archives a session this bot started. One attempt. */
    async workSessionStop(
      body: AgentChannelWorkSessionStop,
      signal?: AbortSignal,
    ): Promise<AgentChannelWorkSessionStopResponse> {
      const raw = await request(
        "POST",
        "/work-sessions/stop",
        body,
        signal,
        1,
        WORK_SESSION_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelWorkSessionStopResponse.parse(raw);
    },
    /**
     * `ocw_work_session_upload` (07.17.1.1 D-01, D-02): the turn's ids, the session, one of the turn's attachments and a
     * repo-relative path; the API decides everything else and waits for the device. One attempt of
     * `WORK_SESSION_FILE_REQUEST_TIMEOUT_MS`. Refusals are a 200 `{kind: "refused"}`; an ended turn throws (404
     * `unknown_turn`). Never logs the path.
     */
    async workSessionUpload(
      body: AgentChannelWorkSessionUpload,
      signal?: AbortSignal,
    ): Promise<AgentChannelWorkSessionUploadResponse> {
      const raw = await request(
        "POST",
        "/work-sessions/upload",
        body,
        signal,
        1,
        WORK_SESSION_FILE_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelWorkSessionUploadResponse.parse(raw);
    },
    /**
     * `ocw_work_session_download` (07.17.1.1 D-01, D-03): the turn's ids, the session and a repo-relative path; the API
     * waits for the device's file and stores it as a pending attachment the bot's reply links. One attempt of
     * `WORK_SESSION_FILE_REQUEST_TIMEOUT_MS`; never bytes in the answer. Never logs the path.
     */
    async workSessionDownload(
      body: AgentChannelWorkSessionDownload,
      signal?: AbortSignal,
    ): Promise<AgentChannelWorkSessionDownloadResponse> {
      const raw = await request(
        "POST",
        "/work-sessions/download",
        body,
        signal,
        1,
        WORK_SESSION_FILE_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelWorkSessionDownloadResponse.parse(raw);
    },
    /**
     * `ocw_conversation_open` (07.17 D-02, PD-07): the run turn's ids and the items it found; the API takes the
     * automation, the run, the target and the person from the stored turn, dedupes by key and applies the caps. One
     * attempt (the route claims a tool call each time). Refusals are a 200 `{ok: false, code, sentence}`; an ended turn
     * throws (404 `unknown_turn`). Never logs the items.
     */
    async conversationOpen(
      body: AgentChannelConversationOpen,
      signal?: AbortSignal,
    ): Promise<AgentChannelConversationOpenResponse> {
      const raw = await request(
        "POST",
        "/conversations/open",
        body,
        signal,
        1,
        CONVERSATION_OPEN_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelConversationOpenResponse.parse(raw);
    },
    /**
     * `ocw_chat_open` (07.23 D-03, D-12): the turn's ids, the bot's key and the chat's title, emoji and first message;
     * the API takes the owner from the stored turn, decides (owner turns only, the daily cap, idempotent per turn and
     * key) and audits. One attempt (the route claims a tool call each time; the tool's key makes a call the model
     * repeats answer the same chat). Refusals are a 200 `{ok: false, code, sentence}`; an ended turn throws (404
     * `unknown_turn`). Never logs the title or the message.
     */
    async chatOpen(body: AgentChannelChatOpen, signal?: AbortSignal): Promise<AgentChannelChatOpenResponse> {
      const raw = await request("POST", "/chats/open", body, signal, 1, CHAT_OPEN_REQUEST_TIMEOUT_MS);
      return AgentChannelChatOpenResponse.parse(raw);
    },
    /**
     * `ocw_ask` (07.24 D-10, D-31): the turn's ids and the question's own fields; the API takes the person asked (the
     * turn's human) from the stored turn, decides (one open question per turn, 5 per conversation), posts the card and
     * audits. One attempt (the route claims a tool call each time; a call repeated after a lost answer reads
     * `question_open_in_turn`). Refusals are a 200 `{ok: false, code, sentence}`; an ended turn throws (404
     * `unknown_turn`). Never logs the question or the options.
     */
    async ask(body: AgentChannelAsk, signal?: AbortSignal): Promise<AgentChannelAskResponse> {
      const raw = await request("POST", "/questions", body, signal, 1, ASK_REQUEST_TIMEOUT_MS);
      return AgentChannelAskResponse.parse(raw);
    },
    async react(body: AgentChannelReact, signal?: AbortSignal): Promise<AgentChannelReactResponse> {
      return AgentChannelReactResponse.parse(
        await request("POST", "/reactions", body, signal, 1, ASK_REQUEST_TIMEOUT_MS),
      );
    },
    /**
     * `ocw_notice` (07.24 D-05, D-06, D-31): the turn's ids and the note's text; the API takes the owner from the stored
     * turn, decides (personal bots, owner turns, 20 a day), applies the owner's mutes and audits ids only. One attempt.
     * `delivered: false` means nothing was written. Refusals are a 200 `{ok: false, code, sentence}`; an ended turn
     * throws (404 `unknown_turn`). Never logs the text.
     */
    async notice(body: AgentChannelNotice, signal?: AbortSignal): Promise<AgentChannelNoticeResponse> {
      const raw = await request("POST", "/notices", body, signal, 1, NOTICE_REQUEST_TIMEOUT_MS);
      return AgentChannelNoticeResponse.parse(raw);
    },
    /**
     * `ocw_watch_report` (ADR-0157): what a watch's run found. The API decides what is told, posts at most one message and
     * one notice, and takes one report per run. Refusals are a 200; an ended turn throws (404 `unknown_turn`).
     */
    async watchReport(
      body: AgentChannelWatchReport,
      signal?: AbortSignal,
    ): Promise<AgentChannelWatchReportResponse> {
      const raw = await request("POST", "/watch-reports", body, signal, 1, NOTICE_REQUEST_TIMEOUT_MS);
      return AgentChannelWatchReportResponse.parse(raw);
    },
    /**
     * `ocw_file_send` (07.25 D-06, D-46): the turn's ids, the file's name and its text; the API re-decides the turn, the
     * tool on it, the caps (5 a turn, 50 a day, 10 files a message) and outside content, stores the bytes and attaches
     * them to the turn's reply. One attempt (the route claims a tool call each time). Refusals are a 200 `{ok: false,
     * code, sentence}`; an ended turn throws (404 `unknown_turn`). Never logs the name or the content.
     */
    async fileSend(body: AgentChannelFileSend, signal?: AbortSignal): Promise<AgentChannelFileSendResponse> {
      const raw = await request("POST", "/files/send", body, signal, 1, FILE_SEND_REQUEST_TIMEOUT_MS);
      return AgentChannelFileSendResponse.parse(raw);
    },
    async delegateBot(body: AgentChannelDelegate, signal?: AbortSignal): Promise<DelegateResult> {
      const raw = await request(
        "POST",
        "/delegation/propose",
        AgentChannelDelegate.parse(body),
        signal,
        1,
        PROFILE_REQUEST_TIMEOUT_MS,
      );
      return DelegateResult.parse(raw);
    },
    /**
     * `ocw_profile_propose` (07.26 D-06, D-07): the turn's event, an optional agent name and the ten sections; the API
     * takes the owner from the stored turn, decides (personal agents, owner turns, 5 a day, 6 KiB, no secrets), creates
     * the `memory.profile` approval the owner decides and posts the profile card. One attempt (a second call would post
     * a second card). Refusals are a 200 `{ok: false, code, sentence}` (a 4xx carrying that body rides on the error); an
     * ended turn throws (404 `unknown_turn`). Never logs a section or the name.
     */
    async profilePropose(
      body: AgentChannelProfilePropose,
      signal?: AbortSignal,
    ): Promise<AgentChannelProfileProposeResponse> {
      const raw = await request("POST", "/profile/propose", body, signal, 1, PROFILE_REQUEST_TIMEOUT_MS);
      return AgentChannelProfileProposeResponse.parse(raw);
    },
    /**
     * `ocw_skill_read` (07.26 D-21, D-22): the turn's event, a listed skill's name and optionally one of its files; the
     * API decides (the tool on the turn, listed skills only, 10 reads a turn) and answers the server-shipped text (at
     * most 32 KiB, trusted). One attempt (the route counts each read). Refusals are a 200 `{ok: false, code,
     * sentence}`; an ended turn throws (404 `unknown_turn`). Never logs the text.
     */
    async skillRead(
      body: AgentChannelSkillRead,
      signal?: AbortSignal,
    ): Promise<AgentChannelSkillReadResponse> {
      const raw = await request("POST", "/skills/read", body, signal, 1, SKILL_REQUEST_TIMEOUT_MS);
      return AgentChannelSkillReadResponse.parse(raw);
    },
    /**
     * `ocw_skill_draft` (07.27 D-11, D-12): the turn's event and the model's closed draft fields; the API takes the
     * asker from the stored turn, decides (the tool on the turn, the maintainer of an updated skill, the scanner, 1 a
     * turn, 10 a day, taint flagged) and posts the `skill_draft` card the asker saves. One attempt (a retry after a lost
     * answer could post a second card). Refusals are a 200 `{ok: false, code, sentence}` (a 4xx carrying that body rides
     * on the error); an ended turn throws (404 `unknown_turn`). Never logs the draft.
     */
    async skillDraft(
      body: AgentChannelSkillDraft | AgentChannelSkillChange,
      signal?: AbortSignal,
    ): Promise<AgentChannelSkillDraftResponse> {
      const raw = await request("POST", "/skills/draft", body, signal, 1, SKILL_DRAFT_REQUEST_TIMEOUT_MS);
      return AgentChannelSkillDraftResponse.parse(raw);
    },
    /**
     * `ocw_skill_find` (07.45 D-23, D-24, D-32): the turn's ids and the model's query, role hint and reason; the API
     * searches the catalog as the turn's human (3 a turn), may post one suggestion card (1 a turn, 10 a day) and answers
     * at most five results (the mirror drops any other key). One attempt (a retry could post a second card). Refusals are
     * a 200 `{ok: false, code, sentence}`; an ended turn throws (404 `unknown_turn`). Never logs the query or a result.
     */
    async skillFind(
      body: AgentChannelSkillFind,
      signal?: AbortSignal,
    ): Promise<AgentChannelSkillFindResponse> {
      const raw = await request("POST", "/skills/find", body, signal, 1, SKILL_FIND_REQUEST_TIMEOUT_MS);
      return AgentChannelSkillFindResponse.parse(raw);
    },
    /** 07.44 D-02. A draft can post a card, so never retry it automatically. */
    async apiDraft(body: AgentChannelApiDraft, signal?: AbortSignal): Promise<AgentChannelApiDraftResponse> {
      const raw = await request(
        "POST",
        "/connectors/api-draft",
        body,
        signal,
        1,
        API_DRAFT_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelApiDraftResponse.parse(raw);
    },
    // Each operation charges a live turn. Never retry after an uncertain response.
    async appDraft(
      body: AgentChannelMiniAppDraft,
      signal?: AbortSignal,
    ): Promise<AgentChannelMiniAppDraftResponse> {
      const input = AgentChannelMiniAppDraft.parse(body);
      const raw = await request("POST", "/mini-apps/draft", input, signal, 1, 15000);
      const answer = AgentChannelMiniAppDraftResponse.parse(raw);
      if (
        answer.ok &&
        (answer.kind !== input.kind ||
          (input.kind === "reference" &&
            (answer.kind !== "reference" ||
              answer.appId !== input.scope.appId ||
              answer.releaseId !== input.scope.releaseId)))
      )
        throw new Error("Mismatched mini app reference");
      return answer;
    },
    async appQuery(
      body: AgentChannelMiniAppQuery,
      signal?: AbortSignal,
    ): Promise<AgentChannelMiniAppQueryResponse> {
      const input = AgentChannelMiniAppQuery.parse(body);
      const raw = await request("POST", "/mini-apps/query", input, signal, 1, 15000);
      const result = AgentChannelMiniAppQueryResponse.parse(raw);
      if (result.ok) {
        const call = input.call;
        const fields = call.op === "ocw.db.get" ? call.fields : call.query.fields;
        if (
          result.page.rows.some(
            (row) =>
              (call.op === "ocw.db.get" && row.id !== call.id) ||
              (fields && Object.keys(row.values).some((key) => !fields.includes(key))),
          )
        )
          throw new Error("Mismatched mini app projection");
      }
      return result;
    },
    async appChange(
      body: AgentChannelMiniAppChange,
      signal?: AbortSignal,
    ): Promise<AgentChannelMiniAppChangeResponse> {
      const input = AgentChannelMiniAppChange.parse(body);
      const raw = await request("POST", "/mini-apps/change", input, signal, 1, 15000);
      const result = AgentChannelMiniAppChangeResponse.parse(raw);
      if (result.ok && input.call.op !== "ocw.db.create" && result.receipt.id !== input.call.id)
        throw new Error("Mismatched mini app receipt");
      return result;
    },
    /**
     * `ocw_connector_find` (07.26 D-25, D-26): the turn's ids and the query; the API searches as the turn's asker (5 a
     * turn, 50 a day per bot), may post one card and answers only trusted or pattern-checked fields per result (the
     * mirror drops any other key). One attempt (the route counts each find and may post a card). Refusals are a 200
     * `{ok: false, code, sentence}`; an ended turn throws (404 `unknown_turn`). Never logs the query or a result.
     */
    async connectorFind(
      body: AgentChannelConnectorFind,
      signal?: AbortSignal,
    ): Promise<AgentChannelConnectorFindResponse> {
      const raw = await request(
        "POST",
        "/connectors/find",
        body,
        signal,
        1,
        CONNECTOR_FIND_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelConnectorFindResponse.parse(raw);
    },
    /**
     * `ocw_connect` (07.41 D-01, R-05): the turn's ids and the model's closed words (service, account label, audience
     * words, language, workspace name); the API decides as the turn's asker (rights, audience, way in, 3 a turn and 30 a
     * day, taint), posts the `connect` card and answers one closed outcome plus labels (the mirror drops any other key).
     * One attempt (a retry after a lost answer could post a second card). Refusals are a 200 `{ok: false, code,
     * sentence}` (a 4xx carrying that body rides on the error); an ended turn throws (404 `unknown_turn`). Never logs
     * the body or the answer.
     */
    async connect(body: AgentChannelConnect, signal?: AbortSignal): Promise<AgentChannelConnectResponse> {
      const raw = await request("POST", "/connect", body, signal, 1, CONNECT_REQUEST_TIMEOUT_MS);
      return AgentChannelConnectResponse.parse(raw);
    },
    /**
     * `ocw_connections` (07.41 D-01, R-05): the turn's ids, the action and the model's closed words; the API decides as
     * the turn's asker (5 a turn and 60 a day; after outside content only list and narrowing), answers a list with
     * labels and audience names only, or posts the confirmation card. One attempt, as connect.
     */
    async connections(
      body: AgentChannelConnections,
      signal?: AbortSignal,
    ): Promise<AgentChannelConnectionsResponse> {
      const raw = await request("POST", "/connections", body, signal, 1, CONNECTIONS_REQUEST_TIMEOUT_MS);
      return AgentChannelConnectionsResponse.parse(raw);
    },
    /**
     * `ocw_reminder_create|list|cancel` (07.24 D-18, D-19, D-31): the turn's ids and the reminder's own fields (a local
     * wall time and an IANA zone, never an instant); the API takes the owner from the stored turn, decides (personal
     * bots, owner turns, 100 active per person per bot; a notice reminder is created, anything that runs later is a
     * proposal the owner approves, refused after outside content) and audits ids only. One attempt each: create has no
     * idempotency key (a retry after a lost answer could create a second reminder) and every route claims a call on the
     * turn. Refusals are a 200 `{ok: false, code, sentence}` (a 4xx carrying that body rides on the error); an ended
     * turn throws (404 `unknown_turn`). Never logs a name, a note, a prompt or a time.
     */
    async reminderCreate(
      body: AgentChannelReminderCreate,
      signal?: AbortSignal,
    ): Promise<AgentChannelReminderCreateResponse> {
      const raw = await request("POST", "/reminders", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return AgentChannelReminderCreateResponse.parse(raw);
    },
    // A proposal may have been recorded even when the response was lost. Never retry blindly.
    async automationManage(body: AgentChannelAutomationManage, signal?: AbortSignal) {
      const raw = await request("POST", "/automations/manage", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return AgentChannelAutomationManageResponse.parse(raw);
    },
    // A message may have been sent even when the response was lost: one attempt. The API makes a repeat the same request.
    async teammate(body: { eventId: string; agentId: string; call: TeammateInput }, signal?: AbortSignal) {
      const raw = await request("POST", "/teammate", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return TeammateResult.parse(raw);
    },
    /** ADR-0185. One attempt; a repeat on the same turn answers with the same card. */
    async computer(body: { eventId: string; agentId: string } & ComputerInput, signal?: AbortSignal) {
      const raw = await request("POST", "/computers", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return ComputerResult.parse(raw);
    },
    /** ADR-0173. One attempt: a save whose answer was lost may have been stored. */
    async apps(
      body: { eventId: string; agentId: string; tool: string; call: Record<string, unknown> },
      signal?: AbortSignal,
    ) {
      return AppToolReply.parse(await request("POST", "/apps", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS));
    },
    async workStatus(body: AgentChannelWorkStatus, signal?: AbortSignal) {
      const raw = await request("POST", "/work/status", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return AgentChannelWorkStatusResponse.parse(raw);
    },
    async workZoneSessions(body: AgentChannelWorkZoneSessions, signal?: AbortSignal) {
      const raw = await request("POST", "/work-zone/sessions", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return AgentChannelWorkZoneSessionsResponse.parse(raw);
    },
    // A proposal or a stop may have been recorded even when the response was lost. Never retry blindly.
    async workZoneControl(body: AgentChannelWorkZoneControl, signal?: AbortSignal) {
      const raw = await request("POST", "/work-zone/control", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return AgentChannelWorkZoneControlResponse.parse(raw);
    },
    // The card may be decided even when the response was lost. Never retry blindly.
    async approvalAnswer(body: AgentChannelApprovalAnswer, signal?: AbortSignal) {
      const raw = await request(
        "POST",
        "/approvals/answer",
        body,
        signal,
        1,
        APPROVAL_ANSWER_REQUEST_TIMEOUT_MS,
      );
      return AgentChannelApprovalAnswerResponse.parse(raw);
    },
    // A proposal may have been recorded even when the response was lost. Never retry blindly.
    async settings(body: AgentChannelSettings, signal?: AbortSignal) {
      const raw = await request("POST", "/settings", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return AgentChannelSettingsResponse.parse(raw);
    },
    async reminderList(
      body: AgentChannelReminderList,
      signal?: AbortSignal,
    ): Promise<AgentChannelReminderListResponse> {
      const raw = await request("POST", "/reminders/list", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return AgentChannelReminderListResponse.parse(raw);
    },
    async reminderCancel(
      body: AgentChannelReminderCancel,
      signal?: AbortSignal,
    ): Promise<AgentChannelReminderCancelResponse> {
      const raw = await request("POST", "/reminders/cancel", body, signal, 1, REMINDER_REQUEST_TIMEOUT_MS);
      return AgentChannelReminderCancelResponse.parse(raw);
    },
    /**
     * `ocw_task_start|continue|finish` (07.17.1.1.2 D-02, PD-04, PD-08): the turn's ids and the bot's own fields only;
     * the API takes the person, the conversation, the thread, the task and every budget from the stored turn and the
     * task row, and decides when the next turn comes. One attempt each (a lost start answer must not read as
     * `task_active`; a continue the model calls again only replaces the wait). A refusal is a 200 `{ok: false, code,
     * sentence}`; a 4xx carrying that body resolves to it too; an ended turn throws (404 `unknown_turn`). Never logs a
     * goal, a note or a summary.
     */
    async taskStart(
      body: AgentChannelTaskStart,
      signal?: AbortSignal,
    ): Promise<AgentChannelTaskStartResponse> {
      return AgentChannelTaskStartResponse.parse(await taskRequest("/tasks/start", body, signal));
    },
    async taskContinue(
      body: AgentChannelTaskContinue,
      signal?: AbortSignal,
    ): Promise<AgentChannelTaskContinueResponse> {
      return AgentChannelTaskContinueResponse.parse(await taskRequest("/tasks/continue", body, signal));
    },
    async taskFinish(
      body: AgentChannelTaskFinish,
      signal?: AbortSignal,
    ): Promise<AgentChannelTaskFinishResponse> {
      return AgentChannelTaskFinishResponse.parse(await taskRequest("/tasks/finish", body, signal));
    },
    /**
     * `ocw_hr_*` (07.19 D-30, PD-18): the turn's ids and the model's own fields, posted once to `/hr/<verb>`; the API
     * takes the asker, the audience and every amount from the stored turn and its own records, and answers
     * server-rendered text (relayed verbatim, bounded here) or `{ok: false, code, sentence}` (a 4xx carrying that body
     * resolves to it too); an ended turn throws (404 `unknown_turn`). Never logs a body or an answer.
     */
    async hr(verb: HrToolVerb, body: HrToolBody, signal?: AbortSignal): Promise<HrToolAnswer> {
      return HrToolAnswer.parse(boundHrText(await hrRequest(`/hr/${verb}`, body, signal)));
    },
    /**
     * `/compact` (07.27 D-32, D-53): what OpenClaw's `sessions.compact` did for the API's pending compaction, by its id
     * (done, failed, or busy when a run was active). Three attempts at most: the API applies a result only to its own
     * pending compaction once, so a retried report is harmless; a stale or foreign id is refused (and not retried).
     * The body is checked strictly before it leaves. Never logs anything but the id.
     */
    async compactionResult(
      compactionId: string,
      body: AgentChannelCompactionResult,
      signal?: AbortSignal,
    ): Promise<void> {
      const checked = AgentChannelCompactionResult.parse(body);
      await request("POST", `/compactions/${encodeURIComponent(compactionId)}/result`, checked, signal, 3);
    },
    /** ADR-0156: what the bot's model answered for a chat's name. The API takes one answer per request. */
    async chatTitleResult(
      requestId: string,
      body: AgentChannelChatTitleResult,
      signal?: AbortSignal,
    ): Promise<void> {
      const checked = AgentChannelChatTitleResult.parse(body);
      await request("POST", `/chat-titles/${encodeURIComponent(requestId)}/result`, checked, signal, 3);
    },
    /**
     * A marketplace install / uninstall outcome (D-14). Three attempts at most: the API applies a report only to the
     * row's current flow, so a retried report is harmless. Throws AgentChannelHttpError on a refusal (404 unknown
     * flow, 409 wrong state).
     */
    async reportPlugin(report: AgentChannelPluginReport, signal?: AbortSignal): Promise<void> {
      await request("POST", "/plugins/report", report, signal, 3);
    },
    /** `ws(s)://…/agent-channel/v1/ws` */
    wsUrl(): string {
      const url = new URL(`${base}/ws`);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return url.toString();
    },
    authHeader(): string {
      return `Bearer ${opts.token()}`;
    },
  };
}
