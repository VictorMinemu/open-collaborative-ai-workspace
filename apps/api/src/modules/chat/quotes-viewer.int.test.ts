import { type Message, QUOTE_GRAPHEMES } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { quoteRoom } from "./testing-quotes";

let s: SandboxStack;
beforeAll(async () => {
  s = await startSandboxStack();
});
afterAll(async () => {
  await s?.stop();
});
it("projects current source and author on echo, surrounding, normal and replay pages at one depth", async () => {
  const r = await quoteRoom(s);
  const reply = await r.post(s.sam, "first", { quotedMessageId: r.source });
  const expected = {
    state: "available",
    id: r.source,
    author: { id: s.victorId },
    excerpt: "Initial message",
    edited: false,
  };
  expect(reply.quote).toMatchObject(expected);
  const previewPath = `/api/v1/messages/${r.source}/quote-preview`;
  expect(await ok(s.sam.request("GET", previewPath))).toMatchObject(expected);
  const frame = await s.su.query(
    "select payload->'message' as message from app.stream_events where stream_id=$1 and seq=$2",
    [`conv:${r.id}`, reply.seq],
  );
  expect(frame.rows).toHaveLength(1);
  expect(frame.rows[0].message.hasQuote).toBe(true);
  for (const field of ["quote", "quotedMessageId"]) expect(frame.rows[0].message).not.toHaveProperty(field);
  expect(JSON.stringify(frame.rows)).not.toContain("Initial message");
  const next = await r.post(s.victor, "second", { quotedMessageId: reply.id });
  expect(next.quote).toMatchObject({ id: reply.id, excerpt: "first" });
  expect(next.quote).not.toHaveProperty("quote");
  const glyph = "👩‍🔬";
  await ok(
    s.victor.request("PATCH", `/api/v1/messages/${r.source}`, {
      body: `[Now](https://example.test/private) ${glyph.repeat(250)}`,
    }),
  );
  const read = async (suffix = "") =>
    ((await ok(s.sam.request("GET", r.path + suffix))).messages as Message[]).find((m) => m.id === reply.id);
  for (const suffix of ["", `?around=${reply.id}`, "?after=0"]) {
    const quote = (await read(suffix))?.quote;
    expect(quote).toMatchObject({ state: "available", edited: true, author: { id: s.victorId } });
    if (quote?.state !== "available") throw Error("preview absent");
    expect(quote.excerpt.startsWith("Now ")).toBe(true);
    expect(quote.excerpt.replace("Now ", "").replaceAll(glyph, "").replace("…", "")).toBe("");
    expect(
      [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(quote.excerpt)].length,
    ).toBeLessThanOrEqual(QUOTE_GRAPHEMES);
  }
  await ok(s.victor.request("DELETE", `/api/v1/messages/${r.source}`));
  expect((await read())?.quote).toEqual({ state: "unavailable" });
  expect(await ok(s.sam.request("GET", previewPath))).toEqual({ state: "unavailable" });
  await r.revoke();
  expect((await s.sam.request("GET", previewPath)).status).toBe(404);
  expect((await s.sam.request("GET", r.path)).status).toBe(404);
});
