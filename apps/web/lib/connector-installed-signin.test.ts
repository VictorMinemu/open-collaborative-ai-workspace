import type { ConnectorLoopback, ConnectorLoopbackResult, ConnectorOAuthCompletion } from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import {
  createInstalledSignIn,
  INSTALLED_SIGNIN_RETRY_MS,
  type InstalledSignInState,
  loopbackBridge,
} from "./connector-installed-signin";

const FLOW = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5b";
const OTHER = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5c";
const SERVER = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5d";
const ACCOUNT = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5e";
const URL_A = "https://idp.example/authorize?state=a";
const TOKEN = "T".repeat(43);
const RELEASE = "R".repeat(43);
const LOOPBACK: ConnectorLoopback = { port: 51234, flowToken: TOKEN };

/** A controllable desktop loopback: `release()` / `end()` settle the pending wait. */
function fakeBridge(prepared: ConnectorLoopback | null = LOOPBACK) {
  let settleWait: ((r: ConnectorLoopbackResult) => void) | undefined;
  const bridge = {
    prepare: vi.fn(async () => prepared),
    wait: vi.fn(
      (_flowToken: string) =>
        new Promise<ConnectorLoopbackResult>((resolve) => {
          settleWait = resolve;
        }),
    ),
    cancel: vi.fn((_flowToken: string) => settleWait?.({ ok: false, reason: "cancelled" })),
  };
  return {
    bridge,
    release: (release = RELEASE) => settleWait?.({ ok: true, release }),
    end: (reason: "timeout" | "cancelled") => settleWait?.({ ok: false, reason }),
  };
}

function harness(
  answers: Array<ConnectorOAuthCompletion | Error> = [],
  bridge: ReturnType<typeof fakeBridge>["bridge"] | null = fakeBridge().bridge,
) {
  const states: InstalledSignInState[] = [];
  const open = vi.fn();
  const complete = vi.fn(async (_flowId: string, _release: string, _signal: AbortSignal) => {
    const next = answers.shift() ?? { status: "failed", code: "flow_expired" };
    if (next instanceof Error) throw next;
    return next;
  });
  const signIn = createInstalledSignIn({ loopback: bridge, complete, open, onChange: (s) => states.push(s) });
  return { signIn, states, open, complete, last: () => states.at(-1) };
}

/** Lets pending promises settle. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const answer = (flowId?: string) => async (_loopback?: ConnectorLoopback) => ({
  authorizeUrl: URL_A,
  ...(flowId ? { flowId } : {}),
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("installed connector sign-in (ADR-0116)", () => {
  it("prepares the loopback, sends it with the start, opens once and redeems the release it receives", async () => {
    const b = fakeBridge();
    const h = harness([{ status: "connected", serverId: SERVER, accountId: ACCOUNT }], b.bridge);
    const request = vi.fn(answer(FLOW));
    await expect(h.signIn.start(request)).resolves.toBe("installed");
    expect(request).toHaveBeenCalledWith(LOOPBACK);
    expect(h.open).toHaveBeenCalledTimes(1);
    expect(h.open).toHaveBeenCalledWith(URL_A);
    expect(b.bridge.wait).toHaveBeenCalledWith(TOKEN);
    expect(h.last()).toEqual({ kind: "waiting", flowId: FLOW });
    expect(h.complete).not.toHaveBeenCalled();
    b.release();
    await settle();
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.complete).toHaveBeenLastCalledWith(FLOW, RELEASE, expect.any(AbortSignal));
    expect(h.last()).toEqual({ kind: "connected", serverId: SERVER, accountId: ACCOUNT });
  });

  it("without a desktop loopback the start goes out bare and the page goes to the provider", async () => {
    const h = harness([], null);
    const request = vi.fn(answer());
    await expect(h.signIn.start(request)).resolves.toBe("browser");
    expect(request).toHaveBeenCalledWith(undefined);
    expect(h.open).toHaveBeenCalledWith(URL_A);
    expect(h.states).toEqual([]);
  });

  it("a refused prepare or an answer without a flow id is the ordinary browser flow, the loopback cancelled", async () => {
    const refused = fakeBridge(null);
    const h1 = harness([], refused.bridge);
    const r1 = vi.fn(answer());
    await expect(h1.signIn.start(r1)).resolves.toBe("browser");
    expect(r1).toHaveBeenCalledWith(undefined);
    const b = fakeBridge();
    const h2 = harness([], b.bridge);
    await expect(h2.signIn.start(answer())).resolves.toBe("browser");
    expect(b.bridge.cancel).toHaveBeenCalledWith(TOKEN);
    expect(b.bridge.wait).not.toHaveBeenCalled();
    expect(h2.open).toHaveBeenCalledWith(URL_A);
  });

  it("a refused start cancels the loopback and rethrows, opening nothing", async () => {
    const b = fakeBridge();
    const h = harness([], b.bridge);
    await expect(
      h.signIn.start(async () => {
        throw new ApiRequestError(409, "wrong_auth_mode", "x");
      }),
    ).rejects.toThrow();
    expect(b.bridge.cancel).toHaveBeenCalledWith(TOKEN);
    expect(h.open).not.toHaveBeenCalled();
    expect(h.states).toEqual([]);
  });

  it("carries the caller's subject and ends on a failed answer with its code", async () => {
    const b = fakeBridge();
    const h = harness([{ status: "failed", code: "access_denied" }], b.bridge);
    await h.signIn.start(answer(FLOW), SERVER);
    expect(h.last()).toEqual({ kind: "waiting", flowId: FLOW, subject: SERVER });
    b.release();
    await settle();
    expect(h.last()).toEqual({ kind: "failed", code: "access_denied", subject: SERVER });
  });

  it("a loopback timeout ends as flow_expired without asking the API", async () => {
    const b = fakeBridge();
    const h = harness([], b.bridge);
    await h.signIn.start(answer(FLOW), SERVER);
    b.end("timeout");
    await settle();
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.last()).toEqual({ kind: "failed", code: "flow_expired", subject: SERVER });
  });

  it("retries a transient completion error and treats a refusal as an expired sign-in", async () => {
    const b1 = fakeBridge();
    const h1 = harness(
      [new TypeError("network"), { status: "connected", serverId: SERVER, accountId: ACCOUNT }],
      b1.bridge,
    );
    await h1.signIn.start(answer(FLOW));
    b1.release();
    await settle();
    expect(h1.complete).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_RETRY_MS);
    await settle();
    expect(h1.complete).toHaveBeenCalledTimes(2);
    expect(h1.complete.mock.calls[1]?.[1]).toBe(RELEASE);
    expect(h1.last()).toMatchObject({ kind: "connected" });

    const b2 = fakeBridge();
    const h2 = harness([new ApiRequestError(404, "not_found", "Not found")], b2.bridge);
    await h2.signIn.start(answer(FLOW));
    b2.release();
    await settle();
    expect(h2.last()).toEqual({ kind: "failed", code: "flow_expired" });
  });

  it("gives up after three transient errors", async () => {
    const b = fakeBridge();
    const h = harness([new TypeError("a"), new TypeError("b"), new TypeError("c")], b.bridge);
    await h.signIn.start(answer(FLOW));
    b.release();
    await settle();
    await vi.advanceTimersByTimeAsync(INSTALLED_SIGNIN_RETRY_MS * 5);
    await settle();
    expect(h.complete).toHaveBeenCalledTimes(3);
    expect(h.last()).toEqual({ kind: "failed", code: "flow_expired" });
  });

  it("cancel releases the loopback, returns to idle and never redeems", async () => {
    const b = fakeBridge();
    const h = harness([{ status: "connected", serverId: SERVER, accountId: ACCOUNT }], b.bridge);
    await h.signIn.start(answer(FLOW));
    h.signIn.cancel();
    expect(b.bridge.cancel).toHaveBeenCalledWith(TOKEN);
    expect(h.last()).toEqual({ kind: "idle" });
    b.release();
    await settle();
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.last()).toEqual({ kind: "idle" });
  });

  it("a new start cancels the previous one", async () => {
    const b = fakeBridge();
    const h = harness([{ status: "connected", serverId: SERVER, accountId: ACCOUNT }], b.bridge);
    await h.signIn.start(answer(FLOW));
    await h.signIn.start(answer(OTHER));
    expect(b.bridge.cancel).toHaveBeenCalledWith(TOKEN);
    expect(h.last()).toEqual({ kind: "waiting", flowId: OTHER });
    b.release();
    await settle();
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.complete.mock.calls[0]?.[0]).toBe(OTHER);
  });

  it("ignores a completion that arrives after a cancel", async () => {
    const b = fakeBridge();
    let resolve: ((v: ConnectorOAuthCompletion) => void) | undefined;
    const h = harness([], b.bridge);
    h.complete.mockImplementationOnce(
      () =>
        new Promise<ConnectorOAuthCompletion>((r) => {
          resolve = r;
        }),
    );
    await h.signIn.start(answer(FLOW));
    b.release();
    await settle();
    h.signIn.cancel();
    resolve?.({ status: "connected", serverId: SERVER, accountId: ACCOUNT });
    await settle();
    expect(h.last()).toEqual({ kind: "idle" });
  });
});

describe("the workspace bridge adapter", () => {
  it("validates what main answers and treats anything odd as no loopback", async () => {
    expect(loopbackBridge(undefined)).toBeNull();
    const call = vi.fn();
    const b = loopbackBridge(call);
    if (!b) throw new Error("bridge expected");
    call.mockResolvedValueOnce(LOOPBACK);
    await expect(b.prepare()).resolves.toEqual(LOOPBACK);
    expect(call).toHaveBeenLastCalledWith({ op: "prepare" });
    for (const odd of [null, { port: 80, flowToken: TOKEN }, { port: 51234, flowToken: "x" }]) {
      call.mockResolvedValueOnce(odd);
      await expect(b.prepare()).resolves.toBeNull();
    }
    call.mockRejectedValueOnce(new Error("gone"));
    await expect(b.prepare()).resolves.toBeNull();
    call.mockResolvedValueOnce({ ok: true, release: RELEASE });
    await expect(b.wait(TOKEN)).resolves.toEqual({ ok: true, release: RELEASE });
    expect(call).toHaveBeenLastCalledWith({ op: "await", flowToken: TOKEN });
    call.mockResolvedValueOnce({ ok: true, release: "short" });
    await expect(b.wait(TOKEN)).resolves.toEqual({ ok: false, reason: "cancelled" });
    call.mockResolvedValueOnce(undefined);
    b.cancel(TOKEN);
    expect(call).toHaveBeenLastCalledWith({ op: "cancel", flowToken: TOKEN });
  });
});
