import {
  ADVANCED_CALL_REFUSALS,
  type AgentChannelConnectorCallResponse,
  type AgentChannelToolRefusal,
  type ConnectorAccountAudienceKind,
  type ConnectorAccountCustody,
  type ConnectorCallSurface,
  isApiConnector,
  isOrgCredentialMode,
  isStreamableMcp,
  mcpWireTransport,
  type PermissionMode,
} from "@ocw/contracts";
import type { mcpServers, Tx } from "@ocw/db";
import type { Core } from "../../core";
import { egressFor } from "../../lib/egress";
import type { AccountHereFacts, TurnAudience } from "../bot-capabilities";
import {
  type AccountCandidate,
  type AccountPickRefusal,
  accountChoiceTie,
  pickAccount,
} from "./account-choice";
import { accountCandidates } from "./account-store";
import { AdvancedRefusal, handleProviderError } from "./advanced/credentials";
import { keyStanding, type PreparedApiConnectorCall, runApiConnectorCall } from "./api-run";
import {
  type AccessToken,
  type AccountKey,
  accessTokenFor,
  credentialReference,
  forceRefresh,
  markNeedsReconnect,
} from "./credentials";
import { callTool, type McpTarget, McpUpstreamError } from "./mcp-client";
import { isProviderUrl } from "./providers/composio";
import { markNeedsKey } from "./providers/registry";
import { ConnectionProviderError } from "./providers/types";

/**
 * 07.42-01 (D-03, CC-22; ADR-0115 §3): the one core that chooses the account of a connector call and runs the call,
 * whoever asks. A bot turn reaches it through `/connectors/call` and `/http-requests` (`agent-channel/connectors.ts`), a
 * Work Zone prompt through the device bridge (ADR-0117). It holds no state.
 *
 * It decides which account answers, where its credential may go, when a token is refreshed, what the outcome is and
 * what the audit says about the account. It does NOT decide whether the call may happen: the caller has already
 * checked the principal, the offered tool, the approval, the limits and the taint, and afterwards writes the audit.
 * `candidatesFor` and `resolveCallAccount` run inside a transaction of the acting person (`actingUserOf`); any other
 * person's transaction finds no account. `execute` runs outside every transaction.
 */

type ServerRow = typeof mcpServers.$inferSelect;
/** What choosing an account reads of the catalog row. */
export type CallServer = Pick<ServerRow, "id" | "authMode" | "accountChoice">;
/** What the call itself reads of the catalog row. */
export type CallEndpoint = Pick<ServerRow, "url" | "transport">;

/** The person a bot is answering, with the conversation its account filter judges. */
export interface BotTurnPrincipal {
  kind: "bot_turn";
  organizationId: string;
  humanUserId: string;
  agentId: string;
  eventId: string;
  facts: AccountHereFacts;
  audience: TurnAudience | null;
}

/** The author of a Work Zone prompt. A sponsored prompt names the person who asked the bot and the bot. */
export interface WorkPromptPrincipal {
  kind: "work_prompt";
  organizationId: string;
  authorUserId: string;
  requesterUserId: string;
  sponsorAgentId: string | null;
  workSessionId: string;
  promptId: string;
  deviceId: string;
  /** The session's `connector_generation` this prompt was granted. */
  generation: string;
  tainted: boolean;
  permissionMode: PermissionMode;
}

/** The person who has a mini app open (ADR-0186). */
export interface MiniAppPrincipal {
  kind: "mini_app";
  organizationId: string;
  userId: string;
  appId: string;
}

/** Whose accounts a call may use. Closed: a new caller is a new kind here, with its own audit surface. */
export type ConnectorPrincipal = BotTurnPrincipal | WorkPromptPrincipal | MiniAppPrincipal;

/** Where the call ran, as the audit says it: from the principal alone, never from a caller. */
export function surfaceOf(
  principal: ConnectorPrincipal,
): Extract<ConnectorCallSurface, "bot_turn" | "work_zone" | "mini_app"> {
  switch (principal.kind) {
    case "bot_turn":
      return "bot_turn";
    case "work_prompt":
      return "work_zone";
    case "mini_app":
      return "mini_app";
  }
}

/**
 * Whose accounts are candidates. A prompt never brings a bot's own accounts, not even a sponsored one (07.42 D-05): the
 * SQL function returns a bot's account only for the agent it is asked for.
 */
function actingOf(principal: ConnectorPrincipal): { userId: string; agentId: string | null } {
  switch (principal.kind) {
    case "bot_turn":
      return { userId: principal.humanUserId, agentId: principal.agentId };
    case "work_prompt":
      return { userId: principal.authorUserId, agentId: null };
    // Their own accounts and those shared with them, never the ones of the app's owner.
    case "mini_app":
      return { userId: principal.userId, agentId: null };
  }
}

/**
 * The custodies a server's mode runs with (07.40 D-05): an organization-credential mode only the organization's own
 * accounts (never a member's or a bot's, 07.14); a per-member mode the person's own, the turn's bot's fixed account
 * (07.26) and shared organization-custody accounts sealed since 07.40 (plans 13 and 15).
 */
const ORG_CUSTODIES: ReadonlySet<ConnectorAccountCustody> = new Set(["org"]);
const MEMBER_CUSTODIES: ReadonlySet<ConnectorAccountCustody> = new Set(["member", "bot", "org"]);
export const custodiesOf = (server: Pick<ServerRow, "authMode">): ReadonlySet<ConnectorAccountCustody> =>
  isOrgCredentialMode(server.authMode) ? ORG_CUSTODIES : MEMBER_CUSTODIES;

/** The caller's own rule on who reads the result. It only narrows, and keeps the order it was given. */
export type AccountFilter = (tx: Tx, all: AccountCandidate[]) => Promise<AccountCandidate[]>;

export type AccountReference = Awaited<ReturnType<typeof credentialReference>>;

export type ResolvedCallAccount =
  | {
      account: AccountCandidate;
      key: AccountKey;
      reference: AccountReference;
      /** The caller refuses anything but `connected`; it never tries another account. */
      status: "connected" | "needs_reconnect" | "not_connected";
      /** Another account could have answered too, so the answer says which one did (ADR-0166). */
      several: boolean;
      /** The accounts it was picked from: the ones that may answer this call. */
      kept: AccountCandidate[];
    }
  /** `tie`: the accounts `accounts` names, for the person to choose from; empty unless `account_choice_required`. */
  | { refused: AccountPickRefusal; accounts: string[]; nameIt?: true; tie: AccountCandidate[] }
  /** No account to use. `any`: some exist, but the filter kept none. */
  | { none: true; any: boolean };

/** What every audit row of a call says about its account. */
export interface ConnectorCallAudit {
  accountId: string;
  audience: ConnectorAccountAudienceKind;
  surface: ReturnType<typeof surfaceOf>;
  credential: "member" | "organization" | "bot";
}

/** A usable token. One with a `target` belongs to that endpoint, not to the catalog's (07.43). */
export type CallToken =
  | (Extract<AccessToken, { ok: true }> & { target?: McpTarget })
  | Extract<AccessToken, { ok: false }>;
type UsableToken = Extract<CallToken, { ok: true }>;

export type ConnectorCallFailure = {
  code: Extract<AgentChannelToolRefusal, "egress_refused" | "upstream_error" | "timeout">;
  outcome: "blocked" | "error";
};

/** ADR-0183: `full` is the whole text of a cut answer. It stays in the API: a caller names the fields it sends on. */
export type ConnectorCallAnswer = AgentChannelConnectorCallResponse & { full?: string };

/** Nothing of an answer over the transport's cap was read, and the service did get the call. */
const TOO_LARGE_ANSWER: ConnectorCallAnswer = {
  content:
    "The service's answer was over 4 MB, so none of it was read. If this call only reads, ask for less: filters, " +
    "dates, fewer fields, or page by page. If it sends or changes something, it may have been done: check before any repeat.",
  truncated: false,
  isError: true,
};

/** The service refused the key for this action and accepted it for another one (ADR-0194). */
const ONE_ACTION_REFUSED: ConnectorCallAnswer = {
  content:
    "The service refused this action for this key (401) but accepts the key for others. The account stays connected: " +
    "don't ask the person to connect again. Tell them this action needs another kind of key or permission.",
  truncated: false,
  isError: true,
};

export type ConnectorCallOutcome = {
  apiAudit?: {
    transport: "http-api";
    host: string;
    method: string;
    httpStatus: number | null;
    bytes: number;
    /** The read made only to see whether the key still works after a 401; its answer is dropped. */
    keyCheck?: string;
    apiVersionId: string;
  };
  durationMs: number;
  /** Whether a request to the service was started. */
  sent: boolean;
} & (
  | {
      kind: "answer";
      answer: ConnectorCallAnswer;
      /** The service refused for a missing permission; `answer` is our fixed sentence. */
      scopeRefused: boolean;
    }
  | { kind: "refused"; reason: "not_connected" | "needs_reconnect" }
  | ({ kind: "failed" } & ConnectorCallFailure)
);

export interface ConnectorCallDeps {
  accountCandidates: typeof accountCandidates;
  credentialReference: typeof credentialReference;
  accessTokenFor: (core: Core, key: AccountKey) => Promise<CallToken>;
  forceRefresh: (core: Core, key: AccountKey) => Promise<CallToken>;
  markNeedsReconnect: typeof markNeedsReconnect;
  markNeedsKey: typeof markNeedsKey;
  callTool: typeof callTool;
}

export interface ConnectorCallService {
  /** The acting person's accounts on a server: `all` its mode runs with, and those the caller's filter `kept`. */
  candidatesFor(
    tx: Tx,
    p: { principal: ConnectorPrincipal; server: Pick<ServerRow, "id" | "authMode">; filter: AccountFilter },
  ): Promise<{ all: AccountCandidate[]; kept: AccountCandidate[] }>;
  /**
   * The one account a call uses (`pickAccount`). Leave `requestedLabel` out when no account was named, and
   * `boundAccountId` out when no approval binds one (null is a grant from before 07.40). `chosenAccountId` is the
   * person's stored choice in a conversation, null where there is none (always for a `work_prompt`).
   */
  resolveCallAccount(
    tx: Tx,
    p: {
      principal: ConnectorPrincipal;
      server: CallServer;
      requestedLabel?: string | undefined;
      boundAccountId?: string | null | undefined;
      chosenAccountId: string | null;
      /** The call changes something: with several accounts, one must be named or chosen (ADR-0166). */
      mustName: boolean;
      filter: AccountFilter;
    },
  ): Promise<ResolvedCallAccount>;
  /**
   * One tool call with the account `key` names. `tool` is the service's own name for it. `fixed` says who set up a
   * bot's fixed account, and is null for any other. Never throws for the service's or the token's errors.
   */
  execute(p: {
    key: AccountKey;
    server: CallEndpoint;
    tool: string;
    arguments: Record<string, unknown>;
    fixed: { setBy: string | null } | null;
    api?: PreparedApiConnectorCall | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<ConnectorCallOutcome>;
  auditFields(
    principal: ConnectorPrincipal,
    account: Pick<AccountCandidate, "accountId" | "audienceKind" | "custody">,
  ): ConnectorCallAudit;
}

/** How long one request to a service may take. */
export const CONNECTOR_CALL_TIMEOUT_MS = 30_000;

/** Codes only: an upstream error (which may carry response text) is never logged or returned. */
export function connectorFailureOf(err: unknown): ConnectorCallFailure {
  if (err instanceof McpUpstreamError) {
    if (err.code === "timeout") return { code: "timeout", outcome: "error" };
    if (err.code === "egress_refused") return { code: "egress_refused", outcome: "blocked" };
  }
  return { code: "upstream_error", outcome: "error" };
}

/** The scope names of an `insufficient_scope` challenge (plain scope tokens only, at most 10). */
function missingScopes(challenge: string | undefined): string[] {
  const raw = /\bscope\s*=\s*"([^"]*)"/iu.exec(challenge ?? "")?.[1] ?? "";
  return raw
    .split(/\s+/u)
    .filter((s) => /^[A-Za-z0-9:._/-]{1,64}$/u.test(s))
    .slice(0, 10);
}

/**
 * What the model reads when the account lacks a permission (CONN-02): the scopes, never a token. The member's account
 * is reconnected by the member; the organization's (07.14 PD-10) by an admin.
 */
function insufficientScopeAnswer(
  err: McpUpstreamError,
  custody: ConnectorAccountCustody,
  fixed: { setBy: string | null } | null,
): AgentChannelConnectorCallResponse {
  const scopes = missingScopes(err.wwwAuthenticate);
  const asks = scopes.length > 0 ? ` (it asks for: ${scopes.join(", ")})` : "";
  if (fixed) {
    // 07.26 D-31: the bot's fixed account is the configurer's to reconnect, never the asker's.
    const who = fixed.setBy ? `Ask ${fixed.setBy}, who set it up,` : "Ask the person who set it up";
    return {
      content: `The service refused this: the fixed account this bot uses is missing a permission it needs${asks}. ${who} to reconnect it and allow it.`,
      truncated: false,
      isError: true,
    };
  }
  if (custody === "org") {
    return {
      content: `The service refused this: the organization's account is missing a permission it needs${asks}. An admin can reconnect it in Settings › MCP servers.`,
      truncated: false,
      isError: true,
    };
  }
  return {
    content:
      "The service refused this: the account of the person who asked is missing a permission it needs" +
      asks +
      ". They can reconnect in Settings › Connections and allow it, or ask an admin.",
    truncated: false,
    isError: true,
  };
}

/** The one place that says where a token's request goes: its own endpoint when it has one, else the catalog's. */
function callTargetOf(server: CallEndpoint, token: UsableToken): McpTarget {
  const transport = mcpWireTransport(server.transport);
  if (!transport) throw new McpUpstreamError("egress_refused");
  return token.target ?? { url: server.url ?? "", transport };
}

/** 07.14 review CR-01: a credential checked against another URL than the one about to be called is never sent. */
const elsewhere = (server: CallEndpoint, token: UsableToken) => token.url !== callTargetOf(server, token).url;

export function createConnectorCallService(
  core: Core,
  overrides: Partial<ConnectorCallDeps> = {},
): ConnectorCallService {
  const deps: ConnectorCallDeps = {
    accountCandidates,
    credentialReference,
    accessTokenFor,
    forceRefresh,
    markNeedsReconnect,
    markNeedsKey,
    callTool,
    ...overrides,
  };

  const candidatesFor: ConnectorCallService["candidatesFor"] = async (tx, { principal, server, filter }) => {
    const custodies = custodiesOf(server);
    const all = (await deps.accountCandidates(tx, { serverId: server.id, ...actingOf(principal) })).filter(
      (c) => custodies.has(c.custody),
    );
    return { all, kept: all.length === 0 ? [] : await filter(tx, all) };
  };

  return {
    candidatesFor,

    async resolveCallAccount(tx, p) {
      const { principal, server } = p;
      const { all, kept } = await candidatesFor(tx, p);
      const input = {
        candidates: kept,
        requestedLabel: p.requestedLabel,
        boundAccountId: p.boundAccountId,
        accountChoice: server.accountChoice,
        chosenAccountId: p.chosenAccountId,
        mustName: p.mustName,
      };
      const pick = pickAccount(input);
      if ("refused" in pick) return { ...pick, tie: accountChoiceTie(input) };
      if ("none" in pick) return { none: true, any: all.length > 0 };
      const account = pick.account;
      // Its id and custody, never a request field (the credential module re-checks both).
      const key: AccountKey = {
        principal: "account",
        accountId: account.accountId,
        custody: account.custody,
        organizationId: principal.organizationId,
        serverId: server.id,
        actingUserId: actingOf(principal).userId,
      };
      const reference = await deps.credentialReference(tx, key);
      const stored = reference?.status;
      const status = stored === "connected" || stored === "needs_reconnect" ? stored : "not_connected";
      return { account, key, reference, status, several: kept.length > 1, kept };
    },

    async execute({ key: accountKey, server, tool, arguments: args, fixed, signal, api }) {
      const key = api ? { ...accountKey, apiVersionId: api.versionId } : accountKey;
      const started = Date.now();
      let sent = false;
      let apiAudit: ConnectorCallOutcome["apiAudit"];
      const run = async (token: UsableToken) => {
        if (api) {
          const credential = token.secretParts[0];
          if (!credential || token.target || token.url !== api.baseUrl)
            throw new McpUpstreamError("egress_refused");
          const result = await runApiConnectorCall(core, {
            prepared: api,
            credential,
            additionalSecrets: token.secretParts,
            signal,
          });
          apiAudit = {
            transport: "http-api",
            host: api.request.url.host,
            method: api.tool.method,
            apiVersionId: api.versionId,
            httpStatus: result.httpStatus,
            bytes: result.bytes,
          };
          sent ||= result.ok || result.code !== "egress_refused";
          if (!result.ok) throw new McpUpstreamError(result.code);
          return result.answer;
        }
        sent = true;
        return deps.callTool(
          egressFor(core.env),
          callTargetOf(server, token),
          { headerName: token.headerName, headerValue: token.headerValue },
          { name: tool, arguments: args },
          {
            timeoutMs: CONNECTOR_CALL_TIMEOUT_MS,
            redact: token.secretParts,
            ...(signal ? { signal } : {}),
          },
        );
      };
      const answered = (answer: ConnectorCallAnswer, scopeRefused = false) =>
        ({ kind: "answer", answer, scopeRefused }) as const;
      const refused = (reason: "not_connected" | "needs_reconnect") => ({ kind: "refused", reason }) as const;
      const unauthorized = (err: unknown) => err instanceof McpUpstreamError && err.code === "unauthorized";

      const attempt = async () => {
        if (
          isApiConnector(server.transport) !== !!api ||
          (api &&
            (api.serverId !== key.serverId || api.accountId !== key.accountId || api.tool.name !== tool))
        )
          throw new McpUpstreamError("egress_refused");
        const token = await deps.accessTokenFor(core, key);
        if (!token.ok) return refused(token.reason);
        if (api ? token.target || token.url !== api.baseUrl : elsewhere(server, token))
          return refused("needs_reconnect");
        if (token.target?.provider || (token.target && token.headerName.toLowerCase() === "x-api-key")) {
          let current = token;
          let recreated = false;
          let waited = false;
          const base = core.env.composioBaseUrl;
          while (true) {
            if (
              !base ||
              base !== server.url ||
              !current.target?.provider ||
              !isStreamableMcp(current.target.transport) ||
              current.headerName !== "x-api-key" ||
              current.url === base ||
              current.url !== current.target.url ||
              !isProviderUrl(base, current.url)
            )
              return refused("needs_reconnect");
            try {
              return answered(await run(current));
            } catch (error) {
              if (error instanceof ConnectionProviderError && error.code === "not_found" && !recreated) {
                recreated = true;
                const replacement = await deps.forceRefresh(core, key);
                if (!replacement.ok) return refused("needs_reconnect");
                current = replacement;
                continue;
              }
              await handleProviderError(error, waited, () =>
                deps.markNeedsKey(
                  core,
                  { organizationId: key.organizationId, userId: key.actingUserId },
                  new Date(started),
                ),
              );
              waited = true;
            }
          }
        }
        try {
          return answered(await run(token));
        } catch (err) {
          if (!unauthorized(err)) throw err;
        }
        // A 401 on a token that still looked valid: exactly one forced refresh and one retry (D-01).
        if (api && api.auth.kind !== "oauth_company_app") {
          // ADR-0194: a service may refuse one action with a 401 (an admin's action, another kind of key). The key
          // check, which worked when the key was saved, says whether the key itself is lost; without one, this 401 does.
          if (api.keyCheck) {
            const standing = await keyStanding(core, {
              check: api.keyCheck,
              credential: token.secretParts[0] ?? "",
              additionalSecrets: token.secretParts,
              signal,
            });
            if (apiAudit) apiAudit.keyCheck = api.keyCheck.tool.name;
            if (standing === "accepted" || standing === "known") return answered(ONE_ACTION_REFUSED);
            // Anything but a clear no decides nothing about a key that others may share.
            if (standing !== "refused") throw new McpUpstreamError("upstream_error");
          }
          await deps.markNeedsReconnect(core, { ...key, code: "upstream_unauthorized" });
          return refused("needs_reconnect");
        }
        const fresh = await deps.forceRefresh(core, key);
        // An account hosted elsewhere never falls back to the catalog's URL.
        const lostTarget = fresh.ok && !!token.target && !fresh.target;
        if (
          !fresh.ok ||
          lostTarget ||
          (api ? fresh.target || fresh.url !== api.baseUrl : elsewhere(server, fresh))
        )
          return refused("needs_reconnect");
        try {
          return answered(await run(fresh));
        } catch (err) {
          if (!unauthorized(err)) throw err;
        }
        const marked = await deps.markNeedsReconnect(core, { ...key, code: "upstream_unauthorized" });
        // Client credentials (07.14 review WR-03): only the token was dropped, the connection stands and the
        // next call re-grants; this call is the server's error, not an admin's reconnect.
        return marked === "token_dropped"
          ? ({ kind: "failed", code: "upstream_error", outcome: "error" } as const)
          : refused("needs_reconnect");
      };

      const result = await attempt().catch((err: unknown) =>
        err instanceof AdvancedRefusal
          ? answered({ content: ADVANCED_CALL_REFUSALS[err.reason], isError: true, truncated: false })
          : err instanceof McpUpstreamError && err.code === "insufficient_scope"
            ? answered(insufficientScopeAnswer(err, key.custody, fixed), true)
            : err instanceof McpUpstreamError && err.tooLarge
              ? answered(TOO_LARGE_ANSWER)
              : ({ kind: "failed", ...connectorFailureOf(err) } as const),
      );
      return { ...result, sent, durationMs: Date.now() - started, ...(apiAudit ? { apiAudit } : {}) };
    },

    auditFields: (principal, account) => ({
      accountId: account.accountId,
      audience: account.audienceKind,
      surface: surfaceOf(principal),
      credential: account.custody === "org" ? "organization" : account.custody,
    }),
  };
}
