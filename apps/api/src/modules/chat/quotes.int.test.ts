import { randomUUID } from "node:crypto";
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
it("binds a live source after dedup, without copying body, participants or mentions", async () => {
  const r = await quoteRoom(s);
  const fields = { threadRootId: r.source, quotedMessageId: r.source, clientMessageId: randomUUID() };
  const reply = await r.post(s.sam, "My reply", fields);
  expect(reply).toMatchObject({ body: "My reply", threadId: r.source, authorId: s.samId, mentions: [] });
  expect(
    (
      await s.su.query("select quoted_message_id,body from app.messages where client_message_id=$1", [
        fields.clientMessageId,
      ])
    ).rows,
  ).toEqual([{ quoted_message_id: r.source, body: "My reply" }]);
  for (const other of [
    { body: "Not that" },
    { quotedMessageId: reply.id },
    { threadRootId: undefined },
    { quotedMessageId: undefined },
  ])
    expect((await s.sam.request("POST", r.path, { body: "My reply", ...fields, ...other })).status).toBe(409);
  await ok(s.victor.request("DELETE", `/api/v1/messages/${r.source}`));
  expect((await r.post(s.sam, "My reply", fields)).id).toBe(reply.id);
  expect((await s.sam.request("POST", r.path, { body: "After", quotedMessageId: r.source })).status).toBe(
    404,
  );
});
it("refuses guessed, foreign, revoked, incomplete and different-chat ids identically", async () => {
  const r = await quoteRoom(s),
    other = await quoteRoom(s),
    foreign = await quoteRoom(s, true);
  await r.post(s.victor, "Own", { quotedMessageId: r.source });
  await foreign.post(s.eve, "Own", { quotedMessageId: foreign.source });
  // The whole response, headers included, except `date`: two probes may straddle a second.
  const probe = async (quotedMessageId: string) => {
    const res = await s.sam.request("POST", r.path, { body: "Probe", quotedMessageId });
    const headers = Object.fromEntries([...res.headers].filter(([name]) => name !== "date"));
    return { status: res.status, body: res.body, headers };
  };
  const missing = await probe(randomUUID());
  expect(missing.status).toBe(404);
  for (const id of [other.source, foreign.source]) expect(await probe(id)).toEqual(missing);
  for (const state of ["failed", "streaming"]) {
    await s.su.query("update app.messages set status=$1 where id=$2", [state, r.source]);
    expect(await probe(r.source)).toEqual(missing);
  }
  await r.revoke();
  expect([403, 404]).toContain((await probe(r.source)).status);
  expect(
    (
      await s.su.query("select count(*)::int n from app.messages where conversation_id=$1 and body='Probe'", [
        r.id,
      ])
    ).rows[0].n,
  ).toBe(0);
});
