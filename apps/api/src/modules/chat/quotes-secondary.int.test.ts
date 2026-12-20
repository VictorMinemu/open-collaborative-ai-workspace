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
it("pins, saved and thread views resolve identical single-level previews, snippets contain only matched text", async () => {
  const r = await quoteRoom(s);
  const root = await r.post(s.sam, "thread");
  const reply = await r.post(s.sam, "QuotableReply", { quotedMessageId: r.source, threadRootId: root.id });
  const pinPath = `${r.root}/pins`;
  await ok(s.sam.request("PUT", `${pinPath}/${reply.id}`));
  await ok(s.sam.request("PUT", `/api/v1/messages/${reply.id}/save`));
  const read = (path: string) => ok(s.sam.request("GET", path));
  await ok(s.victor.request("PATCH", `/api/v1/messages/${r.source}`, { body: "UpdatedSource" }));
  for (const deleted of [false, true]) {
    if (deleted) await ok(s.victor.request("DELETE", `/api/v1/messages/${r.source}`));
    for (const path of [pinPath, "/api/v1/saved", `/api/v1/messages/${root.id}/thread`, "/api/v1/threads"]) {
      const view = JSON.stringify(await read(path));
      expect(view, path).toContain("QuotableReply");
      expect(view, path).toContain(deleted ? '"quote":{"state":"unavailable"}' : "UpdatedSource");
      expect(view, path).not.toContain("Initial message");
    }
    const search = JSON.stringify(await read("/api/v1/search/messages?q=QuotableReply"));
    expect(search).not.toContain("UpdatedSource");
  }
  await r.revoke();
  expect(JSON.stringify(await read("/api/v1/saved"))).not.toContain("QuotableReply");
  expect((await s.sam.request("GET", pinPath)).status).toBe(404);
});

it("accepts the hundredth quoted pin only once, enforces the cap and preserves the pinner and moderator rule", async () => {
  const r = await quoteRoom(s);
  const pin = await r.post(s.sam, "Review this reply", { quotedMessageId: r.source });
  const extra = await r.post(s.sam, "A second reply", { quotedMessageId: r.source });
  await ok(s.victor.request("POST", "/api/v1/channels/" + r.id + "/members", { kind: "user", id: s.alexId }));
  const seeded = await s.su.query(
    `with m as (
      insert into app.messages (organization_id,conversation_id,seq,author_kind,author_id,body,mentions)
      select $1,$2,1000 + i,'user',$3,'Seed ' || i,'[]'::jsonb from generate_series(1,99) i returning id)
      insert into app.message_pins (organization_id,conversation_id,message_id,pinned_by)
      select $1,$2,id,$3 from m`,
    [s.orgA, r.id, s.victorId],
  );
  expect(seeded.rowCount).toBe(99);
  const path = r.root + "/pins/";
  await ok(s.sam.request("PUT", path + pin.id));
  await ok(s.sam.request("PUT", path + pin.id));
  const full = await s.sam.request("PUT", path + extra.id);
  expect(full.status).toBe(409);
  expect(full.body).toMatchObject({ error: { code: "too_many_pins" } });
  expect((await s.alex.request("DELETE", path + pin.id)).status).toBe(403);
  expect((await s.eve.request("GET", r.root + "/pins")).status).toBe(404);
  const audit = await s.su.query(
    "select count(*)::int n from app.audit_events where action='message.pinned' and resource_id=$1",
    [pin.id],
  );
  expect(audit.rows).toEqual([{ n: 1 }]);
  await ok(s.victor.request("DELETE", path + pin.id));
  await ok(s.sam.request("PUT", path + extra.id));
  await ok(s.sam.request("DELETE", path + extra.id));
});
