import {
  ADVANCED_CALL_REFUSALS,
  CONNECTOR_TOOL_LIMITS,
  type ConnectorAccountAudienceKind,
  type ConnectorAccountCustody,
  type ConnectorAuthMode,
  connectorLabelKey,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { describe, expect, it } from "vitest";
import type { Core } from "../../core";
import type { AccountCandidate } from "./account-choice";
import {
  type BotTurnPrincipal,
  type CallToken,
  type ConnectorCallDeps,
  createConnectorCallService,
  custodiesOf,
  surfaceOf,
  type WorkPromptPrincipal,
} from "./call-service";
import { type AccessToken, type AccountKey, ConnectorTokenUnavailableError } from "./credentials";
import { McpUpstreamError, shapeToolResult } from "./mcp-client";
import { ConnectionProviderError } from "./providers/types";

/**
 * 07.42-01 (D-03, CC-22): the outcomes of the one connector call core, pinned with injected fakes before the code left
 * the bot proxy. The codes and sentences are the ones `/connectors/call` already answered with.
 */

const ORG = "00000000-0000-4000-8000-0000000000aa";
const ANA = "00000000-0000-4000-8000-0000000000a1";
const BO = "00000000-0000-4000-8000-0000000000b0";
const BOT = "00000000-0000-4000-8000-0000000000c0";
const SERVER = "00000000-0000-4000-8000-0000000000d0";
const CATALOG = "https://mcp.example.test/mcp";
const HOSTED = "https://hosted.example.test/session/mcp";

const core = { env: { composioBaseUrl: CATALOG } } as unknown as Core;
const tx = {} as Tx;

const bot: BotTurnPrincipal = {
  kind: "bot_turn",
  organizationId: ORG,
  humanUserId: ANA,
  agentId: BOT,
  eventId: "evt-1",
  facts: { scopeKind: "dm", aiChatShared: null, judged: { id: "conv-1", kind: "dm" } },
  audience: null,
};
const work: WorkPromptPrincipal = {
  kind: "work_prompt",
  organizationId: ORG,
  authorUserId: ANA,
  requesterUserId: BO,
  sponsorAgentId: BOT,
  workSessionId: "session-1",
  promptId: "prompt-1",
  deviceId: "device-1",
  generation: "00000000-0000-4000-8000-0000000000e0",
  tainted: false,
  permissionMode: "default",
};

type Ok = Extract<CallToken, { ok: true }>;
const token = (over: Partial<Ok> = {}): Ok => ({
  ok: true,
  headerName: "Authorization",
  headerValue: "Bearer first",
  secretParts: ["first"],
  url: CATALOG,
  ...over,
});
const fresh = (over: Partial<Ok> = {}) =>
  token({ headerValue: "Bearer second", secretParts: ["second"], ...over });

const keyFor = (custody: ConnectorAccountCustody): AccountKey => ({
  principal: "account",
  accountId: "acc-1",
  custody,
  organizationId: ORG,
  serverId: SERVER,
  actingUserId: ANA,
});

const ANSWER = { content: "done", truncated: false, isError: false };
const unauthorized = () => new McpUpstreamError("unauthorized");

type Step = Awaited<ReturnType<ConnectorCallDeps["callTool"]>> | Error;

/** Runs `execute` against scripted upstream answers, recording every request, refresh and mark. */
async function run(
  p: {
    tokens?: { first?: CallToken | Error; refreshed?: CallToken | Error };
    steps?: Step[];
    marked?: Awaited<ReturnType<ConnectorCallDeps["markNeedsReconnect"]>>;
    custody?: ConnectorAccountCustody;
    fixed?: { setBy: string | null } | null;
    transport?: "streamable-http" | "sse";
    signal?: AbortSignal;
  } = {},
) {
  const calls: Parameters<ConnectorCallDeps["callTool"]>[] = [];
  const marks: Parameters<ConnectorCallDeps["markNeedsReconnect"]>[1][] = [];
  let failures = 0;
  let refreshes = 0;
  const steps = [...(p.steps ?? [ANSWER])];
  const answerOf = async (t: CallToken | Error): Promise<AccessToken> => {
    if (t instanceof Error) throw t;
    return t;
  };
  const service = createConnectorCallService(core, {
    markNeedsKey: async () => {
      failures++;
    },
    accessTokenFor: () => answerOf(p.tokens?.first ?? token()),
    forceRefresh: () => {
      refreshes += 1;
      return answerOf(p.tokens?.refreshed ?? fresh());
    },
    markNeedsReconnect: async (_core, key) => {
      marks.push(key);
      return p.marked ?? "needs_reconnect";
    },
    callTool: async (...args) => {
      calls.push(args);
      const step = steps.shift();
      if (!step) throw new Error("one request too many");
      if (step instanceof Error) throw step;
      return step;
    },
  });
  const outcome = await service.execute({
    key: keyFor(p.custody ?? "member"),
    server: { url: CATALOG, transport: p.transport ?? "streamable-http" },
    tool: "whoami",
    arguments: { q: 1 },
    fixed: p.fixed ?? null,
    ...(p.signal ? { signal: p.signal } : {}),
  });
  return { outcome, calls, marks, failures, refreshes, urls: calls.map((c) => c[1].url) };
}

describe("execute: the request", () => {
  it("sends one request with the token, the 30 s bound and every credential string to redact", async () => {
    const signal = new AbortController().signal;
    const { outcome, calls, refreshes } = await run({ signal });
    expect(outcome).toMatchObject({ kind: "answer", answer: ANSWER, sent: true, scopeRefused: false });
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
    expect(refreshes).toBe(0);
    expect(calls).toHaveLength(1);
    const [egress, target, auth, call, opts] = calls[0] ?? [];
    expect(egress).toHaveProperty("bound");
    expect(target).toEqual({ url: CATALOG, transport: "streamable-http" });
    expect(auth).toEqual({ headerName: "Authorization", headerValue: "Bearer first" });
    expect(call).toEqual({ name: "whoami", arguments: { q: 1 } });
    expect(opts).toEqual({ timeoutMs: 30_000, redact: ["first"], signal });
  });

  it("redacts the refreshed token's strings on the retry", async () => {
    const { calls } = await run({ steps: [unauthorized(), ANSWER] });
    expect(calls[1]?.[2]).toEqual({ headerName: "Authorization", headerValue: "Bearer second" });
    expect(calls[1]?.[4].redact).toEqual(["second"]);
  });

  it("returns the upstream's own error flag and the cut content as they are", async () => {
    const long = "é".repeat(CONNECTOR_TOOL_LIMITS.contentBytes);
    const upstream = shapeToolResult({ content: [{ type: "text", text: long }], isError: true }, []);
    const { outcome } = await run({ steps: [upstream] });
    if (outcome.kind !== "answer") throw new Error("expected an answer");
    expect(outcome.answer.truncated).toBe(true);
    expect(outcome.answer.isError).toBe(true);
    expect(Buffer.byteLength(outcome.answer.content)).toBe(CONNECTOR_TOOL_LIMITS.contentBytes);
  });

  it("an answer too large to read says so, and that the call may have been done (ADR-0183)", async () => {
    const { outcome } = await run({ steps: [new McpUpstreamError("upstream_error", undefined, true)] });
    if (outcome.kind !== "answer") throw new Error("expected an answer");
    expect(outcome.answer).toMatchObject({ isError: true, truncated: false });
    expect(outcome.answer.content).toContain("4 MB");
    expect(outcome.answer.content).toContain("may have been done");
  });
});

describe("execute: a refused token", () => {
  it.each(["not_connected", "needs_reconnect"] as const)("%s sends nothing", async (reason) => {
    const { outcome, calls } = await run({ tokens: { first: { ok: false, reason } } });
    expect(outcome).toMatchObject({ kind: "refused", reason, sent: false });
    expect(calls).toHaveLength(0);
  });

  it("an authorization server out of reach is the server's error and sends nothing", async () => {
    const { outcome, calls } = await run({
      tokens: { first: new ConnectorTokenUnavailableError("unreachable") },
    });
    expect(outcome).toMatchObject({
      kind: "failed",
      code: "upstream_error",
      outcome: "error",
      sent: false,
    });
    expect(calls).toHaveLength(0);
  });
});

describe("execute: an upstream 401", () => {
  it("forces exactly one refresh and one retry", async () => {
    const { outcome, calls, refreshes, marks } = await run({ steps: [unauthorized(), ANSWER] });
    expect(outcome).toMatchObject({ kind: "answer", answer: ANSWER, sent: true });
    expect([calls.length, refreshes, marks.length]).toEqual([2, 1, 0]);
  });

  it("a refresh the provider refuses asks to reconnect", async () => {
    const { outcome, calls, marks } = await run({
      steps: [unauthorized()],
      tokens: { refreshed: { ok: false, reason: "not_connected" } },
    });
    expect(outcome).toMatchObject({ kind: "refused", reason: "needs_reconnect", sent: true });
    expect([calls.length, marks.length]).toEqual([1, 0]);
  });

  it.each(["needs_reconnect", "none"] as const)(
    "a second one marks the account (%s) and asks to reconnect, without a third request",
    async (marked) => {
      const { outcome, calls, refreshes, marks } = await run({
        steps: [unauthorized(), unauthorized(), ANSWER],
        marked,
      });
      expect(outcome).toMatchObject({ kind: "refused", reason: "needs_reconnect", sent: true });
      expect([calls.length, refreshes]).toEqual([2, 1]);
      expect(marks).toEqual([{ ...keyFor("member"), code: "upstream_unauthorized" }]);
    },
  );

  it("a second one that only dropped a client-credentials token is the server's error", async () => {
    const { outcome } = await run({
      steps: [unauthorized(), unauthorized()],
      marked: "token_dropped",
      custody: "org",
    });
    expect(outcome).toMatchObject({ kind: "failed", code: "upstream_error", outcome: "error", sent: true });
  });
});

describe("execute: upstream errors", () => {
  it.each([
    ["egress_refused", "egress_refused", "blocked"],
    ["timeout", "timeout", "error"],
    ["upstream_error", "upstream_error", "error"],
  ] as const)("%s", async (upstream, code, outcome) => {
    const res = await run({ steps: [new McpUpstreamError(upstream)] });
    expect(res.outcome).toMatchObject({ kind: "failed", code, outcome, sent: true });
    const retried = await run({ steps: [unauthorized(), new McpUpstreamError(upstream)] });
    expect(retried.outcome).toMatchObject({ kind: "failed", code, outcome, sent: true });
    expect(retried.marks).toHaveLength(0);
  });

  it("an unknown error never carries its text", async () => {
    const { outcome } = await run({ steps: [new Error("Bearer first")] });
    expect(outcome).toMatchObject({ kind: "failed", code: "upstream_error", outcome: "error" });
    expect(JSON.stringify(outcome)).not.toContain("Bearer");
  });
});

describe("execute: a missing permission", () => {
  const challenge = 'Bearer error="insufficient_scope", scope="read:issues bad<scope> write:issues"';
  const own =
    "The service refused this: the account of the person who asked is missing a permission it needs (it asks for: read:issues, write:issues). They can reconnect in Settings › Connections and allow it, or ask an admin.";
  const org =
    "The service refused this: the organization's account is missing a permission it needs (it asks for: read:issues, write:issues). An admin can reconnect it in Settings › MCP servers.";
  const named =
    "The service refused this: the fixed account this bot uses is missing a permission it needs (it asks for: read:issues, write:issues). Ask Ana, who set it up, to reconnect it and allow it.";
  const unnamed =
    "The service refused this: the fixed account this bot uses is missing a permission it needs (it asks for: read:issues, write:issues). Ask the person who set it up to reconnect it and allow it.";
  it.each([
    ["the person's own account", "member", null, own],
    ["an organization account", "org", null, org],
    ["a bot's fixed account", "bot", { setBy: "Ana" }, named],
    ["a bot's fixed account without a name", "bot", { setBy: null }, unnamed],
  ] as const)("%s", async (_name, custody, fixed, content) => {
    const { outcome, refreshes } = await run({
      steps: [new McpUpstreamError("insufficient_scope", challenge)],
      custody,
      fixed,
    });
    expect(outcome).toMatchObject({
      kind: "answer",
      answer: { content, truncated: false, isError: true },
      scopeRefused: true,
      sent: true,
    });
    expect(refreshes).toBe(0);
  });

  it("names no scope when the challenge has none", async () => {
    const { outcome } = await run({ steps: [new McpUpstreamError("insufficient_scope")] });
    expect(outcome).toMatchObject({
      answer: {
        content:
          "The service refused this: the account of the person who asked is missing a permission it needs. They can reconnect in Settings › Connections and allow it, or ask an admin.",
      },
    });
  });
});

describe("execute: where the credential goes", () => {
  const target = { url: HOSTED, transport: "streamable-http" as const };

  it("keeps the catalog's transport", async () => {
    const { calls } = await run({ transport: "sse" });
    expect(calls[0]?.[1]).toEqual({ url: CATALOG, transport: "sse" });
  });

  it("a token checked for another URL is refused before any request", async () => {
    const { outcome, urls, refreshes } = await run({ tokens: { first: token({ url: HOSTED }) } });
    expect(outcome).toMatchObject({ kind: "refused", reason: "needs_reconnect", sent: false });
    expect([urls, refreshes]).toEqual([[], 0]);
  });

  it("a refreshed token checked for another URL is not sent", async () => {
    const { outcome, urls } = await run({
      steps: [unauthorized(), ANSWER],
      tokens: { refreshed: fresh({ url: HOSTED }) },
    });
    expect(outcome).toMatchObject({ kind: "refused", reason: "needs_reconnect", sent: true });
    expect(urls).toEqual([CATALOG]);
  });

  it("a token with its own target goes there only, also after the refresh", async () => {
    const { outcome, calls, urls } = await run({
      transport: "sse",
      steps: [unauthorized(), ANSWER],
      tokens: { first: token({ url: HOSTED, target }), refreshed: fresh({ url: HOSTED, target }) },
    });
    expect(outcome).toMatchObject({ kind: "answer", answer: ANSWER });
    expect(calls[0]?.[1]).toEqual(target);
    expect(urls).toEqual([HOSTED, HOSTED]);
  });

  it("a token with its own target is compared with that target, not with the catalog", async () => {
    const { outcome, urls } = await run({ tokens: { first: token({ url: CATALOG, target }) } });
    expect(outcome).toMatchObject({ kind: "refused", reason: "needs_reconnect", sent: false });
    expect(urls).toEqual([]);
  });

  it("a refresh that lost the target never falls back to the catalog", async () => {
    const { outcome, urls } = await run({
      steps: [unauthorized(), ANSWER],
      tokens: { first: token({ url: HOSTED, target }), refreshed: fresh({ url: CATALOG }) },
    });
    expect(outcome).toMatchObject({ kind: "refused", reason: "needs_reconnect" });
    expect(urls).toEqual([HOSTED]);
  });
});

describe("execute: a provider session", () => {
  const firstUrl = `${CATALOG}/session`;
  const session = (url = firstUrl) =>
    token({
      headerName: "x-api-key",
      url,
      target: { url, provider: "composio", transport: "streamable-http" },
    });
  it.each([CATALOG, HOSTED, "http://mcp.example.test/session"])("never sends the key to %s", async (url) => {
    const result = await run({ tokens: { first: session(url) } });
    expect(result.urls).toEqual([]);
  });
  it("recreates a missing session once and never falls back", async () => {
    const next = `${firstUrl}2`;
    const missing = new ConnectionProviderError("not_found");
    const result = await run({
      tokens: { first: session(), refreshed: session(next) },
      steps: [missing, missing],
    });
    expect(result.urls).toEqual([firstUrl, next]);
    expect(result.refreshes).toBe(1);
    expect(result.marks).toEqual([]);
    const lost = await run({ tokens: { first: session(), refreshed: fresh() }, steps: [missing] });
    expect(lost.urls).toEqual([firstUrl]);
  });
  it.each([
    ["invalid_key", "advanced_needs_key"],
    ["plan_limit", "advanced_plan_limit"],
    ["unreachable", "advanced_unreachable"],
    ["rate_limited", "advanced_busy"],
  ] as const)("maps %s and never marks a member account", async (code, reason) => {
    const error = new ConnectionProviderError(code, undefined, 0);
    const result = await run({ tokens: { first: session() }, steps: [error, error] });
    expect(result.outcome).toMatchObject({
      kind: "answer",
      answer: { isError: true, content: ADVANCED_CALL_REFUSALS[reason] },
    });
    expect(result.calls.length).toBe(code === "rate_limited" ? 2 : 1);
    expect(result.refreshes).toBe(0);
    expect(result.failures).toBe(code === "invalid_key" ? 1 : 0);
    expect(result.marks).toEqual([]);
  });
});

// ---------------------------------------------------------------- accounts

let seq = 0;
function account(
  label: string,
  audienceKind: ConnectorAccountAudienceKind,
  over: Partial<AccountCandidate> = {},
): AccountCandidate {
  seq += 1;
  return {
    accountId: `acc-${label}-${seq}`,
    label,
    labelKey: connectorLabelKey(label),
    custody: audienceKind === "owner" ? "member" : audienceKind === "bot" ? "bot" : "org",
    audienceKind,
    rank: audienceKind === "owner" ? 2000 : audienceKind === "company" ? 0 : 1000,
    isDefault: false,
    status: "connected",
    legacyOrg: false,
    ...over,
  };
}

const serverOf = (authMode: ConnectorAuthMode, accountChoice: "default" | "ask" = "default") => ({
  id: SERVER,
  authMode,
  accountChoice,
});
const keepAll = async (_tx: Tx, all: AccountCandidate[]) => all;
const keepNone = async () => [];

function resolver(all: AccountCandidate[], status: string | null = "connected") {
  const asked: { serverId: string; userId: string; agentId: string | null }[] = [];
  const service = createConnectorCallService(core, {
    accountCandidates: async (_tx, p) => {
      asked.push(p);
      return all;
    },
    credentialReference: (async (_tx: Tx, key: AccountKey) =>
      status === null
        ? null
        : { id: key.accountId, serverId: key.serverId, status, kind: "member" }) as never,
  });
  return { service, asked };
}

describe("custodiesOf", () => {
  it.each([
    ["org_oauth", ["org"]],
    ["org_client_credentials", ["org"]],
    ["per_member_oauth", ["member", "bot", "org"]],
    ["per_member_secret", ["member", "bot", "org"]],
  ] as const)("%s", (authMode, custodies) => {
    expect([...custodiesOf(serverOf(authMode))].sort()).toEqual([...custodies].sort());
  });
});

describe("candidatesFor", () => {
  it("asks for the turn's human and bot, and for a prompt's author without any bot", async () => {
    const { service, asked } = resolver([]);
    const server = serverOf("per_member_oauth");
    await service.candidatesFor(tx, { principal: bot, server, filter: keepAll });
    await service.candidatesFor(tx, { principal: work, server, filter: keepAll });
    expect(asked).toEqual([
      { serverId: SERVER, userId: ANA, agentId: BOT },
      { serverId: SERVER, userId: ANA, agentId: null },
    ]);
  });

  it("drops a personal account on an organization-credential server before the filter sees it", async () => {
    const own = account("Mine", "owner", { isDefault: true });
    const company = account("Company", "company");
    const seen: AccountCandidate[][] = [];
    const { service } = resolver([own, company]);
    const got = await service.candidatesFor(tx, {
      principal: bot,
      server: serverOf("org_oauth"),
      filter: async (_tx, all) => {
        seen.push(all);
        return all;
      },
    });
    expect(got).toEqual({ all: [company], kept: [company] });
    expect(seen).toEqual([[company]]);
  });
});

describe("resolveCallAccount", () => {
  const ask = (
    over: { requestedLabel?: string; chosenAccountId?: string | null; mustName?: boolean } = {},
  ) => ({
    principal: bot,
    server: serverOf("per_member_oauth", "ask"),
    chosenAccountId: null,
    mustName: false,
    filter: keepAll,
    ...over,
  });

  it("answers the account with its key, reference and status", async () => {
    const own = account("Mine", "owner", { isDefault: true });
    const { service } = resolver([own]);
    expect(await service.resolveCallAccount(tx, ask())).toEqual({
      account: own,
      key: { ...keyFor("member"), accountId: own.accountId },
      reference: { id: own.accountId, serverId: SERVER, status: "connected", kind: "member" },
      status: "connected",
      several: false,
      kept: [own],
    });
  });

  it("a change with several accounts and none named is refused for the caller to name one (ADR-0166)", async () => {
    const own = account("Mine", "owner", { isDefault: true });
    const work = account("Work", "owner");
    const { service } = resolver([own, work]);
    const server = serverOf("per_member_oauth", "default");
    expect(await service.resolveCallAccount(tx, { ...ask({ mustName: true }), server })).toEqual({
      refused: "account_choice_required",
      accounts: ["Mine", "Work"],
      nameIt: true,
      tie: [],
    });
    expect(
      await service.resolveCallAccount(tx, { ...ask({ mustName: true, requestedLabel: "work" }), server }),
    ).toMatchObject({ account: work, several: true });
  });

  it("acts as the prompt's author for a Work Zone prompt", async () => {
    const own = account("Mine", "owner", { isDefault: true });
    const { service } = resolver([own]);
    const got = await service.resolveCallAccount(tx, { ...ask(), principal: work });
    expect(got).toMatchObject({ key: { actingUserId: ANA, organizationId: ORG } });
  });

  it.each([
    ["needs_reconnect", "needs_reconnect"],
    ["pending", "not_connected"],
    [null, "not_connected"],
  ])("a picked account that is %s stays the answer (%s), never another one", async (stored, status) => {
    const own = account("Mine", "owner", { isDefault: true });
    const { service } = resolver([own, account("Company", "company")], stored);
    expect(await service.resolveCallAccount(tx, ask())).toMatchObject({ account: own, status });
  });

  it("a tie names every tied account and the same candidates", async () => {
    const own = ["F", "E", "D", "C", "B", "A"].map((l) => account(l, "owner"));
    const { service } = resolver(own);
    const got = await service.resolveCallAccount(tx, ask());
    if (!("refused" in got)) throw new Error("expected a refusal");
    expect(got.refused).toBe("account_choice_required");
    expect(got.accounts).toEqual(["A", "B", "C", "D", "E", "F"]);
    expect(got.tie.map((c) => c.label)).toEqual(got.accounts);
  });

  it("the person's stored choice settles that tie, and only for one of its accounts", async () => {
    const own = ["A", "B"].map((l) => account(l, "owner"));
    const { service } = resolver(own);
    const chosenAccountId = own[1]?.accountId ?? "";
    expect(await service.resolveCallAccount(tx, ask({ chosenAccountId }))).toMatchObject({ account: own[1] });
    expect(await service.resolveCallAccount(tx, ask({ chosenAccountId: "gone" }))).toMatchObject({
      refused: "account_choice_required",
    });
  });

  it("a name nobody has refuses without a tie", async () => {
    const { service } = resolver([account("Mine", "owner", { isDefault: true })]);
    expect(await service.resolveCallAccount(tx, ask({ requestedLabel: "Other" }))).toEqual({
      refused: "account_not_found",
      accounts: ["Mine"],
      tie: [],
    });
  });

  it("uses only the account an approval is bound to", async () => {
    const own = account("Mine", "owner", { isDefault: true });
    const shared = account("Company", "company");
    const { service } = resolver([own, shared]);
    const bound = (boundAccountId: string | null) =>
      service.resolveCallAccount(tx, { ...ask(), boundAccountId });
    expect(await bound(shared.accountId)).toMatchObject({ account: shared });
    expect(await bound("gone")).toMatchObject({ refused: "account_not_found", tie: [] });
    expect(await bound(null)).toMatchObject({ account: own });
  });

  it("tells accounts that may not answer here from no account at all", async () => {
    const some = resolver([account("Mine", "owner", { isDefault: true })]).service;
    expect(await some.resolveCallAccount(tx, { ...ask(), filter: keepNone })).toEqual({
      none: true,
      any: true,
    });
    const none = resolver([]).service;
    expect(await none.resolveCallAccount(tx, ask())).toEqual({ none: true, any: false });
  });
});

describe("the audit", () => {
  it("derives the surface from the principal", () => {
    expect(surfaceOf(bot)).toBe("bot_turn");
    expect(surfaceOf(work)).toBe("work_zone");
  });

  it.each([
    ["owner", "member", "member"],
    ["company", "org", "organization"],
    ["bot", "bot", "bot"],
  ] as const)("an account for %s", (audienceKind, custody, credential) => {
    const { service } = resolver([]);
    const used = account("Used", audienceKind, { custody });
    expect(service.auditFields(work, used)).toEqual({
      accountId: used.accountId,
      audience: audienceKind,
      surface: "work_zone",
      credential,
    });
    expect(service.auditFields(bot, used).surface).toBe("bot_turn");
  });
});
