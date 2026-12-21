import type { ConnectorOAuthCompletion } from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import {
  createInstalledSignIn,
  INSTALLED_SIGNIN_POLL_MS,
  INSTALLED_SIGNIN_TIMEOUT_MS,
  type InstalledSignInState,
} from "./connector-installed-signin";

const FLOW = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5b";
const OTHER = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5c";
const SERVER = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5d";
const ACCOUNT = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5e";
const URL_A = "https://idp.example/authorize?state=a";

function harness(answers: Array<ConnectorOAuthCompletion | Error> = []) {
  const states: InstalledSignInState[] = [];
  const open = vi.fn();
  const listeners = new Map<string, () => void>();
  const complete = vi.fn(async (_flowId: string) => {
    const next = answers.shift() ?? { status: "pending" };
    if (next instanceof Error) throw next;
    return next;
  });
  const target = {
    addEventListener: vi.fn((type: string, fn: () => void) => listeners.set(type, fn)),
    removeEventListener: vi.fn((type: string) => listeners.delete(type)),
  };
  const signIn = createInstalledSignIn({ complete, open, onChange: (s) => states.push(s), target });
  return { signIn, states, open, complete, listeners, last: () => states.at(-1) };
}

/** Lets the pending completion promise settle after a timer fired. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("installed connector sign-in (ADR-0115)", () => {
  it("opens the authorize URL once, waits, and polls every 2 seconds until connected", async () => {
    const h = harness([
      { status: "pending" },
      { status: "pending" },
      { status: "connected", serverId: SERVER, accountId: ACCOUNT },
    ]);
    h.signIn.start(URL_A, FLOW);
    expect(h.open).toHaveBeenCalledTimes(1);
    expect(h.open).toHaveBeenCalledWith(URL_A);
    expect(h.last()).toEqual({ kind: "waiting", flowId: FLOW });
    expect(h.complete).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.complete).toHaveBeenLastCalledWith(FLOW, expect.any(AbortSignal));
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    await settle();
    expect(h.complete).toHaveBeenCalledTimes(3);
    expect(h.last()).toEqual({ kind: "connected", serverId: SERVER, accountId: ACCOUNT });
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS * 5);
    expect(h.complete).toHaveBeenCalledTimes(3);
    expect(h.listeners.size).toBe(0);
  });

  it("stops on a failed answer with its code", async () => {
    const h = harness([{ status: "failed", code: "access_denied" }]);
    h.signIn.start(URL_A, FLOW);
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    await settle();
    expect(h.last()).toEqual({ kind: "failed", code: "access_denied" });
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS * 3);
    expect(h.complete).toHaveBeenCalledTimes(1);
  });

  it("carries the caller's subject on the waiting and failed states", async () => {
    const h = harness([{ status: "failed", code: "issuer_mismatch" }]);
    h.signIn.start(URL_A, FLOW, SERVER);
    expect(h.last()).toEqual({ kind: "waiting", flowId: FLOW, subject: SERVER });
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    await settle();
    expect(h.last()).toEqual({ kind: "failed", code: "issuer_mismatch", subject: SERVER });
  });

  it("keeps polling through a transient error, and treats a refusal as an expired sign-in", async () => {
    const h = harness([new Error("offline"), new ApiRequestError(404, "not_found", "Not found")]);
    h.signIn.start(URL_A, FLOW);
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    await settle();
    expect(h.last()).toEqual({ kind: "waiting", flowId: FLOW });
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    await settle();
    expect(h.last()).toEqual({ kind: "failed", code: "flow_expired" });
  });

  it("gives up after 10 minutes with flow_expired", async () => {
    const h = harness();
    h.signIn.start(URL_A, FLOW);
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_TIMEOUT_MS - 1);
    expect(h.last()).toEqual({ kind: "waiting", flowId: FLOW });
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(h.last()).toEqual({ kind: "failed", code: "flow_expired" });
    const calls = h.complete.mock.calls.length;
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS * 3);
    expect(h.complete.mock.calls.length).toBe(calls);
  });

  it("asks once right away when the window regains focus", async () => {
    const h = harness([{ status: "connected", serverId: SERVER, accountId: ACCOUNT }]);
    h.signIn.start(URL_A, FLOW);
    expect(h.listeners.has("focus")).toBe(true);
    h.listeners.get("focus")?.();
    await settle();
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.last()).toEqual({ kind: "connected", serverId: SERVER, accountId: ACCOUNT });
  });

  it("cancel stops polling and returns to idle", async () => {
    const h = harness();
    h.signIn.start(URL_A, FLOW);
    h.signIn.cancel();
    expect(h.last()).toEqual({ kind: "idle" });
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS * 3);
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.listeners.size).toBe(0);
  });

  it("a new start cancels the previous one", async () => {
    const h = harness([{ status: "pending" }, { status: "pending" }]);
    h.signIn.start(URL_A, FLOW);
    h.signIn.start("https://idp.example/authorize?state=b", OTHER);
    expect(h.open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.complete).toHaveBeenLastCalledWith(OTHER, expect.any(AbortSignal));
    expect(h.last()).toEqual({ kind: "waiting", flowId: OTHER });
  });

  it("ignores an answer for a sign-in that was cancelled meanwhile", async () => {
    let resolve: (value: ConnectorOAuthCompletion) => void = () => {};
    const h = harness();
    h.complete.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    h.signIn.start(URL_A, FLOW);
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_POLL_MS);
    h.signIn.cancel();
    resolve({ status: "connected", serverId: SERVER, accountId: ACCOUNT });
    await settle();
    expect(h.last()).toEqual({ kind: "idle" });
  });
});
