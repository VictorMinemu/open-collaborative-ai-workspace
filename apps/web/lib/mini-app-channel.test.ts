import { miniAppSample } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { createMiniAppChannel } from "./mini-app-channel";

afterEach(() => vi.useRealTimers());
function setup(live = false) {
  vi.useFakeTimers();
  const snapshot = miniAppSample(0);
  const correlation = snapshot.scope.appId;
  const source = {} as Window;
  const stop = vi.fn(),
    call = vi.fn(async () => ({ kind: "page" as const, rows: [] }));
  const port = {
    postMessage: vi.fn(),
    start: vi.fn(),
    close: vi.fn(),
    onmessage: null,
  } as unknown as MessagePort;
  const channel = createMiniAppChannel({
    correlation,
    theme: "light",
    mode: live ? "live" : "sample",
    snapshot,
    source: () => source,
    closed: stop,
    dispatch: call,
  });
  const hello = { origin: "null", source, ports: [port], data: { abi: 1, correlation, kind: "hello" } };
  const request = {
    kind: "request",
    abi: 1,
    correlation,
    scope: snapshot.scope,
    seq: 1,
    call: { op: "ocw.db.query", alias: "visits", query: {} },
  };
  const send = (data: unknown, ports: MessagePort[] = []) =>
    port.onmessage?.(new MessageEvent("message", { data, ports }));
  return { channel, port, hello, stop, request, send, call };
}

it.each([true, false])(
  "sends the first projection only after both greeting and load (load first %s)",
  (first) => {
    const { channel, port, hello, stop } = setup();
    channel.greet({ ...hello, source: {} as Window });
    if (first) channel.loaded();
    else channel.greet(hello);
    expect(port.postMessage).not.toHaveBeenCalled();
    if (first) channel.greet(hello);
    else channel.loaded();
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: "init", mode: "sample" }));
    channel.loaded();
    expect(stop).toHaveBeenCalledWith("failed");
    expect(port.close).toHaveBeenCalled();
  },
);
it("retires the generation on timeout, duplicate greeting, malformed or unexpected transfer", () => {
  const timeout = setup();
  vi.advanceTimersByTime(5001);
  expect(timeout.stop).toHaveBeenCalledWith("failed");
  for (const patch of [
    { origin: "https://wrong.test" },
    { ports: [] },
    { data: { abi: 1, kind: "hello", userId: "override" } },
  ]) {
    const { channel, hello, stop } = setup();
    channel.greet({ ...hello, ...patch });
    expect(stop).toHaveBeenCalledWith("failed");
  }
  const extra = setup();
  extra.channel.greet({ ...extra.hello, ports: [extra.port, extra.port] });
  expect(extra.stop).toHaveBeenCalledWith("failed");
  const twice = setup();
  twice.channel.greet(twice.hello);
  twice.channel.greet(twice.hello);
  expect(twice.stop).toHaveBeenCalledWith("failed");
});
it("never sends a sample operation, resumes a closed port or releases a late response", async () => {
  const sample = setup();
  sample.channel.greet(sample.hello);
  sample.channel.loaded();
  sample.send(sample.request);
  expect(sample.stop).toHaveBeenCalledWith("failed");
  expect(sample.call).not.toHaveBeenCalled();
  const live = setup(true);
  live.channel.greet(live.hello);
  live.channel.loaded();
  live.send(live.request);
  expect(live.call).toHaveBeenCalledOnce();
  live.send(live.request);
  expect(live.stop).toHaveBeenCalledWith("failed");
  await Promise.resolve();
  expect(live.port.postMessage).toHaveBeenCalledTimes(1);
});

it("requires the live session identity, sequence, reviewed operation and bounded message before dispatch", async () => {
  const template = setup(true);
  const { request } = template;
  template.channel.close();
  for (const data of [
    { ...request, correlation: crypto.randomUUID() },
    { ...request, abi: 2 },
    { ...request, scope: { ...request.scope, generation: request.scope.generation + 1 } },
    { ...request, actorId: crypto.randomUUID() },
    { ...request, seq: "1" },
    { ...request, seq: 2 },
    { ...request, call: { op: "ocw.db.export", alias: "visits" } },
    { ...request, call: { op: "ocw.db.query", alias: "private", query: {} } },
    {
      ...request,
      call: { ...request.call, query: { where: [{ field: "site", op: "eq", value: "x".repeat(65536) }] } },
    },
  ]) {
    const live = setup(true);
    live.channel.greet(live.hello);
    live.channel.loaded();
    await live.send(data);
    expect(live.stop).toHaveBeenCalledWith("failed");
    expect(live.call).not.toHaveBeenCalled();
    expect(live.port.close).toHaveBeenCalledOnce();
  }
});

it("does not release an init if a matching greeting arrives after timeout", () => {
  const late = setup(true);
  late.channel.loaded();
  vi.advanceTimersByTime(5001);
  late.channel.greet(late.hello);
  expect(late.call).not.toHaveBeenCalled();
  expect(late.port.postMessage).not.toHaveBeenCalled();
  expect(late.port.close).toHaveBeenCalled();
});
