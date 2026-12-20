import type { KeyUseRefusal } from "@ocw/contracts";
import {
  AgentChannelConnectorCall,
  type AgentChannelHttpMethod,
  AgentChannelHttpRequest,
  AgentChannelHttpResponse,
  type AgentChannelToolRefusal,
  BUILTIN_TOOLS,
  ConnectorSafeName,
  HTTP_TOOL_LIMITS,
  type ToolApprovalRefusal,
  type TurnToolFlags,
} from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { App, Core } from "../../core";
import { EgressRefusedError, egressFor, readCapped } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import { audienceOf } from "../ai-chat";
import { currentTurn } from "../bot-capabilities";
import {
  claimKeyUse,
  findVaultItemByHandle,
  finishKeyUse,
  hostAllowed,
  injectionFor,
  lockKeyUseSources,
  openVaultSecret,
  pathAllowed,
  prepareKeyUse,
  privateAllowFor,
  recordSecretUsed,
  sanitizeModelHeaders,
  type VaultItemRow,
} from "../keychain";
import type { PermissionService } from "../organization";
import { proxyActivity } from "./activity-report";
import { cellOf } from "./auth";
import { noTrigger } from "./cards";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, finishToolCall, liveTurn } from "./claim";
import { callConnector } from "./connectors";
import { awaitHelperApproval } from "./subagent-return";
import {
  APPROVAL_MESSAGES,
  approvalDetails,
  approvalVerdict,
  type ToolApprovalGate,
  turnAtCap,
} from "./tool-calls";

/**
 * `POST /agent-channel/v1/http-requests` (07.4-11; D-04, D-06, D-07; CONN-05): the cell's `ocw_http_request` sends one
 * request with a keychain key named by its handle. The model never sees the key: the API resolves it for the turn's bot
 * acting for the turn's human (`agent_turns.user_id`, never a body field), injects it towards an allowed host only and
 * redacts it from the answer.
 *
 * Order (refusals before the claim are recorded and audited through `claimToolCall`; nothing calls out in a tx):
 *   1. tx0 (no user): the turn's human, read from the turn ledger; no such turn of this agent → 403 `no_trigger`;
 *   2. tx1, opened AS that human (owner-only RLS on personal keys: never no user, never another member):
 *      the live turn (its human still reads the conversation, else 403 `no_trigger`) → the tool on the turn
 *      (`not_in_turn`) → the turn re-decided now, audience rule included (`policy_changed`) → the key: usable here
 *      (`handle_not_allowed`), a member-account key the audience rule withholds here (`member_account`), or a unit key
 *      some reader here is outside of (`unit_audience`, 07.4-12) → host and
 *      path (`host_not_allowed`) → the approval decision (07.5-11: `approvalForCall` with tool `ocw_http_request` and
 *      `{handle, method, url, headers, body}` as the arguments; 409 `approval_required` … with `details`, never a
 *      secret opened or a request sent before it) → the claim (caps, taint: GET/HEAD read, other methods
 *      side-effecting; a consumed grant lifts the taint condition for this call only) → the sealed value opened with
 *      its own AAD;
 *   3. outside any tx: the header (an `oauth` token through the guard), the request through the egress guard
 *      (pinned public addresses, a personal key never reaches a private one, a unit key only the admin-listed ones,
 *      platform hosts never; no redirects; 256 KB; 15 s);
 *   4. tx2 (as the human): `bot.tool_call.completed` and `secret.used` with ids, handle, host, method, status, size and
 *      duration, never the value, the path, the query or a body.
 * The answer keeps `content-type` only, a redirect's Location as its host, and a textual body with every part of the
 * secret replaced by `[redacted]`.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.httpRequest;
const TIMEOUT_MS = 15_000;
const MAX_BYTES = HTTP_TOOL_LIMITS.responseBodyBytes;
const REDACTED = "[redacted]";

/** GET and HEAD read; every other method may change something on the other side (D-08 taint rule). */
const READ_METHODS: ReadonlySet<AgentChannelHttpMethod> = new Set(["GET", "HEAD"]);
const flagsFor = (method: AgentChannelHttpMethod): TurnToolFlags => ({
  untrustedOutput: true,
  sideEffecting: !READ_METHODS.has(method),
});

type Refusal =
  | Extract<
      AgentChannelToolRefusal,
      | "not_in_turn"
      | "policy_changed"
      | "member_account"
      | "unit_audience"
      | "handle_not_allowed"
      | "host_not_allowed"
      | "cap_reached"
      | "tainted"
    >
  | ToolApprovalRefusal
  | KeyUseRefusal;
type Failure = Extract<AgentChannelToolRefusal, "egress_refused" | "upstream_error" | "timeout">;

const MESSAGES: Record<Refusal | Failure, string> = {
  // First, so this route's own wording of a shared code (`policy_changed`) stays exactly as before.
  ...APPROVAL_MESSAGES,
  key_use_pending: "The key owner must review this request in Keychain.",
  key_use_declined: "The key owner declined this request.",
  key_use_unavailable: "This use is no longer available.",
  key_use_unknown: "The result is uncertain. Stop and have the owner check the status.",
  not_in_turn: "That tool was not offered on this turn",
  policy_changed: "That tool is no longer available on this turn",
  member_account: "That key belongs to a member's own account and is not used in this conversation",
  unit_audience: "That key belongs to a unit, and people outside that unit read this conversation",
  handle_not_allowed: "That key is not available to this bot for this person",
  host_not_allowed: "That key may not be sent to this address",
  cap_reached: "This turn reached its tool call limit",
  tainted: "This turn read untrusted content and can no longer make changes",
  egress_refused: "The address is not reachable from the workspace",
  upstream_error: "The request failed",
  timeout: "The request timed out",
};

/** Content types whose body is returned to the model as text. */
const TEXTUAL =
  /^(text\/|application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded|x-ndjson|yaml|x-yaml|graphql)\b|application\/[a-z0-9.+-]+\+(json|xml)\b)/i;

/** Every occurrence of every secret part replaced (longest first: `secretParts` is sorted). */
function redact(text: string, parts: readonly string[]): string {
  let out = text;
  for (const part of parts) if (part.length > 0) out = out.split(part).join(REDACTED);
  return out;
}

/** At most `max` UTF-8 bytes, cut on a character boundary. */
function capUtf8(text: string, max: number): { text: string; cut: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return { text, cut: false };
  let end = max;
  // Step back over continuation bytes so the cut never splits a character.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
}

/** A Location's host only (never its path or query, which could echo a secret). */
function redirectHostOf(location: string | null, base: URL): string | null {
  if (!location) return null;
  try {
    const host = new URL(location, base).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host.length > 0 && host.length <= 253 ? host : null;
  } catch {
    return null;
  }
}

function failureOf(err: unknown): { code: Failure; outcome: "blocked" | "error" } {
  if (err instanceof EgressRefusedError) {
    if (err.code === "timeout") return { code: "timeout", outcome: "error" };
    if (err.code === "network_error" || err.code === "dns_failed" || err.code === "too_large") {
      return { code: "upstream_error", outcome: "error" };
    }
    return { code: "egress_refused", outcome: "blocked" };
  }
  return { code: "upstream_error", outcome: "error" };
}

type Decided =
  | { refused: "no_trigger" }
  | { refused: Refusal; details?: Record<string, unknown> }
  | {
      go: {
        turn: AgentTurnRow;
        item: VaultItemRow;
        callId: string;
        privateAllow: string[];
        secret: Awaited<ReturnType<typeof openVaultSecret>> | null;
      };
    };

export function registerHttpRequestRoutes(
  scope: App,
  core: Core,
  perms: PermissionService,
  toolApproval: ToolApprovalGate,
): void {
  scope.post(
    "/http-requests",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelHttpRequest,
        response: { 200: AgentChannelHttpResponse },
      },
    },
    async (req) => {
      const cell = cellOf(req);
      const body = req.body;
      const url = new URL(body.url);
      if (ConnectorSafeName.safeParse(body.handle).success) {
        let payload: unknown;
        try {
          payload = JSON.parse(body.body ?? "");
        } catch {
          payload = null;
        }
        const rpc = z
          .strictObject({
            jsonrpc: z.literal("2.0"),
            id: z.union([z.number().int(), z.string().max(80)]),
            method: z.literal("tools/call"),
            params: z.strictObject({
              name: z.string().min(1).max(128),
              arguments: z.record(z.string(), z.unknown()).optional(),
            }),
          })
          .safeParse(payload);
        if (!rpc.success || body.method !== "POST" || body.headers !== undefined)
          throw new HttpError(
            400,
            "invalid_request",
            "A connector accepts only a tools/call POST without custom headers",
          );
        const request = AgentChannelConnectorCall.safeParse({
          agentId: body.agentId,
          eventId: body.eventId,
          account: body.account,
          toolCallId: body.toolCallId,
          connector: body.handle,
          tool: rpc.data.params.name,
          arguments: rpc.data.params.arguments,
        });
        if (!request.success)
          throw new HttpError(400, "invalid_request", "Check the connector request fields");
        const result = await callConnector(core, perms, toolApproval, cell, request.data, url);
        return {
          status: result.isError ? 422 : 200,
          contentType: "text/plain",
          body: result.content,
          truncated: result.truncated,
          redirectHost: null,
        };
      }
      if (body.account !== undefined)
        throw new HttpError(409, "account_not_applicable", "A keychain handle has no account selector");

      // Host (and port) only: never the path or the query.
      const target = url.host.toLowerCase();
      const meta = { handle: body.handle, method: body.method, eventId: body.eventId };

      // 1. The turn's human, from the ledger: no session user is ever taken from the request.
      const humanUserId = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx) => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (turn && turn.agentId === body.agentId) return turn.userId;
          await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "no_trigger", metadata: meta });
          return null;
        },
      );
      if (!humanUserId) throw noTrigger();

      // 2. Everything decided as that human, in one short transaction without any outbound call.
      const decided = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: humanUserId },
        async (tx): Promise<Decided> => {
          const turn = await liveTurn(tx, core, body);
          if (!turn || turn.userId !== humanUserId) {
            await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "no_trigger", metadata: meta });
            return { refused: "no_trigger" };
          }
          const refuse = async (
            reason: Refusal,
            item: VaultItemRow | null = null,
            extra: Record<string, unknown> = {},
          ): Promise<Decided> => {
            await claimToolCall(tx, core, {
              cell,
              turn,
              tool: TOOL,
              flags: flagsFor(body.method),
              web: false,
              sourceKind: "vault",
              sourceId: item?.id ?? null,
              target,
              reason,
              metadata: { ...meta, ...extra },
            });
            const approvalId = typeof extra.approvalId === "string" ? extra.approvalId : undefined;
            await proxyActivity(tx, core, turn, {
              toolCallId: body.toolCallId,
              tool: "ocw_http_request",
              ...(approvalId ? { target, approvalId } : {}),
              outcome: approvalId ? "waiting_approval" : "refused",
            });
            return { refused: reason };
          };

          if (!turn.tools.includes(TOOL)) return refuse("not_in_turn");
          const hint = await findVaultItemByHandle(tx, body.handle);
          if (hint) await lockKeyUseSources(tx, turn.eventId, hint.id);
          const now = await currentTurn(
            tx,
            perms,
            {
              agentId: turn.agentId,
              humanUserId: turn.userId,
              conversationKind: turn.conversationKind,
              conversationId: turn.conversationId,
            },
            core.env,
            turn.conversationKind === "ai_chat" ? await audienceOf(tx, turn.conversationId) : null,
          );
          if (!now.tools.includes(TOOL)) return refuse("policy_changed");

          // Resolved in the cell's organization as the turn's human: another member's personal key is invisible.
          const item = await findVaultItemByHandle(tx, body.handle);
          if (item && now.keys.memberAccount.some((k) => k.id === item.id)) {
            // The member's own key, withheld here by the audience rule (D-03): only their DM, an AI chat nobody else
            // reads, or a conversation they shared it with.
            return refuse("member_account", item);
          }
          if (item && now.keys.unitAudience.some((k) => k.id === item.id)) {
            // A unit's key, withheld here: someone outside that unit reads this conversation (WINDOWS #191).
            return refuse("unit_audience", item);
          }
          const usable = item ? now.keys.usable.find((k) => k.id === item.id) : undefined;
          if (!item || !usable || item.id !== hint?.id) return refuse("handle_not_allowed");
          if (!hostAllowed(item.allowedHosts, url) || !pathAllowed(item.allowedPathPrefix, url)) {
            return refuse("host_not_allowed", item);
          }

          // 07.5-11 (D-04, APPROVE-01): the approval decision on exactly this request, before the secret is opened or
          // anything is sent. With a rule, the caps first (a failed claim does not consume the grant).
          // Personal key use has a separate owner continuation and cannot resume a private lane.
          if (
            turn.privateKind &&
            (item.scope === "personal" || !(await core.guardPrivateTurn?.(tx, turn, TOOL)))
          )
            return refuse("policy_changed", item);
          if (await turnAtCap(tx, turn.eventId, false)) {
            return refuse("cap_reached", item);
          }
          const args = {
            handle: body.handle,
            method: body.method,
            url: body.url,
            ...(body.headers !== undefined ? { headers: body.headers } : {}),
            ...(body.body !== undefined ? { body: body.body } : {}),
          };
          const prepared = await toolApproval.prepareApprovalForCall(tx, {
            turn: { eventId: turn.eventId, agentId: turn.agentId },
            tool: TOOL,
            args,
            toolCallId: body.toolCallId ?? null,
            source: { kind: "vault", id: item.id, target },
          });
          const verdict = approvalVerdict(prepared.outcome);
          // The owner and policy are independent. The cell receives a closed code and never a
          // private request identifier. Neither side of a pending review spends the other.
          const use =
            item.scope === "personal" && (!verdict.reason || verdict.approval)
              ? await prepareKeyUse(tx, core, {
                  eventId: turn.eventId,
                  vaultItemId: item.id,
                  args,
                  approvalId: verdict.approval?.id ?? verdict.grantApprovalId,
                })
              : null;
          if (use?.kind === "pending") return refuse("key_use_pending", item);
          if (use?.kind === "refused") return refuse(use.reason, item);
          if (use && verdict.reason && verdict.approval) return refuse("key_use_pending", item);
          if (verdict.reason) {
            if (verdict.approval) await awaitHelperApproval(tx, core, turn, verdict.approval.id);
            await refuse(verdict.reason, item, verdict.metadata);
            return { refused: verdict.reason, details: approvalDetails(verdict) };
          }

          const claim = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: flagsFor(body.method),
            web: false,
            sourceKind: "vault",
            sourceId: item.id,
            target,
            reason: null,
            metadata: meta,
            grantApprovalId: verdict.grantApprovalId,
            prepared,
          });
          await proxyActivity(tx, core, turn, {
            toolCallId: body.toolCallId,
            tool: "ocw_http_request",
            target,
            outcome: claim.allowed ? "running" : "refused",
          });
          if (!claim.allowed) return { refused: claim.reason as Refusal };
          if (item.scope === "personal") {
            if (use?.kind !== "permitted")
              throw new HttpError(409, "key_use_unavailable", MESSAGES.key_use_unavailable);
            await claimKeyUse(tx, core, use, claim.callId);
          }
          const secret = await openVaultSecret(core, tx, item).catch(() => null);
          if (!secret) throw new HttpError(409, "key_use_unavailable", MESSAGES.key_use_unavailable);
          return {
            go: { turn, item, callId: claim.callId, privateAllow: await privateAllowFor(tx, item), secret },
          };
        },
      );
      if ("refused" in decided) {
        if (decided.refused === "no_trigger") throw noTrigger();
        throw new HttpError(
          409,
          decided.refused,
          MESSAGES[decided.refused],
          "details" in decided ? decided.details : undefined,
        );
      }

      // 3. The request, outside any transaction.
      const { turn, item, callId, privateAllow, secret } = decided.go;
      const started = Date.now();
      let failure: { code: Failure; outcome: "blocked" | "error" } | null = null;
      let answer: AgentChannelHttpResponse | null = null;
      let dispatched = false;
      let bytes = 0;
      try {
        if (!secret) throw new Error("value unavailable");
        const injection = await injectionFor(core, item, secret, privateAllow);
        const headers = {
          ...sanitizeModelHeaders(body.headers ?? {}, injection.headerName),
          [injection.headerName]: injection.headerValue,
        };
        const sendsBody = body.body !== undefined && !READ_METHODS.has(body.method);
        dispatched = true;
        const res = await egressFor(core.env).fetch(
          url.href,
          { method: body.method, headers, ...(sendsBody ? { body: body.body } : {}) },
          { privateAllow, requireHttps: true, maxBytes: MAX_BYTES, timeoutMs: TIMEOUT_MS },
        );
        const contentType = res.headers.get("content-type");
        const textual = contentType === null || TEXTUAL.test(contentType);
        let text = "";
        let truncated = false;
        if (body.method !== "HEAD" && textual) {
          ({ text, truncated } = await readCapped(res, MAX_BYTES));
        } else {
          await res.body?.cancel().catch(() => {});
        }
        bytes = Buffer.byteLength(text, "utf8");
        const capped = capUtf8(redact(text, injection.secretParts), MAX_BYTES);
        const shownType =
          contentType === null
            ? null
            : textual
              ? contentType
              : `${contentType.split(";")[0]?.trim() ?? "binary"} (not text: body not returned)`;
        answer = {
          status: res.status,
          contentType:
            shownType === null ? null : capUtf8(redact(shownType, injection.secretParts), 200).text,
          body: capped.text,
          truncated: truncated || capped.cut,
          redirectHost:
            res.status >= 300 && res.status < 400 ? redirectHostOf(res.headers.get("location"), url) : null,
        };
      } catch (err) {
        // Codes only: the error (which may name the request) is never logged or returned.
        failure = failureOf(err);
      }
      const durationMs = Date.now() - started;

      const uncertain =
        item.scope === "personal" &&
        dispatched &&
        failure?.outcome === "error" &&
        !READ_METHODS.has(body.method);
      // 4. The outcome, audited without the value, the path, the query or a body.
      const current = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: humanUserId },
        async (tx) => {
          const active = !turn.privateKind || !!(await core.guardPrivateTurn?.(tx, turn, TOOL));
          const status = answer?.status ?? null;
          await finishToolCall(tx, core, {
            cell,
            callId,
            status: !active ? "blocked" : failure ? failure.outcome : "ok",
            durationMs,
            metadata: {
              target,
              method: body.method,
              httpStatus: status,
              bytes,
              reason: failure?.code ?? null,
            },
          });
          if (item.scope === "personal")
            await finishKeyUse(tx, core, callId, uncertain ? "unknown" : failure ? "failed" : "consumed");
          await proxyActivity(tx, core, turn, {
            toolCallId: body.toolCallId,
            tool: "ocw_http_request",
            target,
            durationMs,
            outcome:
              failure?.outcome === "blocked"
                ? "refused"
                : failure || (status && status >= 400)
                  ? "failed"
                  : "ok",
          });
          await recordSecretUsed(core, tx, {
            item,
            agentId: turn.agentId,
            userId: turn.userId,
            eventId: turn.eventId,
            host: target,
            method: body.method,
            status,
            bytes,
            durationMs,
            result: failure ? (failure.outcome === "blocked" ? "denied" : "error") : "success",
          });
          return active;
        },
      );
      if (!current) throw noTrigger();
      if (uncertain) throw new HttpError(409, "key_use_unknown", MESSAGES.key_use_unknown);
      if (failure || !answer) {
        const code = failure?.code ?? "upstream_error";
        throw new HttpError(502, code, MESSAGES[code]);
      }
      return answer;
    },
  );
}
