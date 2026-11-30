import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AccountPoolKeepAliveEvent,
  AgentChannelEventTypes,
  AgentChannelPoolHealthReport,
  AgentChannelRuntimeHealReport,
  CellAuthProfileReport,
  CellOAuthHealth,
  CellOAuthRefreshCode,
  poolProfileId,
} from "./agent-channel-protocol.js";

/**
 * 07.13.1.1.1 (D-03, D-05, D-06): the keep-alive command, the ChatGPT pool health and the runtime heal report read the
 * same in this plugin's mirror as in `packages/contracts/src/agent-channel.ts`, and an older peer's payloads still parse
 * on both sides. A file of its own so this plan never edits `plugin-contract.test.ts`.
 */

type Schema = { safeParse: (v: unknown) => { success: boolean; data?: unknown } };
const contracts = (file: string) => new URL(`../../../packages/contracts/src/${file}`, import.meta.url).href;
const loadContract = async () =>
  (await import(contracts("agent-channel.ts"))) as Record<string, Schema> & {
    AgentChannelEventTypes: Record<string, string>;
    CellOAuthRefreshCode: { options: string[] };
  };

const ORG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a90";
const CELL = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a91";
const REQUEST = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a92";
const ACCOUNT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a93";
const AGENT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a94";

const keepAlive = {
  type: "account_pool.keepalive.v1",
  organizationId: ORG,
  cellId: CELL,
  seq: 4,
  requestId: REQUEST,
  startBefore: "2026-11-30T12:00:00.000Z",
  profileIds: [poolProfileId(ACCOUNT)],
};
const needsSignIn = {
  profileId: poolProfileId(ACCOUNT),
  state: "needs_sign_in",
  expiresAt: null,
  code: "refresh_token_reused",
};
const ok = {
  profileId: poolProfileId(ACCOUNT),
  state: "ok",
  expiresAt: "2026-12-10T08:00:00.000Z",
  code: null,
};
const transient = { profileId: poolProfileId(ACCOUNT), state: "transient", expiresAt: null, code: "network" };

/** Parses with both schemas: same verdict, and what the contract accepts reads the same in the mirror. */
function expectParity(contract: Schema, mirror: Schema, payload: unknown) {
  const a = contract.safeParse(payload);
  const b = mirror.safeParse(payload);
  expect(b.success).toBe(a.success);
  if (a.success) expect(b.data).toEqual(a.data);
}

describe("pool keep-alive mirror parity (07.13.1.1.1: plugin ↔ packages/contracts agent-channel.ts)", () => {
  it("the keep-alive event type and the refresh codes are the contract's", async () => {
    const c = await loadContract();
    expect(AgentChannelEventTypes.accountPoolKeepAlive).toBe("account_pool.keepalive.v1");
    expect(AgentChannelEventTypes.accountPoolKeepAlive).toBe(c.AgentChannelEventTypes.accountPoolKeepAlive);
    expect([...CellOAuthRefreshCode.options]).toEqual([...c.CellOAuthRefreshCode.options]);
  });

  it("the keep-alive command reads the same on both sides, and both refuse the same bad ones", async () => {
    const c = await loadContract();
    const schema = c.AccountPoolKeepAliveEvent as Schema;
    expect(schema.safeParse(keepAlive).success).toBe(true);
    expect(AccountPoolKeepAliveEvent.parse(keepAlive)).toEqual(keepAlive);
    for (const payload of [
      keepAlive,
      { ...keepAlive, profileIds: [] },
      { ...keepAlive, profileIds: ["x".repeat(121)] },
      { ...keepAlive, profileIds: Array.from({ length: 21 }, () => poolProfileId(ACCOUNT)) },
      { ...keepAlive, type: "provider.auth.start" },
      { ...keepAlive, seq: 0 },
    ])
      expectParity(schema, AccountPoolKeepAliveEvent, payload);
  });

  it("the pool health report: an older cell's Claude list and the new ChatGPT health read the same", async () => {
    const c = await loadContract();
    const schema = c.AgentChannelPoolHealthReport as Schema;
    for (const payload of [
      { claude: [{ profileId: `anthropic:pool-${ACCOUNT}`, usable: false }] },
      { claude: [], chatgpt: [needsSignIn] },
      { claude: [], chatgpt: [ok, transient] },
      { claude: [], chatgpt: [{ ...needsSignIn, state: "expired" }] },
      { claude: [], chatgpt: [{ ...needsSignIn, code: "Token was reused" }] },
      { chatgpt: [ok] },
    ]) {
      expectParity(schema, AgentChannelPoolHealthReport, payload);
      expectParity(c.CellOAuthHealth as Schema, CellOAuthHealth, (payload.chatgpt ?? [ok])[0]);
    }
    expect(schema.safeParse({ claude: [], chatgpt: [needsSignIn] }).success).toBe(true);
  });

  it("a profile report with its stored expiry, and an older one without it, read the same", async () => {
    const c = await loadContract();
    const profile = { profileId: poolProfileId(ACCOUNT), email: null, planType: "plus", usable: true };
    for (const payload of [
      profile,
      { ...profile, expiresAt: "2026-12-10T08:00:00.000Z" },
      { ...profile, expiresAt: null },
    ])
      expectParity(c.CellAuthProfileReport as Schema, CellAuthProfileReport, payload);
    expect(CellAuthProfileReport.parse(profile).expiresAt).toBeUndefined();
  });

  it("the runtime heal report reads the same on both sides and nothing else is accepted", async () => {
    const c = await loadContract();
    const schema = c.AgentChannelRuntimeHealReport as Schema;
    for (const payload of [
      { reason: "agent_db_identity", agentId: AGENT, restarting: true },
      { reason: "agent_db_identity", agentId: null, restarting: false },
      { reason: "crash", agentId: null, restarting: true },
      { reason: "agent_db_identity", agentId: AGENT, restarting: true, detail: "free text" },
    ])
      expectParity(schema, AgentChannelRuntimeHealReport, payload);
    expect(schema.safeParse({ reason: "agent_db_identity", agentId: AGENT, restarting: true }).success).toBe(
      true,
    );
  });
});

describe("an older API reads a newer cell's /pool-health body (07.13.1.1.1 D-06: never a 400)", () => {
  /** The 0.5.3 API's schema, copied as it shipped: a non-strict object with only the Claude list. */
  const AgentChannelPoolHealthReport053 = z.object({
    claude: z.array(z.object({ profileId: z.string().min(1).max(120), usable: z.boolean() })).max(20),
  });

  it("accepts the new body and drops the ChatGPT list it does not know", () => {
    const body = { claude: [], chatgpt: [needsSignIn, ok] };
    const parsed = AgentChannelPoolHealthReport053.safeParse(body);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ claude: [] });
  });

  it("the new contract stays non-strict, so a later key is dropped the same way", async () => {
    const c = await loadContract();
    const later = { claude: [], chatgpt: [ok], gemini: [{ profileId: "google:pool-1", usable: true }] };
    const parsed = (c.AgentChannelPoolHealthReport as Schema).safeParse(later);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ claude: [], chatgpt: [ok] });
    expect(AgentChannelPoolHealthReport.parse(later)).toEqual({ claude: [], chatgpt: [ok] });
  });
});
