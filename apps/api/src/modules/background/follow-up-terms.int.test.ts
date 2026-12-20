import { randomUUID } from "node:crypto";
import { FollowUpList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms, registerFollowMailbox } from "../../testing-follow-ups";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground({ mail: true });
it("requires private owner consent per immutable revision and a still authorized source", async () => {
  const { s, personal, dm, cardId, feed } = f.get();
  const client = followClient(s.sam, personal);
  const terms = followTerms({ kind: "board", id: cardId });
  const draft = await client.create(terms);
  expect(draft).toMatchObject({
    version: 1,
    revision: 1,
    status: "draft",
    source: terms.source,
    sourceLink: { kind: "message", messageId: cardId, conversationKind: "channel", threadRootId: null },
    sourceVersion: "1",
  });
  expect(draft.nextReviewAt).toBeTruthy();
  expect(draft.nextReminderAt).not.toEqual(draft.nextReviewAt);
  const stored = (
    await s.su.query(
      "select conversation_id,next_review_at,next_reminder_at from app.follow_ups where id=$1",
      [draft.id],
    )
  ).rows[0];
  expect(stored).toEqual({ conversation_id: dm, next_review_at: null, next_reminder_at: null });
  for (const who of [s.victor, s.eve, s.alex]) {
    expect((await who.request("GET", client.item(draft.id))).status).toBe(404);
    expect((await followClient(who, personal).decide(draft, "confirm")).status).toBe(404);
  }
  expect(
    (
      await s.sam.request("POST", client.path, {
        terms: { ...terms, actions: ["compare", "record", "remind"] },
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await s.sam.request("POST", client.path, {
        terms: followTerms({ kind: "webhook", id: feed.id }),
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(404);
  const requestId = randomUUID();
  const [first, repeat] = await Promise.all([
    client.apply(draft, "confirm", { requestId }),
    client.apply(draft, "confirm", { requestId }),
  ]);
  expect(first).toEqual(repeat);
  expect(first).toMatchObject({ status: "active", version: 2, revision: 1 });
  const replaced = await client.edit(first, { ...terms, reminderDays: 14 });
  expect(replaced).toMatchObject({ revision: 2, version: 3, status: "draft" });
  expect(replaced.actionHash).not.toBe(draft.actionHash);
  expect((await client.decide(replaced, "confirm", { actionHash: draft.actionHash })).status).toBe(409);
  await ok(s.sam.request("DELETE", `/api/v1/messages/${cardId}`) as Promise<Res>);
  expect((await client.decide(replaced, "confirm")).status).toBe(409);
  const hidden = await client.detail(draft.id);
  expect(hidden).toMatchObject({ source: null, sourceLabel: null, sourceVersion: null, sourceLink: null });
  expect(JSON.stringify(hidden)).not.toContain(cardId);
});
it("accepts authorized webhook and mail feeds only after verification and paginates distinct agreements", async () => {
  const { s, feed } = f.get();
  const id = String(
    (await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Iris" }) as Promise<Res>)).agent
      .id,
  );
  const c = followClient(s.victor, id);
  const mailbox = await registerFollowMailbox(f.get());
  for (const source of [
    { kind: "mail", id: mailbox.id },
    { kind: "webhook", id: feed.id },
  ] as const) {
    const draft = await c.create(followTerms(source));
    const active = await c.apply(draft, "confirm");
    expect(active).toMatchObject({ status: "active", source });
    expect(JSON.stringify(active)).not.toMatch(/greenmail|secret|signature|password|INBOX/i);
  }
  const page = (after = "") => s.victor.request("GET", `${c.path}?limit=1${after}`) as Promise<Res>;
  const first = FollowUpList.parse(await ok(page()));
  const second = FollowUpList.parse(await ok(page(`&cursor=${first.nextCursor}`)));
  expect(second.nextCursor).toBeNull();
  expect(second.items[0]?.id).not.toEqual(first.items[0]?.id);
});
