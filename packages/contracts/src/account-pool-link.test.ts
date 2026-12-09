import { describe, expect, it } from "vitest";
import { AccountUsageSnapshot, ClaudeSetupToken, POOL_LIMITS, PoolLabel } from "./account-pool";
import {
  AccountLoginPayload,
  AccountLogoutPayload,
  AccountSourcesFrame,
  CommandKind,
  DEVICE_ACCOUNT_POOL_VERSION,
  DEVICE_MODEL_PROXY_VERSION,
  DeviceToServerFrame,
  HelloFrame,
  PromptPayload,
  ServerToDeviceFrame,
  SessionAccount,
  SessionStartPayload,
} from "./device-link";

// Token-shaped values are assembled at runtime so no credential-shaped literal sits whole in the repository.
const fake = (...parts: string[]) => parts.join("");
const URL_SAFE = "abcdefghijKLMNOPQRST0123456789_-uvwxyzAB";
const TOKEN = fake("sk-", "ant-", "oat01-", URL_SAFE);
const API_KEY = fake("sk-", "ant-", "api03-", URL_SAFE);
const PROXY_TOKEN = fake("eyJhbGciOiJFZERTQSJ9", ".", "eyJ0eXAiOiJtb2RlbF9wcm94eSJ9", ".", URL_SAFE);

const ACCOUNT_ID = "0199f0a0-0000-7000-8000-0000000000a1";
const SLOT_ID = "0199f0a0-0000-4000-8000-0000000000b2";
const SESSION_ID = "0199f0a0-0000-7000-8000-0000000000c3";
const COMMAND_ID = "0199f0a0-0000-7000-8000-0000000000d4";
const AT = "2026-11-24T10:00:00.000Z";
const RESETS = "2026-11-24T15:40:00.000Z";

const start0717 = { projectLocalId: "p1", runtime: "claude-code", permissionMode: "default" } as const;
const tokenAccount = { kind: "token", accountId: ACCOUNT_ID, label: "Ana's Max", oauthToken: TOKEN } as const;
const slotAccount = {
  kind: "device_slot",
  accountId: ACCOUNT_ID,
  label: "Ops Plus",
  slotId: SLOT_ID,
} as const;

const usage = {
  windows: [
    { kind: "five_hour", usedPercent: 42.5, resetsAt: RESETS },
    { kind: "seven_day", usedPercent: null, resetsAt: null },
  ],
  at: AT,
} as const;

const hello0717 = {
  type: "hello",
  protocolVersion: 1,
  device: { name: "Mac", platform: "darwin" },
  runtimes: [{ id: "claude-code", installed: true, version: "2.1.290", loggedIn: true }],
} as const;

const slotReport = (i: number) => ({
  slotId: `0199f0a0-0000-4000-8000-${String(i).padStart(12, "0")}`,
  label: `Slot ${i}`,
  origin: "server" as const,
  signedIn: true,
  planType: "plus",
  usage: null,
});

describe("account-pool primitives for the Device Link", () => {
  it("bounds labels and tokens as the hub names them", () => {
    expect(PoolLabel.parse("  Ana  ")).toBe("Ana");
    expect(PoolLabel.safeParse("   ").success).toBe(false);
    expect(PoolLabel.safeParse("x".repeat(121)).success).toBe(false);
    expect(ClaudeSetupToken.parse(TOKEN)).toBe(TOKEN);
    expect(POOL_LIMITS.switchesPerTurn).toBe(3);
    expect(AccountUsageSnapshot.safeParse(usage).success).toBe(true);
  });

  it("refuses an API key with the Settings › Models sentence", () => {
    const r = ClaudeSetupToken.safeParse(API_KEY);
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message)).toContain(
      "This is an API key. Add it in Settings › Models.",
    );
  });
});

describe("SessionStartPayload.account", () => {
  it("parses a 07.17 start unchanged", () => {
    const parsed = SessionStartPayload.parse(start0717);
    expect(parsed.account).toBeUndefined();
  });

  it("parses a token account and a device slot account", () => {
    expect(SessionStartPayload.parse({ ...start0717, account: tokenAccount }).account).toEqual(tokenAccount);
    expect(SessionStartPayload.parse({ ...start0717, account: slotAccount }).account).toEqual(slotAccount);
    expect(SessionStartPayload.parse({ ...start0717, account: null }).account).toBeNull();
  });

  it("refuses an API key, whitespace, a short token and a slot without slotId", () => {
    const bad = [
      { ...tokenAccount, oauthToken: API_KEY },
      { ...tokenAccount, oauthToken: fake("sk-", "ant-", "oat01-", "abc def", URL_SAFE) },
      { ...tokenAccount, oauthToken: TOKEN.slice(0, 19) },
      { kind: "device_slot", accountId: ACCOUNT_ID, label: "Ops" },
    ];
    for (const account of bad) {
      expect(SessionStartPayload.safeParse({ ...start0717, account }).success, JSON.stringify(account)).toBe(
        false,
      );
    }
    expect(TOKEN.slice(0, 19)).toHaveLength(19);
  });

  it("is a closed set of kinds", () => {
    expect(SessionAccount.safeParse({ ...tokenAccount, kind: "cell_profile" }).success).toBe(false);
  });
});

describe("PromptPayload.account", () => {
  const prompt = { promptId: "p-1", text: "hi" };
  it("parses absent, null and a token account", () => {
    expect(PromptPayload.parse(prompt).account).toBeUndefined();
    expect(PromptPayload.parse({ ...prompt, account: null }).account).toBeNull();
    expect(PromptPayload.parse({ ...prompt, account: tokenAccount }).account).toEqual(tokenAccount);
  });
});

describe("HelloFrame.accountPool", () => {
  it("parses a 07.17 hello and one with accountPool 1; refuses 2", () => {
    expect(HelloFrame.parse(hello0717).accountPool).toBeUndefined();
    expect(HelloFrame.parse({ ...hello0717, accountPool: DEVICE_ACCOUNT_POOL_VERSION }).accountPool).toBe(1);
    expect(HelloFrame.safeParse({ ...hello0717, accountPool: 2 }).success).toBe(false);
    expect(DeviceToServerFrame.safeParse({ ...hello0717, accountPool: 1 }).success).toBe(true);
  });
});

describe("HelloFrame.modelProxy", () => {
  it("parses a 07.18 hello and one with modelProxy 1; refuses 2", () => {
    const hello0718 = { ...hello0717, accountPool: DEVICE_ACCOUNT_POOL_VERSION };
    expect(HelloFrame.parse(hello0717).modelProxy).toBeUndefined();
    expect(HelloFrame.parse(hello0718).modelProxy).toBeUndefined();
    expect(HelloFrame.parse({ ...hello0718, modelProxy: DEVICE_MODEL_PROXY_VERSION }).modelProxy).toBe(1);
    expect(HelloFrame.safeParse({ ...hello0718, modelProxy: 2 }).success).toBe(false);
    expect(DeviceToServerFrame.safeParse({ ...hello0718, modelProxy: 1 }).success).toBe(true);
  });
});

describe("SessionAccount proxy", () => {
  const proxyAccount = {
    kind: "proxy",
    accountId: ACCOUNT_ID,
    label: "A",
    provider: "claude",
    token: PROXY_TOKEN,
    expiresAt: AT,
  } as const;

  it("parses a proxy account next to the unchanged 07.18 kinds", () => {
    expect(SessionAccount.parse(proxyAccount)).toEqual(proxyAccount);
    expect(SessionAccount.parse({ ...proxyAccount, provider: "chatgpt" }).kind).toBe("proxy");
    expect(SessionAccount.parse(tokenAccount)).toEqual(tokenAccount);
    expect(SessionAccount.parse(slotAccount)).toEqual(slotAccount);
    expect(SessionStartPayload.parse({ ...start0717, account: proxyAccount }).account).toEqual(proxyAccount);
    expect(PromptPayload.parse({ promptId: "p-1", text: "hi", account: proxyAccount }).account).toEqual(
      proxyAccount,
    );
  });

  it("refuses a proxy account without its token or expiry, or with an unknown provider", () => {
    const { token: _token, ...noToken } = proxyAccount;
    const { expiresAt: _exp, ...noExpiry } = proxyAccount;
    expect(SessionAccount.safeParse(noToken).success).toBe(false);
    expect(SessionAccount.safeParse(noExpiry).success).toBe(false);
    expect(SessionAccount.safeParse({ ...proxyAccount, token: "short" }).success).toBe(false);
    expect(SessionAccount.safeParse({ ...proxyAccount, provider: "openai" }).success).toBe(false);
  });
});

describe("account.sources frame", () => {
  const runtimes = {
    "claude-code": { source: "pool", strategy: "failover", ready: 1 },
    codex: { source: "device_login" },
  } as const;

  it("parses with and without a catalog credential", () => {
    const bare = { type: "account.sources", runtimes, catalog: null };
    expect(ServerToDeviceFrame.parse(bare)).toEqual(bare);
    expect(AccountSourcesFrame.parse(bare).catalog).toBeNull();
    const withCatalog = { ...bare, catalog: { token: PROXY_TOKEN, expiresAt: AT } };
    expect(ServerToDeviceFrame.safeParse(withCatalog).success).toBe(true);
  });

  it("carries the update_needed preview (D-13)", () => {
    const frame = {
      type: "account.sources",
      runtimes: { ...runtimes, codex: { source: "update_needed" } },
      catalog: null,
    };
    expect(ServerToDeviceFrame.parse(frame)).toEqual(frame);
  });

  it("is strict: an extra key, a missing catalog or a missing runtime fails", () => {
    expect(
      ServerToDeviceFrame.safeParse({ type: "account.sources", runtimes, catalog: null, labels: ["A"] })
        .success,
    ).toBe(false);
    expect(ServerToDeviceFrame.safeParse({ type: "account.sources", runtimes }).success).toBe(false);
    expect(
      ServerToDeviceFrame.safeParse({
        type: "account.sources",
        runtimes: { "claude-code": runtimes["claude-code"] },
        catalog: null,
      }).success,
    ).toBe(false);
  });
});

describe("device → server account frames", () => {
  it("parses session.account_limited with nulls and with every field set", () => {
    const base = { type: "session.account_limited", sessionId: SESSION_ID, reason: "five_hour", at: AT };
    expect(
      DeviceToServerFrame.safeParse({ ...base, promptId: null, accountId: null, resetsAt: null }).success,
    ).toBe(true);
    expect(
      DeviceToServerFrame.safeParse({ ...base, promptId: "p-1", accountId: ACCOUNT_ID, resetsAt: RESETS })
        .success,
    ).toBe(true);
    expect(
      DeviceToServerFrame.safeParse({ ...base, promptId: null, accountId: null, resetsAt: null, reason: "x" })
        .success,
    ).toBe(false);
  });

  it("parses account.usage naming exactly one of accountId and slotId", () => {
    const base = { type: "account.usage", usage };
    expect(DeviceToServerFrame.safeParse({ ...base, accountId: ACCOUNT_ID }).success).toBe(true);
    expect(DeviceToServerFrame.safeParse({ ...base, slotId: SLOT_ID }).success).toBe(true);
    expect(DeviceToServerFrame.safeParse({ ...base, accountId: ACCOUNT_ID, slotId: SLOT_ID }).success).toBe(
      false,
    );
    expect(DeviceToServerFrame.safeParse(base).success).toBe(false);
  });

  it("parses accounts.sync with 10 slots and refuses 11", () => {
    const ten = Array.from({ length: POOL_LIMITS.slotsPerDevice }, (_, i) => slotReport(i + 1));
    expect(DeviceToServerFrame.safeParse({ type: "accounts.sync", codexSlots: ten }).success).toBe(true);
    expect(
      DeviceToServerFrame.safeParse({ type: "accounts.sync", codexSlots: [...ten, slotReport(11)] }).success,
    ).toBe(false);
  });

  it("parses account.login in each phase", () => {
    const base = { type: "account.login", requestId: COMMAND_ID, slotId: SLOT_ID };
    const frames = [
      {
        ...base,
        phase: "code",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        expiresAt: RESETS,
      },
      { ...base, phase: "completed", planType: "pro" },
      { ...base, phase: "failed", error: { code: "expired", message: "The code expired." } },
    ];
    for (const f of frames) expect(DeviceToServerFrame.safeParse(f).success, f.phase).toBe(true);
    expect(DeviceToServerFrame.safeParse({ ...base, phase: "done" }).success).toBe(false);
  });

  it("carries no token or e-mail field in any account frame", () => {
    const limited = DeviceToServerFrame.parse({
      type: "session.account_limited",
      sessionId: SESSION_ID,
      promptId: null,
      accountId: null,
      reason: "unknown",
      resetsAt: null,
      at: AT,
      oauthToken: TOKEN,
      email: "a@example.com",
    });
    expect(JSON.stringify(limited)).not.toContain("oauthToken");
    expect(JSON.stringify(limited)).not.toContain("email");
  });
});

describe("account commands", () => {
  it("lists account.login and account.logout", () => {
    expect(CommandKind.parse("account.login")).toBe("account.login");
    expect(CommandKind.parse("account.logout")).toBe("account.logout");
  });

  it("strict payloads refuse an extra key", () => {
    const login = { provider: "chatgpt", slotId: SLOT_ID, label: "Ops" };
    expect(AccountLoginPayload.safeParse(login).success).toBe(true);
    expect(AccountLoginPayload.safeParse({ ...login, token: TOKEN }).success).toBe(false);
    expect(AccountLoginPayload.safeParse({ ...login, provider: "claude" }).success).toBe(false);
    expect(AccountLogoutPayload.safeParse({ slotId: SLOT_ID }).success).toBe(true);
    expect(AccountLogoutPayload.safeParse({ slotId: SLOT_ID, extra: 1 }).success).toBe(false);
  });
});
