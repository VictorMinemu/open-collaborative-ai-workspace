import { randomUUID } from "node:crypto";
import {
  type MiniAppMount,
  type MiniAppRequest,
  type MiniAppRpc,
  miniAppSample,
  sampleVisit,
} from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import { createMiniAppDispatch } from "./mini-app-dispatch";

function setup() {
  const snapshot = miniAppSample(0);
  const mount: MiniAppMount = {
    snapshot,
    mountId: randomUUID(),
    scope: snapshot.scope,
    handle: "q".repeat(43),
    expiresAt: new Date(Date.now() + 290000).toISOString(),
    lastSeq: 0,
  };
  const correlation = randomUUID();
  const life = new AbortController();
  const message: MiniAppRequest = {
    abi: 1,
    kind: "request",
    seq: 1,
    correlation,
    scope: mount.scope,
    call: { alias: "visits", op: "ocw.db.query", query: {} },
  };
  const answer = (input: MiniAppRpc) => ({
    mountId: input.mountId,
    scope: input.scope,
    seq: input.seq,
    alias: input.call.alias,
    op: input.call.op,
    result: { kind: "page", rows: [] },
  });
  const send = vi.fn<(input: MiniAppRpc, signal: AbortSignal) => Promise<unknown>>(async (x) => answer(x));
  const confirm = vi.fn(async () => true),
    failed = vi.fn(),
    retry = vi.fn(async () => false);
  const dispatch = createMiniAppDispatch({
    mount,
    signal: life.signal,
    confirm,
    send,
    failed,
    retry,
    recover: async () => 1,
    authorised: () => !life.signal.aborted,
  });
  const call = (data: MiniAppRequest = message) => dispatch(data, life.signal);
  return { send, message, life, call, mount, answer, confirm, failed, retry };
}

it("maps a frame request to its own host context and rejects unrelated envelopes", async () => {
  const a = setup(),
    b = setup();
  await expect(a.call()).resolves.toEqual({ kind: "page", rows: [] });
  const rpc = a.send.mock.calls[0]![0];
  expect(rpc).toMatchObject({
    mountId: a.mount.mountId,
    handle: a.mount.handle,
    seq: 1,
    call: a.message.call,
  });
  expect(rpc).not.toHaveProperty("correlation");
  expect(b.send).not.toHaveBeenCalled();
  for (const patch of [
    { mountId: b.mount.mountId },
    { op: "ocw.db.get" },
    { alias: "notes" },
    { seq: 2 },
    { scope: { ...a.mount.scope, generation: 10 } },
    { result: { kind: "saved", id: randomUUID(), version: 3 } },
    {
      result: { kind: "page", rows: [{ ...a.mount.snapshot.pages.visits!.rows[0], values: { hidden: 1 } }] },
    },
  ]) {
    const bad = setup();
    bad.send.mockImplementationOnce(async (x) => ({ ...bad.answer(x), ...patch }));
    await expect(bad.call()).rejects.toThrow();
    expect(bad.failed).toHaveBeenCalledOnce();
  }
});

it("never transports a diagnostic, hidden field, shifted release, repeated or skipped request", async () => {
  const { message } = setup();
  for (const patch of [
    { seq: 2 },
    { scope: { ...message.scope, digest: "f".repeat(64) } },
    { call: { op: "ocw.db.query", alias: "visits", query: { where: [{ field: "hidden", op: "missing" }] } } },
    { call: { op: "ocw.db.create", alias: "visits", values: { site: "z".repeat(66000) } } },
    { kind: "diagnostic" },
    { actorId: randomUUID() },
  ]) {
    const d = setup();
    await expect(d.call({ ...message, ...patch } as MiniAppRequest)).rejects.toThrow();
    expect(d.send).not.toHaveBeenCalled();
  }
  const d = setup();
  await d.call();
  await expect(d.call()).rejects.toThrow();
  expect(d.send).toHaveBeenCalledOnce();
});

it("serializes RPC sequence, skips cancelled writes and never forwards an unconfirmed change", async () => {
  const d = setup();
  const change: MiniAppRequest = {
    ...d.message,
    call: { op: "ocw.db.create", alias: "visits", values: sampleVisit },
  };
  d.confirm.mockResolvedValueOnce(false);
  expect(await d.call(change)).toEqual({ kind: "error", code: "cancelled" });
  expect(d.send).not.toHaveBeenCalled();
  const saved = { kind: "saved", id: randomUUID(), version: 1 };
  d.send.mockImplementationOnce(async (x) => ({ ...d.answer(x), result: saved }));
  await expect(d.call({ ...change, seq: 2 })).resolves.toEqual(saved);
  expect(d.confirm).toHaveBeenCalledTimes(2);
  expect(d.send.mock.calls[0]![0]).toMatchObject({
    seq: 1,
    confirmation: { id: expect.any(String), issuedAt: expect.any(String) },
  });
});

it("refuses a fifth in-flight call and drops held results on teardown", async () => {
  const d = setup();
  let finish!: () => void;
  d.send.mockImplementationOnce(
    (x) =>
      new Promise((r) => {
        finish = () => r(d.answer(x));
      }),
  );
  const work = [1, 2, 3, 4].map((seq) => d.call({ ...d.message, seq }));
  const results = Promise.allSettled(work);
  await vi.waitFor(() => expect(d.send).toHaveBeenCalledOnce());
  await expect(d.call({ ...d.message, seq: 5 })).rejects.toThrow();
  d.life.abort();
  finish();
  expect((await results).every((res) => res.status === "rejected")).toBe(true);
  expect(d.send).toHaveBeenCalledOnce();
});

it("offers an intentional receipt replay only for uncertain delivery and preserves the exact confirmation", async () => {
  const d = setup();
  d.send.mockRejectedValueOnce(new ApiRequestError(0, "network", "Offline"));
  d.retry.mockResolvedValueOnce(true);
  const saved = { kind: "saved", id: randomUUID(), version: 1 };
  d.send.mockImplementationOnce(async (x) => ({ ...d.answer(x), result: saved }));
  const change: MiniAppRequest = {
    ...d.message,
    call: { op: "ocw.db.create", alias: "visits", values: sampleVisit },
  };
  expect(await d.call(change)).toEqual(saved);
  expect(d.retry).toHaveBeenCalledOnce();
  expect(d.send).toHaveBeenCalledTimes(2);
  expect(d.send.mock.calls[1]![0]).toEqual({ ...d.send.mock.calls[0]![0], seq: 2 });
  const bad = setup();
  bad.send.mockRejectedValueOnce(new ApiRequestError(404, "denied", "Not found"));
  await expect(bad.call(change)).rejects.toThrow();
  expect(bad.retry).not.toHaveBeenCalled();
  expect(bad.send).toHaveBeenCalledOnce();
});
