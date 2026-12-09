import { EventTypes, type PoolAccount, type PoolAlertList } from "@ocw/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const toastError = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});

const { api } = await import("./api");
const { completeServerChatgptSignInMutation, onPoolAlertFrame, poolKeys, startServerChatgptSignInMutation } =
  await import("./account-pool-queries");

/**
 * Review LO-02: `account_pool.alert` frames are durable and replayed on reconnect, so a `needs_sign_in` frame for an
 * account that was fixed since must not raise a toast. The re-read alert list decides.
 */

const ACCOUNT = "0199a000-0000-7000-8000-0000000000a1";

function alerts(list: PoolAlertList["alerts"]): PoolAlertList {
  return { alerts: list };
}

const needsSignIn: PoolAlertList["alerts"][number] = {
  accountId: ACCOUNT,
  provider: "chatgpt",
  kind: "cell_profile",
  label: "Ops",
  reason: "needs_sign_in",
  needsSignInReason: "auth_failed",
  expiresAt: null,
  since: "2026-11-30T12:00:00.000Z",
};

const frame = { accountId: ACCOUNT, provider: "chatgpt", reason: "needs_sign_in" };

describe("onPoolAlertFrame", () => {
  beforeEach(() => {
    toastError.mockReset();
  });

  it("toasts a needed sign-in the re-read alert list still shows, naming the account", async () => {
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.alerts, alerts([needsSignIn]));
    await onPoolAlertFrame(qc, EventTypes.accountPoolAlert, frame, () => undefined);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]?.[0]).toBe("Ops needs a new sign-in");
  });

  it("a replayed frame for an account that no longer needs a sign-in shows nothing", async () => {
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.alerts, alerts([]));
    await onPoolAlertFrame(qc, EventTypes.accountPoolAlert, frame, () => undefined);
    const expiring = alerts([{ ...needsSignIn, provider: "claude", kind: "token", reason: "expires_soon" }]);
    qc.setQueryData(poolKeys.alerts, expiring);
    await onPoolAlertFrame(qc, EventTypes.accountPoolAlert, frame, () => undefined);
    expect(toastError).not.toHaveBeenCalled();
  });
});

/**
 * 07.18.1-15 (D-08): "For the Work Zone" runs the server's own Sign in with ChatGPT. The browser sends only the flow id
 * and the pasted address (and a label for a new account); the answer is the pool account, never a token.
 */
describe("server ChatGPT sign-in (07.18.1-15, D-08)", () => {
  const FLOW = "0199a000-0000-7000-8000-0000000000f1";
  const start = {
    flowId: FLOW,
    authorizeUrl: "https://auth.openai.com/oauth/authorize?state=s",
    expiresAt: "2026-12-08T10:10:00.000Z",
  };
  const account = {
    id: ACCOUNT,
    provider: "chatgpt",
    kind: "server_chatgpt",
    label: "ops@acme",
  } as unknown as PoolAccount;

  beforeEach(() => {
    vi.mocked(api.post).mockReset();
  });

  it("starts on the server sign-in route: {} for a new account, { accountId } or { redirectPort } as given", async () => {
    vi.mocked(api.post).mockResolvedValue(start);
    const qc = new QueryClient();
    await new MutationObserver(qc, startServerChatgptSignInMutation()).mutate({});
    await new MutationObserver(qc, startServerChatgptSignInMutation()).mutate({ accountId: ACCOUNT });
    await new MutationObserver(qc, startServerChatgptSignInMutation()).mutate({ redirectPort: 51123 });
    const calls = vi.mocked(api.post).mock.calls;
    expect(calls.map((c) => c[0])).toEqual([
      "/api/v1/account-pool/chatgpt/server-sign-ins",
      "/api/v1/account-pool/chatgpt/server-sign-ins",
      "/api/v1/account-pool/chatgpt/server-sign-ins",
    ]);
    expect(calls.map((c) => (c[1] as { body: unknown }).body)).toEqual([
      {},
      { accountId: ACCOUNT },
      { redirectPort: 51123 },
    ]);
  });

  it("completes with the flow id, the pasted address and the label, then re-reads the pool and its alerts", async () => {
    vi.mocked(api.post).mockResolvedValue(account);
    const qc = new QueryClient();
    qc.setQueryData(poolKeys.view, { claude: null, chatgpt: null });
    qc.setQueryData(poolKeys.alerts, alerts([]));
    const body = {
      flowId: FLOW,
      redirectUrl: "http://127.0.0.1:1455/auth/callback?code=c&state=s",
      label: "ops@acme",
    };
    await new MutationObserver(qc, completeServerChatgptSignInMutation(qc)).mutate(body);
    const [path, opts] = vi.mocked(api.post).mock.calls[0] ?? [];
    expect(path).toBe("/api/v1/account-pool/chatgpt/server-sign-ins/complete");
    expect((opts as { body: unknown }).body).toEqual(body);
    expect(qc.getQueryState(poolKeys.view)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(poolKeys.alerts)?.isInvalidated).toBe(true);
  });
});
