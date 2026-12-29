import { describe, expect, it } from "vitest";
import {
  AccountPoolErrorCode,
  AccountPoolPreview,
  AccountPoolView,
  AccountSourcePreview,
  AddClaudeTokenRequest,
  accountSourceLabel,
  accountSwitchedSentence,
  BOTS_WEIGHTED_NOTE,
  BotPoolSignIn,
  CELL_CLAUDE_TOKENS,
  CLAUDE_POOL_TERMS_NOTE,
  CompleteServerChatgptSignInRequest,
  DeviceSignIn,
  NO_POOL_ACCOUNT_TEXT,
  normalizeStrategy,
  ORG_ACCOUNT_POOL_TEXT,
  POOL_KEEPALIVE,
  POOL_LIMITS,
  POOL_PROVIDER_OF_RUNTIME,
  POOL_STRATEGY_TEXT,
  PoolAccount,
  PoolAccountKind,
  PoolAlert,
  PoolAlertEvent,
  PoolAlertList,
  PoolAlertReason,
  PoolCredentialReason,
  PoolPolicy,
  PoolStrategy,
  PoolStrategyChoice,
  poolLimitReasonOfWindow,
  ReorderPoolRequest,
  runtimeAccountState,
  runtimeAccountStateText,
  runtimeCanStart,
  SERVER_CHATGPT_SIGN_IN_TTL_S,
  ServerChatgptSignInStart,
  SessionPoolAccountRef,
  StartDeviceSignInRequest,
  StartServerChatgptSignInRequest,
  UPDATE_FOR_POOL_TEXT,
  UpdatePoolAccountRequest,
  UpdatePoolPolicyRequest,
} from "./account-pool";
import { Device } from "./device";
import { CodexSlotReport } from "./device-link";
import { SERVER_ONLY_SESSION_EVENTS, SessionEvent } from "./session-events";
import { WorkSession } from "./work-session";

// Token-shaped values are assembled at runtime so no credential-shaped literal sits whole in the repository.
const fake = (...parts: string[]) => parts.join("");
const URL_SAFE = "abcdefghijKLMNOPQRST0123456789_-uvwxyzAB";
const TOKEN = fake("sk-", "ant-", "oat01-", URL_SAFE);
const API_KEY = fake("sk-", "ant-", "api03-", URL_SAFE);

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const AT = "2026-11-24T10:00:00.000Z";
const UNTIL = "2026-11-24T15:40:00.000Z";

const tokenRow = {
  id: uuid(1),
  provider: "claude",
  kind: "token",
  label: "Ana's Max",
  enabled: true,
  priority: 0,
  weight: 1,
  status: "ready",
  cooldownUntil: null,
  limitReason: null,
  lastUsedAt: null,
  usage: null,
  planType: null,
  origin: "admin",
  device: null,
  createdAt: AT,
} as const;
const slotRow = {
  ...tokenRow,
  id: uuid(2),
  provider: "chatgpt",
  kind: "device_slot",
  label: "Ops Plus",
  status: "cooling",
  cooldownUntil: UNTIL,
  limitReason: "usage_limit",
  usage: { windows: [{ kind: "primary", usedPercent: 100, resetsAt: UNTIL }], at: AT },
  planType: "plus",
  device: { id: uuid(9), name: "build-01", online: true },
} as const;
const cellRow = {
  ...tokenRow,
  id: uuid(3),
  provider: "chatgpt",
  kind: "cell_profile",
  origin: "adopted",
} as const;
const policy = {
  provider: "claude",
  strategy: "failover",
  scope: "all",
  fallbackToDeviceLogin: true,
  updatedAt: null,
} as const;

/** A `work_session.updated` payload as the 07.17 API sent it (no poolAccount). */
const session0717 = {
  id: uuid(100),
  conversationId: uuid(101),
  projectId: uuid(102),
  projectName: "web",
  deviceId: uuid(103),
  deviceName: "Ana's MacBook",
  deviceOnline: true,
  runtime: "claude-code",
  model: null,
  permissionMode: "default",
  worktree: false,
  branch: "main",
  status: "idle",
  title: "Fix the login redirect",
  titleSource: "user",
  createdBy: uuid(104),
  createdByName: "Ana",
  queuedCount: 0,
  pendingApprovals: 0,
  lastError: null,
  settings: { requested: {}, effective: null, pending: false },
  fullAccess: false,
  runningSince: null,
  diffStat: null,
  createdAt: AT,
  updatedAt: AT,
};

describe("strategies", () => {
  it("accepts fill_first as a choice and stores it as failover", () => {
    expect(PoolStrategyChoice.parse("fill_first")).toBe("fill_first");
    expect(PoolStrategy.safeParse("fill_first").success).toBe(false);
    expect(normalizeStrategy("fill_first")).toBe("failover");
    expect(normalizeStrategy("failover")).toBe("failover");
    expect(normalizeStrategy("round_robin")).toBe("round_robin");
    expect(normalizeStrategy("weighted")).toBe("weighted");
  });

  it("has the verbatim texts", () => {
    expect(POOL_STRATEGY_TEXT).toEqual({
      failover: {
        label: "Use one until its limit, then the next",
        short: "failover",
        description: "The first ready account in your order. The next one only while it cools down.",
      },
      round_robin: {
        label: "Round-robin",
        short: "round-robin",
        description: "The ready account used least recently.",
      },
      weighted: {
        label: "Weighted",
        short: "weighted",
        description: "Ready accounts in proportion to their weight.",
      },
    });
    expect(BOTS_WEIGHTED_NOTE).toBe("Bots don't support weighted. They use round-robin.");
  });

  it("maps each runtime to its provider", () => {
    expect(POOL_PROVIDER_OF_RUNTIME).toEqual({ "claude-code": "claude", codex: "chatgpt" });
  });
});

describe("admin requests", () => {
  const add = { label: "Ana's Max", token: TOKEN };

  it("AddClaudeTokenRequest is strict and bounded", () => {
    expect(AddClaudeTokenRequest.parse({ label: "  Ana  ", token: TOKEN })).toEqual({
      label: "Ana",
      token: TOKEN,
    });
    expect(AddClaudeTokenRequest.safeParse({ ...add, extra: 1 }).success).toBe(false);
    expect(AddClaudeTokenRequest.safeParse({ ...add, label: "   " }).success).toBe(false);
    expect(AddClaudeTokenRequest.safeParse({ ...add, label: "x".repeat(121) }).success).toBe(false);
    const api = AddClaudeTokenRequest.safeParse({ ...add, token: API_KEY });
    expect(api.success).toBe(false);
    expect(api.error?.issues.map((i) => i.message)).toContain(
      "This is an API key. Add it in Settings › Models.",
    );
  });

  it("update requests refuse an empty body and out-of-range weights", () => {
    expect(UpdatePoolAccountRequest.safeParse({}).success).toBe(false);
    expect(UpdatePoolPolicyRequest.safeParse({}).success).toBe(false);
    expect(UpdatePoolAccountRequest.safeParse({ weight: 0 }).success).toBe(false);
    expect(UpdatePoolAccountRequest.safeParse({ weight: 101 }).success).toBe(false);
    expect(UpdatePoolAccountRequest.safeParse({ weight: 1.5 }).success).toBe(false);
    expect(UpdatePoolAccountRequest.parse({ weight: 100 })).toEqual({ weight: 100 });
    expect(UpdatePoolAccountRequest.parse({ enabled: false })).toEqual({ enabled: false });
    expect(UpdatePoolAccountRequest.safeParse({ token: API_KEY }).success).toBe(false);
    expect(UpdatePoolAccountRequest.safeParse({ label: "A", secretId: uuid(1) }).success).toBe(false);
    expect(UpdatePoolPolicyRequest.parse({ strategy: "fill_first" })).toEqual({ strategy: "fill_first" });
    expect(UpdatePoolPolicyRequest.safeParse({ scope: "everyone" }).success).toBe(false);
  });

  it("ReorderPoolRequest refuses repeated ids, none and 21 ids", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => uuid(i + 1));
    expect(ReorderPoolRequest.safeParse({ accountIds: twenty }).success).toBe(true);
    expect(ReorderPoolRequest.safeParse({ accountIds: [...twenty, uuid(99)] }).success).toBe(false);
    expect(ReorderPoolRequest.safeParse({ accountIds: [uuid(1), uuid(1)] }).success).toBe(false);
    expect(ReorderPoolRequest.safeParse({ accountIds: [] }).success).toBe(false);
  });

  it("sign-in requests are strict", () => {
    expect(StartDeviceSignInRequest.safeParse({ deviceId: uuid(9), label: "Ops" }).success).toBe(true);
    expect(StartDeviceSignInRequest.safeParse({ deviceId: uuid(9), label: "Ops", x: 1 }).success).toBe(false);
    expect(BotPoolSignIn.safeParse({ label: "Bots 1" }).success).toBe(true);
    expect(BotPoolSignIn.safeParse({ label: "" }).success).toBe(false);
  });
});

describe("DTOs toward a browser", () => {
  it("PoolAccount parses a token, a slot and a cell profile row", () => {
    for (const row of [tokenRow, slotRow, cellRow]) expect(PoolAccount.parse(row)).toEqual(row);
  });

  it("no browser-facing schema has a token, secret id or e-mail key", () => {
    const forbidden = ["token", "oauthToken", "secretId", "email"];
    const shapes = [PoolAccount.shape, PoolPolicy.shape, SessionPoolAccountRef.shape, DeviceSignIn.shape];
    for (const shape of shapes) for (const key of forbidden) expect(Object.keys(shape)).not.toContain(key);
    for (const option of AccountSourcePreview.options)
      for (const key of forbidden) expect(Object.keys(option.shape)).not.toContain(key);
  });

  it("AccountPoolView holds both providers, at most 20 accounts each", () => {
    const view = {
      claude: { policy, accounts: [tokenRow] },
      chatgpt: { policy: { ...policy, provider: "chatgpt" }, accounts: [slotRow, cellRow] },
    };
    expect(AccountPoolView.parse(view)).toEqual(view);
    const many = Array.from({ length: 21 }, (_, i) => ({ ...tokenRow, id: uuid(i + 10) }));
    expect(AccountPoolView.safeParse({ ...view, claude: { policy, accounts: many } }).success).toBe(false);
  });

  it("DeviceSignIn parses a pending and a failed sign-in", () => {
    const pending = {
      id: uuid(20),
      deviceId: uuid(9),
      label: "Ops",
      state: "pending",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
      expiresAt: UNTIL,
      error: null,
      accountId: null,
      startedAt: AT,
    };
    expect(DeviceSignIn.safeParse(pending).success).toBe(true);
    expect(
      DeviceSignIn.safeParse({
        ...pending,
        state: "error",
        verificationUrl: null,
        userCode: null,
        error: { code: "runtime_too_old", message: "Update the Tandem runtime on this device." },
      }).success,
    ).toBe(true);
  });

  it("lists the error codes", () => {
    expect(AccountPoolErrorCode.options).toContain("api_key_not_allowed");
    expect(AccountPoolErrorCode.options).toContain("no_account");
    expect(typeof CELL_CLAUDE_TOKENS).toBe("boolean");
  });
});

describe("account source previews", () => {
  it("parses each source and labels it", () => {
    const preview = {
      "claude-code": { source: "pool", strategy: "failover", ready: 2 },
      codex: { source: "device_login" },
    } as const;
    expect(AccountPoolPreview.parse(preview)).toEqual(preview);
    expect(AccountSourcePreview.parse({ source: "none", resetsAt: UNTIL })).toEqual({
      source: "none",
      resetsAt: UNTIL,
    });
    expect(accountSourceLabel({ source: "pool", strategy: "failover", ready: 1 })).toBe(
      "Account: pool (failover)",
    );
    expect(accountSourceLabel({ source: "pool", strategy: "round_robin", ready: 1 })).toBe(
      "Account: pool (round-robin)",
    );
    expect(accountSourceLabel({ source: "device_login" })).toBe("This device's login");
    expect(accountSourceLabel({ source: "none", resetsAt: null })).toBe("No pool account is ready");
  });
});

describe("model proxy pool vocabulary (07.18.1 D-08, D-12, D-13, D-14)", () => {
  const pool = { source: "pool", strategy: "failover", ready: 1 } as const;
  const installed = (loggedIn: boolean) => ({ installed: true, loggedIn });

  it("adds the server-held ChatGPT kind and keeps the 07.18 kinds", () => {
    expect(PoolAccountKind.parse("server_chatgpt")).toBe("server_chatgpt");
    expect(PoolAccountKind.options).toEqual(["token", "device_slot", "cell_profile", "server_chatgpt"]);
    expect(PoolAccount.safeParse({ ...tokenRow, kind: "server_chatgpt", provider: "chatgpt" }).success).toBe(
      true,
    );
  });

  it("adds the update_needed preview and labels it with the D-13 sentence", () => {
    expect(AccountSourcePreview.parse({ source: "update_needed" })).toEqual({ source: "update_needed" });
    expect(
      AccountPoolPreview.safeParse({ "claude-code": pool, codex: { source: "update_needed" } }).success,
    ).toBe(true);
    expect(accountSourceLabel({ source: "update_needed" })).toBe(
      "Update Tandem on this device to use the account pool",
    );
    expect(UPDATE_FOR_POOL_TEXT).toBe("Update Tandem on this device to use the account pool");
    expect(ORG_ACCOUNT_POOL_TEXT).toBe("Org account pool");
    expect(accountSourceLabel({ source: "none", resetsAt: null })).toBe(NO_POOL_ACCOUNT_TEXT);
  });

  it("decides one runtime state from the device's report and the server's preview", () => {
    expect(runtimeAccountState(undefined, undefined)).toBe("not_installed");
    expect(runtimeAccountState(installed(false), pool)).toBe("pool");
    expect(runtimeAccountState(installed(true), pool)).toBe("pool");
    expect(runtimeAccountState(installed(true), { source: "update_needed" })).toBe("update_needed");
    expect(runtimeAccountState(installed(false), { source: "update_needed" })).toBe("update_needed");
    expect(runtimeAccountState(installed(true), { source: "device_login" })).toBe("own_login");
    expect(runtimeAccountState(installed(true), undefined)).toBe("own_login");
    expect(runtimeAccountState(installed(false), undefined)).toBe("sign_in_needed");
    expect(runtimeAccountState(installed(false), { source: "device_login" })).toBe("sign_in_needed");
    expect(runtimeAccountState(installed(true), { source: "none", resetsAt: null })).toBe("no_account");
    expect(runtimeAccountState(installed(false), { source: "none", resetsAt: UNTIL })).toBe("no_account");
    expect(runtimeAccountState({ installed: false, loggedIn: false }, pool)).toBe("not_installed");
    expect(runtimeAccountState({ installed: false, loggedIn: true }, undefined)).toBe("not_installed");
  });

  it("a sandbox refusal wins over the local login and account pool", () => {
    const info = { ...installed(true), unavailable: "sandbox_unavailable" as const };
    for (const source of [undefined, pool]) {
      const state = runtimeAccountState(info, source);
      expect(runtimeCanStart(state)).toBe(false);
      expect(runtimeAccountStateText(state)).toContain("sandbox");
    }
  });

  it("words each state and starts only on the pool or the device's own login", () => {
    expect(runtimeAccountStateText("pool")).toBe("Org account pool");
    expect(runtimeAccountStateText("update_needed")).toBe(
      "Update Tandem on this device to use the account pool",
    );
    expect(runtimeAccountStateText("sign_in_needed")).toBe("sign in needed");
    expect(runtimeAccountStateText("not_installed")).toBe("not installed");
    expect(runtimeAccountStateText("no_account")).toBe(NO_POOL_ACCOUNT_TEXT);
    expect(typeof runtimeAccountStateText("own_login")).toBe("string");
    const states = [
      "not_installed",
      "pool",
      "own_login",
      "update_needed",
      "sign_in_needed",
      "no_account",
    ] as const;
    expect(states.filter(runtimeCanStart)).toEqual(["pool", "own_login"]);
  });

  it("states the Claude terms risk in one plain sentence", () => {
    expect(CLAUDE_POOL_TERMS_NOTE).toBe(
      "Anthropic's terms don't allow Claude subscriptions to be shared through a server like this one, so Anthropic may suspend these accounts without notice; your organization accepts that risk.",
    );
  });

  it("parses the server ChatGPT sign-in requests strictly", () => {
    expect(StartServerChatgptSignInRequest.safeParse({}).success).toBe(true);
    expect(
      StartServerChatgptSignInRequest.safeParse({ accountId: uuid(1), redirectPort: 1455 }).success,
    ).toBe(true);
    expect(StartServerChatgptSignInRequest.safeParse({ redirectPort: 80 }).success).toBe(false);
    expect(StartServerChatgptSignInRequest.safeParse({ extra: 1 }).success).toBe(false);
    expect(
      ServerChatgptSignInStart.safeParse({
        flowId: uuid(2),
        authorizeUrl: "https://auth.openai.com/oauth/authorize?x=1",
        expiresAt: AT,
      }).success,
    ).toBe(true);
    const complete = { flowId: uuid(2), redirectUrl: "http://localhost:1455/auth/callback?code=c&state=s" };
    expect(CompleteServerChatgptSignInRequest.safeParse(complete).success).toBe(true);
    expect(CompleteServerChatgptSignInRequest.safeParse({ ...complete, label: "Ops Plus" }).success).toBe(
      true,
    );
    expect(CompleteServerChatgptSignInRequest.safeParse({ ...complete, token: TOKEN }).success).toBe(false);
    expect(
      CompleteServerChatgptSignInRequest.safeParse({ ...complete, redirectUrl: "x".repeat(4097) }).success,
    ).toBe(false);
    expect(CompleteServerChatgptSignInRequest.safeParse({ ...complete, redirectUrl: "" }).success).toBe(
      false,
    );
    expect(SERVER_CHATGPT_SIGN_IN_TTL_S).toBe(600);
  });

  it("lists the server ChatGPT sign-in error codes", () => {
    for (const code of [
      "signin_cancelled",
      "invalid_redirect",
      "plan_usage_disabled",
      "chatgpt_unavailable",
    ]) {
      expect(AccountPoolErrorCode.options).toContain(code);
    }
  });

  it("Device parses without the new fields and with them", () => {
    const device = {
      id: uuid(10),
      ownerUserId: uuid(11),
      ownerName: "Ana",
      name: "Mac",
      platform: "darwin",
      status: "online",
      shared: false,
      fullAccessOptIn: false,
      shareMaxMode: "default",
      lastSeenAt: AT,
      runtimes: [{ id: "claude-code", installed: true, version: "2.1.290", loggedIn: false }],
      daemonVersion: "0.9.0",
      projectCount: 1,
      revokedAt: null,
      createdAt: AT,
    } as const;
    const old = Device.parse(device);
    expect(old.accountSources).toBeUndefined();
    expect(old.modelProxy).toBeUndefined();
    const accountSources = { "claude-code": pool, codex: { source: "update_needed" } } as const;
    const next = Device.parse({ ...device, accountSources, modelProxy: true });
    expect(next.accountSources).toEqual(accountSources);
    expect(next.modelProxy).toBe(true);
    expect(JSON.stringify(next)).not.toMatch(/token|label/i);
  });
});

describe("poolLimitReasonOfWindow (07.18.1-16: one mapping for the daemon and the model proxy)", () => {
  it("maps the subscription windows to their limit reasons", () => {
    expect(poolLimitReasonOfWindow("five_hour")).toBe("five_hour");
    expect(poolLimitReasonOfWindow("seven_day")).toBe("seven_day");
    expect(poolLimitReasonOfWindow("seven_day_opus")).toBe("weekly_model");
    expect(poolLimitReasonOfWindow("seven_day_sonnet")).toBe("weekly_model");
  });

  it("an overage or included-allowance refusal is never an account limit", () => {
    expect(poolLimitReasonOfWindow("overage")).toBeNull();
    expect(poolLimitReasonOfWindow("seven_day_overage_included")).toBeNull();
  });

  it("a window this build does not know is unknown", () => {
    for (const other of ["ten_day", "", null, undefined, 5, { type: "five_hour" }]) {
      expect(poolLimitReasonOfWindow(other)).toBe("unknown");
    }
  });
});

describe("accountSwitchedSentence", () => {
  const fmt = () => "15:40";
  it("gives each verbatim shape", () => {
    expect(
      accountSwitchedSentence({ fromLabel: "A", toLabel: "B", reason: "limit", until: UNTIL }, fmt),
    ).toBe("Switched to account B: A reached its limit until 15:40");
    expect(accountSwitchedSentence({ fromLabel: "A", toLabel: "B", reason: "limit", until: null }, fmt)).toBe(
      "Switched to account B: A reached its limit",
    );
    expect(
      accountSwitchedSentence({ fromLabel: "A", toLabel: null, reason: "limit", until: UNTIL }, fmt),
    ).toBe("Switched to this device's login: A reached its limit until 15:40");
    expect(
      accountSwitchedSentence({ fromLabel: "A", toLabel: "B", reason: "unavailable", until: null }, fmt),
    ).toBe("Switched to account B: A is no longer available");
    expect(
      accountSwitchedSentence({ fromLabel: null, toLabel: "B", reason: "limit", until: UNTIL }, fmt),
    ).toBe("Switched to account B: this device's login reached its limit until 15:40");
  });

  it("passes the ISO time to the caller's formatter and cuts labels to 120", () => {
    const seen: string[] = [];
    accountSwitchedSentence({ fromLabel: "A", toLabel: "B", reason: "limit", until: UNTIL }, (iso) => {
      seen.push(iso);
      return "x";
    });
    expect(seen).toEqual([UNTIL]);
    const long = "L".repeat(300);
    const s = accountSwitchedSentence(
      { fromLabel: "A", toLabel: long, reason: "unavailable", until: null },
      fmt,
    );
    expect(s).toBe(`Switched to account ${"L".repeat(120)}: A is no longer available`);
  });
});

describe("account.switched session event", () => {
  it("parses and is server-only", () => {
    const e = { type: "account.switched", fromLabel: "A", toLabel: null, reason: "limit", until: UNTIL };
    expect(SessionEvent.parse(e)).toEqual(e);
    expect(SessionEvent.safeParse({ ...e, reason: "manual" }).success).toBe(false);
    expect(SERVER_ONLY_SESSION_EVENTS.has("account.switched")).toBe(true);
    expect(SERVER_ONLY_SESSION_EVENTS.has("session.error")).toBe(false);
  });
});

describe("WorkSession.poolAccount", () => {
  it("a 07.17 session parses with and without poolAccount", () => {
    expect(WorkSession.parse(session0717).poolAccount).toBeUndefined();
    const ref = { id: uuid(1), label: "Ana's Max", provider: "claude" } as const;
    expect(WorkSession.parse({ ...session0717, poolAccount: ref }).poolAccount).toEqual(ref);
    expect(WorkSession.parse({ ...session0717, poolAccount: null }).poolAccount).toBeNull();
    expect(
      WorkSession.safeParse({ ...session0717, poolAccount: { ...ref, provider: "gemini" } }).success,
    ).toBe(false);
  });
});

describe("keep-alive and health (07.13.1.1.1 D-06, D-07, D-08)", () => {
  const SOON = "2026-12-01T10:00:00.000Z";

  it("PoolAccount reads a 07.18 row without the health keys and round-trips them when present", () => {
    const old = PoolAccount.parse(tokenRow);
    expect(old.needsSignInReason).toBeUndefined();
    expect(old.expiresAt).toBeUndefined();
    expect(old.lastRefreshAt).toBeUndefined();
    const healthy = { ...cellRow, needsSignInReason: null, expiresAt: SOON, lastRefreshAt: AT };
    expect(PoolAccount.parse(healthy)).toEqual(healthy);
    const failed = {
      ...cellRow,
      status: "needs_sign_in",
      needsSignInReason: "refresh_failed",
      expiresAt: null,
    };
    expect(PoolAccount.parse(failed)).toEqual(failed);
    expect(PoolAccount.safeParse({ ...cellRow, needsSignInReason: "other" }).success).toBe(false);
    expect(PoolAccount.safeParse({ ...cellRow, expiresAt: "tomorrow" }).success).toBe(false);
  });

  it("names the five credential reasons and the three alert reasons", () => {
    // 07.18.1 review pool WR-03 added `plan_usage_disabled` (a refresh that lost plan usage).
    expect(PoolCredentialReason.options).toEqual([
      "auth_failed",
      "refresh_failed",
      "expired",
      "signed_out",
      "plan_usage_disabled",
    ]);
    expect(PoolAlertReason.options).toEqual(["needs_sign_in", "expires_soon", "expired"]);
  });

  const alert = {
    accountId: uuid(3),
    provider: "chatgpt",
    kind: "cell_profile",
    label: "Bots 1",
    reason: "needs_sign_in",
    needsSignInReason: "refresh_failed",
    expiresAt: null,
    since: AT,
  } as const;

  it("PoolAlert requires the account, its provider, kind, label, reason and since", () => {
    expect(PoolAlert.parse(alert)).toEqual(alert);
    for (const key of ["accountId", "provider", "kind", "label", "reason", "since"] as const) {
      const { [key]: _, ...rest } = alert;
      expect(PoolAlert.safeParse(rest).success, key).toBe(false);
    }
    expect(PoolAlert.safeParse({ ...alert, label: "x".repeat(POOL_LIMITS.labelMax + 1) }).success).toBe(
      false,
    );
    expect(PoolAlert.safeParse({ ...alert, reason: "resolved" }).success).toBe(false);
    const soon = {
      ...alert,
      provider: "claude",
      kind: "token",
      reason: "expires_soon",
      needsSignInReason: null,
      expiresAt: SOON,
    };
    expect(PoolAlert.parse(soon)).toEqual(soon);
  });

  it("PoolAlertList holds at most twice the accounts of one provider", () => {
    const max = 2 * POOL_LIMITS.accountsPerProvider;
    const alerts = Array.from({ length: max }, (_, i) => ({ ...alert, accountId: uuid(100 + i) }));
    expect(PoolAlertList.safeParse({ alerts }).success).toBe(true);
    expect(PoolAlertList.safeParse({ alerts: [...alerts, alert] }).success).toBe(false);
    expect(PoolAlertList.parse({ alerts: [] })).toEqual({ alerts: [] });
  });

  it("PoolAlertEvent carries the account id, provider and reason only (strict)", () => {
    for (const reason of ["needs_sign_in", "expires_soon", "expired", "resolved"] as const) {
      const event = { accountId: uuid(3), provider: "chatgpt", reason } as const;
      expect(PoolAlertEvent.parse(event)).toEqual(event);
    }
    const event = { accountId: uuid(3), provider: "claude", reason: "expired" } as const;
    expect(PoolAlertEvent.safeParse({ ...event, label: "Ana's Max" }).success).toBe(false);
    expect(PoolAlertEvent.safeParse({ ...event, email: "ana@example.com" }).success).toBe(false);
    expect(PoolAlertEvent.safeParse({ ...event, reason: "cooling" }).success).toBe(false);
  });

  it("both re-sign-in requests take an optional account id to sign the same account in again", () => {
    expect(BotPoolSignIn.parse({ label: "Ops", accountId: uuid(3) })).toEqual({
      label: "Ops",
      accountId: uuid(3),
    });
    expect(BotPoolSignIn.safeParse({ label: "Ops", accountId: "acct-3" }).success).toBe(false);
    const device = { deviceId: uuid(9), label: "Ops", accountId: uuid(2) };
    expect(StartDeviceSignInRequest.parse(device)).toEqual(device);
    expect(StartDeviceSignInRequest.safeParse({ ...device, accountId: "slot-2" }).success).toBe(false);
  });

  it("POOL_KEEPALIVE is the one frozen set of keep-alive timings", () => {
    expect(POOL_KEEPALIVE).toEqual({
      tickCron: "17 */6 * * *",
      intervalMs: 21_600_000,
      jitterMs: 2_700_000,
      refreshWithinMs: 86_400_000,
      idleRefreshMs: 259_200_000,
      expiryWarnDays: [30, 7],
      claudeTokenLifetimeDays: 365,
    });
    expect(Object.isFrozen(POOL_KEEPALIVE)).toBe(true);
    expect(Object.isFrozen(POOL_KEEPALIVE.expiryWarnDays)).toBe(true);
  });

  it("CodexSlotReport reads an older daemon's report and one with the slot's own health", () => {
    const older = {
      slotId: uuid(40),
      label: "Ops",
      origin: "server",
      signedIn: true,
      planType: "plus",
      usage: null,
    };
    const parsed = CodexSlotReport.parse(older);
    expect(parsed.auth).toBeUndefined();
    expect(parsed.lastRefreshAt).toBeUndefined();
    const newer = { ...older, auth: "needs_sign_in", lastRefreshAt: AT };
    expect(CodexSlotReport.parse(newer)).toEqual(newer);
    expect(CodexSlotReport.parse({ ...older, auth: "unknown", lastRefreshAt: null }).auth).toBe("unknown");
    expect(CodexSlotReport.safeParse({ ...older, auth: "expired" }).success).toBe(false);
  });
});
