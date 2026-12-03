import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFakeModelServer, type FakeModelRequest } from "../../../../../infra/fake-model/server.mjs";
import { createWhisperHealth } from "./whisper-health";

/** 07.13.1.1.5 (D-02): the self-hosted engine is offered only while its `/health` answers; probed at most every 30 s. */

const seen: FakeModelRequest[] = [];
const server = createFakeModelServer({ onRequest: (r) => seen.push(r) });
let baseUrl = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
);

describe("createWhisperHealth", () => {
  it("reachable while /health answers; a second call within the TTL makes no new request", async () => {
    const fetchSpy = vi.fn(fetch);
    const health = createWhisperHealth({ url: baseUrl, fetch: fetchSpy });
    expect(await health.reachable()).toBe(true);
    expect(await health.reachable()).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(`${baseUrl}/health`);
  });

  it("probes again once the TTL has passed", async () => {
    const fetchSpy = vi.fn(fetch);
    const health = createWhisperHealth({ url: `${baseUrl}/`, fetch: fetchSpy, ttlMs: 0 });
    await health.reachable();
    await health.reachable();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(`${baseUrl}/health`);
  });

  it("a closed port is unreachable within 2 s", async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const started = Date.now();
    expect(await createWhisperHealth({ url: `http://127.0.0.1:${port}` }).reachable()).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("a server that never answers is unreachable at the deadline", async () => {
    const hang = createServer(() => {});
    await new Promise<void>((resolve) => hang.listen(0, "127.0.0.1", resolve));
    const port = (hang.address() as AddressInfo).port;
    try {
      const started = Date.now();
      const health = createWhisperHealth({ url: `http://127.0.0.1:${port}`, timeoutMs: 200 });
      expect(await health.reachable()).toBe(false);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      hang.closeAllConnections();
      await new Promise<void>((resolve) => hang.close(() => resolve()));
    }
  });

  it("a non-2xx answer is unreachable", async () => {
    const health = createWhisperHealth({
      url: "http://whisper.invalid:8000",
      fetch: vi.fn(async () => new Response("down", { status: 503 })),
    });
    expect(await health.reachable()).toBe(false);
  });

  it("no URL: unreachable without a request", async () => {
    const fetchSpy = vi.fn(fetch);
    expect(await createWhisperHealth({ url: null, fetch: fetchSpy }).reachable()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
