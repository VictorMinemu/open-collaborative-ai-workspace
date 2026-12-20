import { expect, it, vi } from "vitest";
import { bridgeTransport, type NativeBridge, physicalScope } from "./bridge";
import type { FirstPartyCall } from "./identity";

const origin = "https://127.0.0.1:6978";
const env = { platform: "ios", origin, environment: "sandbox", appId: "dev.ocw.mobile.synthetic" } as const;
const settings = { appId: env.appId, origin };
const call: FirstPartyCall = {
  method: "GET",
  url: origin + "/api/auth/get-session",
  cookies: true,
  headers: { origin, accept: "application/json", "cache-control": "no-store", "x-ocw-client": "mobile" },
};
const signal = new AbortController().signal;
function setup() {
  const host = {
    ...settings,
    send: vi.fn<NativeBridge["send"]>(async () => ({ status: 200, body: '{"ok":true}' })),
    cancel: vi.fn(),
    discard: vi.fn(async () => {}),
    generation: vi.fn(),
    insets: vi.fn(),
    reveal: vi.fn(),
  } satisfies NativeBridge;
  return { host, client: bridgeTransport(env, host) };
}
it("requires an exact match to the installed app ID, compiled network origin and platform", () => {
  expect(physicalScope("ios", "sandbox", origin, settings)).toEqual({ screen: "signed-out", workspace: env });
  for (const mismatch of [
    { appId: "dev.ocw.mobile", origin },
    { appId: settings.appId, origin: "https://other.invalid" },
  ]) {
    expect(physicalScope("ios", "sandbox", origin, mismatch)).toEqual({ screen: "configuration" });
  }
  expect(physicalScope("web", "sandbox", origin, settings)).toEqual({ screen: "configuration" });
});
it("accepts only the session's own origin, path class, cookie mode and small JSON request", async () => {
  const { client, host } = setup();
  expect(await client.exchange(call, signal)).toEqual({ status: 200, url: call.url, body: { ok: true } });
  for (const patch of [
    { url: "https://other.invalid/api/auth/get-session" },
    { url: origin + "/api/auth/../v1/me" },
    { url: call.url + "#unsafe" },
    { url: origin + "/api/auth/other" },
    { url: origin + "/api/v1/me" },
    { cookies: false },
    { headers: { ...call.headers, authorization: "Bearer private" } },
    { headers: { ...call.headers, cookie: "raw" } },
    { headers: { ...call.headers, origin: "https://other.invalid" } },
    { method: "POST" as const, body: { value: "a".repeat(100000) } },
  ])
    await expect(client.exchange({ ...call, ...patch }, signal)).rejects.toMatchObject({ code: "invalid" });
  expect(host.send).toHaveBeenCalledOnce();
});
it("drops redirects and malformed bodies, ignores untrusted error text and invalidates all outstanding operations on discard", async () => {
  const { client, host } = setup();
  host.send.mockResolvedValueOnce({ status: 302, body: "" });
  await expect(client.exchange(call, signal)).rejects.toMatchObject({ code: "invalid" });
  host.send.mockResolvedValueOnce({ status: 200, body: "not JSON" });
  await expect(client.exchange(call, signal)).rejects.toMatchObject({ code: "invalid" });
  host.send.mockResolvedValueOnce({ status: 404, body: "private value" });
  expect(await client.exchange(call, signal)).toEqual({ status: 404, url: call.url, body: null });
  const reply = Promise.withResolvers<{ status: number; body: string }>();
  host.send.mockReturnValueOnce(reply.promise);
  const stale = client.exchange(call, signal);
  await client.discard();
  reply.resolve({ status: 200, body: "{}" });
  await expect(stale).rejects.toMatchObject({ code: "cancelled" });
  expect(host.discard).toHaveBeenCalledOnce();
});
it("rejects malformed native envelopes immediately without cancelling an already completed request", async () => {
  const { client, host } = setup();
  vi.useFakeTimers();
  try {
    for (const response of [
      { status: 200, body: "{}", headers: {} },
      null,
      undefined,
      { status: 200 },
      { status: 200, body: null },
      { status: 199, body: "{}" },
      { status: 600, body: "{}" },
      { status: 200.5, body: "{}" },
      { status: "200", body: "{}" },
      { status: 200, body: `${" ".repeat(4 * 1024 * 1024)}0` },
    ]) {
      host.send.mockResolvedValueOnce(response);
      await expect(client.exchange(call, signal)).rejects.toMatchObject({ code: "invalid" });
      expect(vi.getTimerCount()).toBe(0);
    }
    await client.discard();
    expect(host.cancel).not.toHaveBeenCalled();
    expect(host.discard).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("cancels an in-flight native request exactly once and rejects stalled native replies at the JS boundary", async () => {
  const { client, host } = setup();
  const controller = new AbortController();
  const late = Promise.withResolvers<{ status: number; body: string }>();
  host.send.mockReturnValueOnce(late.promise);
  const pending = client.exchange(call, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  expect(host.cancel).toHaveBeenCalledOnce();
  late.resolve({ status: 200, body: "{}" });
  vi.useFakeTimers();
  try {
    host.send.mockReturnValueOnce(new Promise(() => {}));
    const outcome = expect(client.exchange(call, signal)).rejects.toMatchObject({ code: "offline" });
    await vi.advanceTimersByTimeAsync(30000);
    await outcome;
    expect(host.cancel).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("never reuses in-flight IDs across clients or cancels a native operation it failed to acquire", async () => {
  const { host, client } = setup();
  const pending = Promise.withResolvers<{ status: number; body: string }>();
  host.send.mockReturnValueOnce(pending.promise);
  const first = client.exchange(call, signal);
  const other = bridgeTransport(env, host);
  host.send.mockRejectedValueOnce(new Error("Occupied"));
  await expect(other.exchange(call, signal)).rejects.toMatchObject({ code: "offline" });
  host.send.mockImplementationOnce(() => {
    throw Error("Rejected before enqueue");
  });
  await expect(other.exchange(call, signal)).rejects.toMatchObject({ code: "offline" });
  const ids = host.send.mock.calls.map(([id]) => id);
  expect(ids.every((id) => Number.isInteger(id) && id > 0 && id <= 2147483647)).toBe(true);
  expect(new Set(ids).size).toBe(3);
  expect(host.cancel).not.toHaveBeenCalled();
  pending.resolve({ status: 200, body: "{}" });
  await expect(first).resolves.toMatchObject({ status: 200, body: {} });
});
