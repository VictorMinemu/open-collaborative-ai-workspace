import { randomUUID } from "node:crypto";
import { PrivateTurn } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { privateTurn, readPrivateFrames } from "./incognito-stream";

vi.mock("./config", () => ({ getRuntimeConfig: () => ({ apiUrl: "https://ocw.test" }) }));
const generationId = randomUUID();
const encode = (value: unknown) => JSON.stringify(value) + "\n";
const start = encode({ type: "started", generationId });
const done = encode({ type: "done" });
const good = start + encode({ type: "delta", text: "🌱 <img src=x>" }) + done;
afterEach(() => vi.unstubAllGlobals());
it("accepts split UTF-8 across partial NDJSON and requires an explicit final event", async () => {
  const bytes = new TextEncoder().encode(good);
  const result: string[] = [];
  await readPrivateFrames(
    new Response(
      new ReadableStream({
        start(c) {
          for (const b of bytes) c.enqueue(Uint8Array.of(b));
          c.close();
        },
      }),
    ),
    (f) => {
      if (f.type === "delta") result.push(f.text);
    },
  );
  expect(result).toEqual(["🌱 <img src=x>"]);
  for (const source of [
    start,
    done,
    start + start + done,
    start + encode({ type: "delta", text: "x", html: "x" }) + done,
    good + start,
    start + encode({ type: "delta", text: "a".repeat(65537) }) + done,
  ]) {
    await expect(readPrivateFrames(new Response(source), () => {})).rejects.toThrow("Private connection");
  }
});
it("uses a credentialled no-store POST, no URL state, cache or replay", async () => {
  const send = vi.fn(
    async (_url: string, _options: RequestInit) =>
      new Response(good, {
        headers: { "content-type": "application/x-ndjson", "cache-control": "private, no-store" },
      }),
  );
  vi.stubGlobal("fetch", send);
  const data = PrivateTurn.parse({
    leaseId: randomUUID(),
    requestId: randomUUID(),
    dialogue: [{ role: "user", text: "sample" }],
  });
  await privateTurn(data, new AbortController().signal, () => {});
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toBe("https://ocw.test/api/v1/me/incognito/turn");
  expect(send.mock.calls[0]?.[1]).toMatchObject({
    method: "POST",
    body: JSON.stringify(data),
    cache: "no-store",
    credentials: "include",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
});
