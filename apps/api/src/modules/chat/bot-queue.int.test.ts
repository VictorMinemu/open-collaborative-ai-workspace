import { BOT_QUEUE_FULL_TEXT, MessagePage } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok, type Res } from "../../testing-sandbox";

let s: BotChatStack;
beforeAll(async () => {
  s = await startBotChatStack();
}, 180_000);
afterAll(async () => {
  await s?.stop();
});
describe("private bot queue", () => {
  it("persists pending posts, drains once as the author and hides all unsent text from history", async () => {
    const { id, event } = await s.open();
    const a = await s.post(id, "A");
    const b = await s.post(id, "B");
    const c = await s.post(id, "C");
    expect(await s.mentions(a.id)).toEqual([]);
    expect(await s.queue(id)).toMatchObject({
      running: true,
      steerable: false,
      runningEventId: event.eventId,
      items: [
        { messageId: a.id, state: "queued", position: 1 },
        { messageId: b.id, position: 2 },
        { messageId: c.id, position: 3 },
      ],
    });
    const answer = await s.reply(event, "the first answer");
    await Promise.all([s.done(event), s.done(event)]);
    const turn = await s.mention(a.id);
    expect(turn.message.author.id).toBe(s.samId);
    expect(turn.threadHistory.map((m) => m.text)).toEqual(["first question", "the first answer"]);
    const read = async () =>
      MessagePage.parse(await ok(s.sam.request("GET", `${s.path(id)}/messages`) as Promise<Res>)).messages;
    const page = await read();
    expect(page.find((m) => m.id === a.id)).toMatchObject({
      shownAfterSeq: page.find((m) => m.id === answer.messageId)?.seq,
      botQueue: { state: "dispatched" },
    });
    expect(page.find((m) => m.id === b.id)?.botQueue).toMatchObject({ state: "queued", position: 1 });
    await ok(s.act(id, c.id, "remove"));
    await s.reply(turn, "answer A");
    await s.done(turn);
    expect((await s.mention(b.id)).threadHistory.map((m) => m.text)).toEqual([
      "first question",
      "the first answer",
      "A",
      "answer A",
    ]);
    expect(await s.mentions(c.id)).toEqual([]);
    expect((await read()).find((m) => m.id === c.id)?.botQueue?.state).toBe("removed");
    const pings = await s.su.query(
      "select stream_id,payload from app.stream_events where type='bot_chat_queue.changed' and payload->>'conversationId'=$1",
      [id],
    );
    expect(pings.rows.length).toBeGreaterThan(2);
    for (const row of pings.rows)
      expect(row).toEqual({ stream_id: `user:${s.samId}`, payload: { conversationId: id } });
  });
  it("serializes simultaneous idle posts to team bots and drains on Stop", async () => {
    const id = s.samDm;
    const posts = await Promise.all([s.post(id, "one"), s.post(id, "two")]);
    const view = await s.queue(id);
    expect(view.items).toHaveLength(1);
    expect((await Promise.all(posts.map((m) => s.mentions(m.id)))).flat()).toHaveLength(1);
    await ok(s.sam.request("POST", `/api/v1/agent-turns/${view.runningEventId}/stop`, {}) as Promise<Res>);
    expect((await s.mention(view.items[0]!.messageId)).agent.id).toBe(s.scoutId);
  });
  it("delivers a message that arrives just as the running turn ends, without waiting for the sweep", async () => {
    const { id } = await s.open();
    // The turn ends, and its own drain is over, while the message that saw it running is still being stored.
    await s.su.query(`
      create function app.test_turn_ends() returns trigger language plpgsql security definer as $$
      begin
        update app.agent_turns set done_at = now() where conversation_id = new.conversation_id and done_at is null;
        return null;
      end $$;
      create trigger test_turn_ends after insert on app.bot_chat_queue
        for each row execute function app.test_turn_ends()`);
    try {
      const late = await s.post(id, "just in time");
      await vi.waitFor(async () => expect(await s.mentions(late.id)).toHaveLength(1), 5_000);
    } finally {
      await s.su.query("drop function app.test_turn_ends() cascade");
    }
  });
  it("counts a queued turn at dispatch, never for a removed prompt", async () => {
    const { id, event } = await s.open();
    const usage = async () =>
      Number(
        (
          await s.su.query(
            "select coalesce(sum(turns),0) as turns from app.agent_usage_daily where agent_id=$1",
            [s.botId],
          )
        ).rows[0].turns,
      );
    const initial = await usage();
    const a = await s.post(id, "next answer");
    const b = await s.post(id, "discard this");
    expect(await usage()).toBe(initial);
    await ok(s.act(id, b.id, "remove"));
    await s.done(event);
    const delivered = await s.mention(a.id);
    expect(await usage()).toBe(initial + 1);
    await s.done(delivered);
    expect(await usage()).toBe(initial + 1);
    expect(await s.mentions(b.id)).toHaveLength(0);
  });
  it("the author cannot change what the agent will read while queued", async () => {
    const { id } = await s.open();
    const waiting = await s.post(id, "original");
    const res = await s.sam.request("PATCH", `/api/v1/messages/${waiting.id}`, { body: "altered" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "message_queued" } });
    expect((await s.sam.request("DELETE", `/api/v1/messages/${waiting.id}`)).status).toBe(409);
    expect((await s.queue(id)).items[0]?.state).toBe("queued");
    await ok(s.act(id, waiting.id, "remove"));
    expect((await s.sam.request("DELETE", `/api/v1/messages/${waiting.id}`)).status).toBe(200);
  });
  it("closes gaps, runs the chosen message first and rejects stale actions", async () => {
    const { id, event } = await s.open();
    const a = await s.post(id, "A"),
      b = await s.post(id, "B"),
      c = await s.post(id, "C");
    await ok(s.act(id, c.id, "run-next"));
    await ok(s.act(id, a.id, "remove"));
    expect(
      (await s.queue(id)).items.filter((i) => i.state === "queued").map((i) => [i.messageId, i.position]),
    ).toEqual([
      [c.id, 1],
      [b.id, 2],
    ]);
    expect((await s.act(id, a.id, "remove")).status).toBe(409);
    await s.done(event);
    expect((await s.mention(c.id)).threadHistory.map((m) => m.text)).toEqual(["first question"]);
    expect((await s.act(id, c.id, "remove")).status).toBe(409);
  });
  it("keeps Run next order in both the transcript and model history across silent turns", async () => {
    const { id, event } = await s.open();
    const a = await s.post(id, "A");
    const b = await s.post(id, "B");
    const c = await s.post(id, "C");
    const d = await s.post(id, "D");
    await ok(s.act(id, c.id, "run-next"));
    await s.done(event);
    for (const msg of [c, a, b]) await s.done(await s.mention(msg.id));
    expect((await s.mention(d.id)).threadHistory.map((m) => m.text)).toEqual([
      "first question",
      "C",
      "A",
      "B",
    ]);
    const page = MessagePage.parse(await ok(s.sam.request("GET", `${s.path(id)}/messages`) as Promise<Res>));
    const delivered = [c, a, b, d].map((msg) => page.messages.find((m) => m.id === msg.id));
    expect(delivered.map((msg) => msg?.botQueue?.position)).toEqual([1, 2, 3, 4]);
  });
  it("collapses non-owner, admin, other tenant and non-bot requests to 404", async () => {
    const { id } = await s.open();
    const a = await s.post(id, "private");
    const url = `${s.path(id)}/bot-queue`;
    for (const client of [s.alex, s.victor, s.eve]) {
      expect((await client.request("GET", url)).status).toBe(404);
      for (const action of ["remove", "run-next", "steer"])
        expect((await client.request("POST", `${url}/${a.id}/${action}`, {})).status).toBe(404);
    }
    const dm = await ok(
      s.sam.request("POST", "/api/v1/dms", {
        participants: [{ kind: "user", id: s.alexId }],
      }) as Promise<Res>,
    );
    expect((await s.sam.request("GET", `${s.path(dm.id)}/bot-queue`)).status).toBe(404);
  });
  it("rejects the eleventh waiting message without storing it and keeps retries idempotent", async () => {
    const { id } = await s.open();
    for (let i = 0; i < 10; i++) await s.post(id, `waiting ${i}`, { clientMessageId: `retry-${i}` });
    await s.post(id, "waiting 1", { clientMessageId: "retry-1" });
    const res = await s.sam.request("POST", `${s.path(id)}/messages`, { body: "eleventh" });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: { code: "queue_full", message: BOT_QUEUE_FULL_TEXT } });
    expect((await s.su.query("select id from app.messages where conversation_id=$1", [id])).rowCount).toBe(
      11,
    );
  });
});
