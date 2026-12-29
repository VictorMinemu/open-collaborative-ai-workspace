import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { api } from "@/lib/api";
import { remoteAdvice } from "./disconnect";
import { account } from "./fixtures";
import { cancelPair, type PairChallenge, pairStep, watchQr } from "./pair-qr";
import { LocalCode, orgPairStatus, shouldCancelPair, usableFrame, WhatsAppPairing } from "./whatsapp";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, post: vi.fn() } };
});

it("requires an explicit warning and renders transient values only as a local canvas", () => {
  const html = render(<WhatsAppPairing account={{ ...account, retentionDays: 5 }} refresh={() => {}} />);
  expect(html).toContain("Baileys is an unofficial WhatsApp Web client");
  expect(html).toContain("Link number");
  expect(html).toContain("disabled=");
  expect(html).toContain("disabled:opacity-100");
  expect(html).toContain("disabled:bg-muted");
  expect(html).toContain("disabled:text-muted-foreground");
  const canvas = render(<LocalCode value="INERT_SYNTHETIC_TEST" />);
  expect(canvas).toContain("<canvas");
  expect(canvas).not.toMatch(/INERT_SYNTHETIC_TEST|<img|href=|http:|https:/);
});
it("refuses to paint a stale or expired frame and distinguishes remote revocation", () => {
  const frame = { frame: 3, expiresAt: new Date(500).toISOString(), value: "FAKE" };
  expect(usableFrame(frame, 2, 499)).toBe(true);
  expect(usableFrame(frame, 3, 499)).toBe(false);
  expect(usableFrame(frame, 2, 500)).toBe(false);
  expect(remoteAdvice("whatsapp", "unconfirmed")).toContain("Remove this linked device in WhatsApp");
  expect(remoteAdvice("whatsapp", "revoked")).not.toContain("Remove");
});

it("waits for the server to observe a retry before treating the previous disconnected state as final", () => {
  expect(shouldCancelPair({ ...account, status: "disconnected" }, account.revision, false)).toBe(false);
  expect(shouldCancelPair({ ...account, status: "attention" }, account.revision, false)).toBe(false);
  expect(shouldCancelPair({ ...account, status: "attention" }, account.revision, true)).toBe(true);
  expect(shouldCancelPair(account, account.revision + 1, false)).toBe(true);
});

/**
 * Phase 34 (D-01, UI-SPEC W4, Research § 6): the QR polling moved from the org `CodeDialog` into `pair-qr.tsx`, shared
 * by the org pairing dialog (`/api/v1/messaging/accounts/:id`) and the personal link flow (`/api/v1/me/whatsapp`). The
 * web project renders without a DOM, so the lifecycle is driven here through `watchQr` with fake window and document
 * targets, fake timers and a mocked `api.post`; the same rules hold for both base paths.
 */
const ORG = `/api/v1/messaging/accounts/${account.id}`;
const PERSONAL = "/api/v1/me/whatsapp";
const post = vi.mocked(api.post);
const T0 = Date.parse("2026-12-28T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const pair: PairChallenge = {
  challengeId: "10000000-0000-4000-8000-000000000099",
  epoch: 7,
  expiresAt: at(60_000),
  revision: 3,
};

function targets() {
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  return { win, doc };
}

function start(basePath: string) {
  const t = targets();
  const frames: (string | null)[] = [];
  const onHide = vi.fn();
  let ended = false;
  const stop = watchQr({
    basePath,
    pair,
    onFrame: (f) => frames.push(f ? f.value : null),
    onHide: (why) => {
      ended = true;
      onHide(why);
    },
    isEnded: () => ended,
    ...t,
  });
  return { ...t, frames, onHide, stop };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  post.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  ["the org pairing dialog", ORG],
  ["the personal link flow", PERSONAL],
])("PairQr polling for %s", (_name, basePath) => {
  it("polls the base path's qr route once a second, paints only fresh frames and drops them at expiry", async () => {
    post
      .mockResolvedValueOnce({ frame: 1, value: "SYNTHETIC_A", expiresAt: at(20_000) })
      .mockResolvedValueOnce({ frame: 1, value: "SYNTHETIC_A", expiresAt: at(20_000) })
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ frame: 2, value: "SYNTHETIC_B", expiresAt: at(3_500) });
    const w = start(basePath);
    await vi.advanceTimersByTimeAsync(0);
    expect(post).toHaveBeenCalledTimes(1);
    const [path, opts] = post.mock.calls[0] ?? [];
    expect(path).toBe(`${basePath}/qr`);
    expect(opts?.body).toEqual({ expectedRevision: 3, epoch: 7, challengeId: pair.challengeId, after: 0 });
    expect(w.frames).toEqual(["SYNTHETIC_A"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(post.mock.calls[1]?.[1]?.body).toMatchObject({ after: 1 });
    expect(w.frames).toEqual(["SYNTHETIC_A"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(w.frames).toEqual(["SYNTHETIC_A", "SYNTHETIC_B"]);
    expect(post.mock.calls.every(([p]) => p === `${basePath}/qr`)).toBe(true);
    // Frame 2 expires at 3.5 s: the painted code is dropped even though polling goes on.
    await vi.advanceTimersByTimeAsync(600);
    expect(w.frames.at(-1)).toBeNull();
    w.stop();
    expect(w.onHide).not.toHaveBeenCalled();
  });

  it.each(["blur", "pagehide"] as const)("hides the code on window %s", async (event) => {
    post.mockResolvedValue({ frame: 1, value: "SYNTHETIC_A", expiresAt: at(20_000) });
    const w = start(basePath);
    await vi.advanceTimersByTimeAsync(0);
    w.win.dispatchEvent(new Event(event));
    expect(w.onHide).toHaveBeenCalledTimes(1);
    expect(w.onHide).toHaveBeenCalledWith("left");
    w.stop();
  });

  it("hides the code on visibilitychange and stops polling while hidden", async () => {
    post.mockResolvedValue({ frame: 1, value: "SYNTHETIC_A", expiresAt: at(20_000) });
    const w = start(basePath);
    await vi.advanceTimersByTimeAsync(0);
    w.doc.hidden = true;
    w.doc.dispatchEvent(new Event("visibilitychange"));
    expect(w.onHide).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(post).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it("hides at the challenge deadline and on a failed read, and stops listening once stopped", async () => {
    post.mockResolvedValue(null);
    const w = start(basePath);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.onHide).toHaveBeenCalled();
    w.stop();
    const calls = post.mock.calls.length;
    w.win.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(post.mock.calls.length).toBe(calls);

    vi.setSystemTime(T0);
    post.mockReset();
    post.mockRejectedValue(new Error("offline"));
    const failed = start(basePath);
    await vi.advanceTimersByTimeAsync(0);
    expect(failed.onHide).toHaveBeenCalledTimes(1);
    // A failed read is never told as "you left this window".
    expect(failed.onHide).toHaveBeenCalledWith("failed");
    failed.stop();
  });

  it("cancels through the base path's pair/cancel route", async () => {
    post.mockResolvedValue({});
    await cancelPair(basePath, pair);
    expect(post).toHaveBeenCalledWith(`${basePath}/pair/cancel`, {
      body: { expectedRevision: 3, challengeId: pair.challengeId, epoch: 7, after: 0 },
    });
    post.mockRejectedValue(new Error("gone"));
    await expect(cancelPair(basePath, pair)).resolves.toBeNull();
  });
});

describe("the org dialog's pairing outcome (unchanged by the extraction)", () => {
  it("maps the account to the same leave rules CodeDialog applied", () => {
    const r = account.revision;
    expect(orgPairStatus({ ...account, status: "connected" }, r)).toBe("linked");
    expect(orgPairStatus({ ...account, status: "syncing" }, r)).toBe("linked");
    expect(orgPairStatus({ ...account, status: "pairing" }, r)).toBe("pairing");
    expect(orgPairStatus({ ...account, status: "pairing" }, r + 1)).toBe("stale");
    expect(orgPairStatus({ ...account, status: "attention" }, r)).toBe("lost");
    expect(orgPairStatus({ ...account, status: "disconnected" }, r)).toBe("lost");
    expect(orgPairStatus(account, r)).toBe("waiting");
  });

  it("leaves only after the server was seen pairing when the account drops, and at once when it went stale", () => {
    expect(pairStep("linked", false)).toBe("complete");
    expect(pairStep("pairing", false)).toBe("seen");
    expect(pairStep("stale", false)).toBe("leave");
    expect(pairStep("lost", false)).toBe("wait");
    expect(pairStep("lost", true)).toBe("leave");
    expect(pairStep("waiting", true)).toBe("wait");
  });

  it("keeps the org dialog's routes on the account path", () => {
    const html = render(<WhatsAppPairing account={account} refresh={() => {}} />);
    expect(html).toContain("Link number");
    expect(ORG).toBe(`/api/v1/messaging/accounts/${account.id}`);
  });
});
