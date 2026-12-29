import { ConnectSignInAnswer } from "@ocw/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import { createCardSignIn, UnsafeAuthorizeUrlError } from "./connect-installed-signin";

const REQUEST = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5b";
const FLOW = "0190a0b1-2c3d-7e4f-8a9b-0c1d2e3f4a5c";
const URL_A = "https://idp.example/authorize?state=a";
const HASH = "a".repeat(64);
const LOOPBACK = { port: 51234, flowToken: "T".repeat(43) };
const RELEASE = "R".repeat(43);

function harness(installed = true) {
  let settle: (r: { ok: true; release: string } | { ok: false; reason: "timeout" }) => void = () => {};
  const loopback = {
    prepare: vi.fn(async () => LOOPBACK),
    wait: vi.fn(() => new Promise<Parameters<typeof settle>[0]>((resolve) => (settle = resolve))),
    cancel: vi.fn(),
  };
  const post = vi.fn<(path: string, options: unknown) => Promise<unknown>>();
  const open = vi.fn();
  const complete = vi.fn(async () => ({ status: "failed", code: "access_denied" }) as const);
  const signIn = createCardSignIn({
    loopback: installed ? loopback : null,
    post: post as never,
    complete,
    open,
    protocol: () => "https:",
  });
  return { signIn, loopback, post, open, complete, end: (r: Parameters<typeof settle>[0]) => settle(r) };
}
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

let h: ReturnType<typeof harness>;
beforeEach(() => {
  h = harness();
});

describe("the connect card's sign-in in the installed app (ADR-0169)", () => {
  it("sends the loopback, opens the provider and finishes with the release it receives", async () => {
    h.post.mockResolvedValue({ authorizeUrl: URL_A, flowId: FLOW });
    const seen = vi.fn();
    h.signIn.subscribe(seen);
    await expect(h.signIn.start(REQUEST, HASH)).resolves.toBe("installed");
    expect(h.post).toHaveBeenCalledExactlyOnceWith(`/api/v1/connect/${REQUEST}/sign-in`, {
      body: { actionHash: HASH, loopback: LOOPBACK },
      schema: ConnectSignInAnswer,
    });
    expect(h.open).toHaveBeenCalledExactlyOnceWith(URL_A);
    expect(h.signIn.waitingFor()).toBe(REQUEST);
    expect(seen).toHaveBeenCalled();
    h.end({ ok: true, release: RELEASE });
    await flush();
    expect(h.complete).toHaveBeenCalledExactlyOnceWith(FLOW, RELEASE, expect.any(AbortSignal));
    expect(h.signIn.waitingFor()).toBeNull();
  });

  it("opens the same page again while it waits, for that card only", async () => {
    h.post.mockResolvedValue({ authorizeUrl: URL_A, flowId: FLOW });
    await h.signIn.start(REQUEST, HASH);
    h.open.mockClear();
    h.signIn.reopen(FLOW);
    expect(h.open).not.toHaveBeenCalled();
    h.signIn.reopen(REQUEST);
    expect(h.open).toHaveBeenCalledExactlyOnceWith(URL_A);
    h.end({ ok: false, reason: "timeout" });
    await flush();
    h.open.mockClear();
    h.signIn.reopen(REQUEST);
    expect(h.open).not.toHaveBeenCalled();
  });

  it("an older workspace that refuses the loopback gets the ordinary tap", async () => {
    h.post
      .mockRejectedValueOnce(new ApiRequestError(400, "validation_error", "x"))
      .mockResolvedValueOnce({ authorizeUrl: URL_A });
    await expect(h.signIn.start(REQUEST, HASH)).resolves.toBe("browser");
    expect(h.post).toHaveBeenLastCalledWith(`/api/v1/connect/${REQUEST}/sign-in`, {
      body: { actionHash: HASH },
      schema: ConnectSignInAnswer,
    });
    expect(h.open).toHaveBeenCalledExactlyOnceWith(URL_A);
    expect(h.signIn.waitingFor()).toBeNull();
    // Any other refusal is the answer.
    h.post.mockReset().mockRejectedValue(new ApiRequestError(409, "card_expired", "x"));
    await expect(h.signIn.start(REQUEST, HASH)).rejects.toMatchObject({ code: "card_expired" });
    expect(h.post).toHaveBeenCalledOnce();
  });

  it("never follows an unsafe address and keeps no listener for it", async () => {
    h.post.mockResolvedValue({ authorizeUrl: "javascript:alert(1)", flowId: FLOW });
    await expect(h.signIn.start(REQUEST, HASH)).rejects.toBeInstanceOf(UnsafeAuthorizeUrlError);
    expect(h.open).not.toHaveBeenCalled();
    expect(h.loopback.cancel).toHaveBeenCalledWith(LOOPBACK.flowToken);
  });

  it("on the web the tap goes out bare and the page goes to the provider", async () => {
    const web = harness(false);
    web.post.mockResolvedValue({ authorizeUrl: URL_A });
    await expect(web.signIn.start(REQUEST, HASH)).resolves.toBe("browser");
    expect(web.post).toHaveBeenCalledExactlyOnceWith(`/api/v1/connect/${REQUEST}/sign-in`, {
      body: { actionHash: HASH },
      schema: ConnectSignInAnswer,
    });
    expect(web.open).toHaveBeenCalledExactlyOnceWith(URL_A);
  });
});
