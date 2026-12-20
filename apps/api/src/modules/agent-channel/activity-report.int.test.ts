import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

let s: SandboxStack;
beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query("update app.agents set status='ready' where id=$1", [s.scoutId]);
});
afterAll(async () => {
  await s?.stop();
});
const stored = async (eventId: string) =>
  (await s.su.query("select * from app.bot_turn_activity where event_id=$1", [eventId])).rows[0];
it("pairs by id, refuses unoffered tools, extra fields, wrong agents and other tenants, and masks private summaries", async () => {
  const turn = await s.turnOf(s.sam, s.samDm);
  const path = `/turns/${turn.eventId}/activity`;
  const start = { agentId: s.scoutId, phase: "start", toolCallId: "private-nonce", tool: "ocw_ask" };
  expect((await s.cell(path, { ...start, agentId: randomUUID() })).status).toBe(404);
  expect((await s.cell(path, { ...start, arguments: { body: "forged" } })).status).toBe(400);
  expect((await s.cell(path, { ...start, tool: "not_offered" })).status).toBe(403);
  const token = randomUUID();
  await s.su.query(
    "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
    [s.orgB, createHash("sha256").update(token).digest("hex")],
  );
  expect((await s.cell(path, start, token)).status).toBe(404);
  expect(await stored(turn.eventId)).toBeUndefined();
  const frames: string[] = [];
  const off = await s.stack.built.core.realtime.listen(`conv:${s.samDm}`, (ev) =>
    frames.push(JSON.stringify(ev)),
  );
  try {
    await ok(s.cell(path, start));
    await ok(s.cell(path, { ...start, phase: "end", durationMs: 225, outcome: "ok" }));
    await ok(s.cell(path, start));
    const summary = "x".repeat(2200) + "\nTOKEN=please-keep-private\nI checked the plan.";
    await ok(s.cell(path, { agentId: s.scoutId, phase: "reasoning", text: summary }));
    const row = await stored(turn.eventId);
    expect(row.steps).toHaveLength(1);
    expect(row.steps[0]).toMatchObject({ verb: "asked", outcome: { kind: "ok", durationMs: 225 } });
    expect(row.reasoning_text.length).toBeLessThanOrEqual(2000);
    expect(row.reasoning_text).toContain("checked the plan");
    expect(JSON.stringify(row)).not.toMatch(/private-nonce|please-keep-private/);
    await expect.poll(() => frames.join(" ")).toContain("asking a question");
    expect(frames.join(" ")).not.toMatch(/please-keep-private|private-nonce/);
    await s.su.query("update app.bot_turn_activity set reports=200 where event_id=$1", [turn.eventId]);
    await ok(s.cell(path, { ...start, toolCallId: "another" }));
    expect((await stored(turn.eventId)).more).toBe(1);
  } finally {
    off();
  }
});
it("drops summaries in channels and rejects a completed turn", async () => {
  const channel = await ok(
    s.victor.request("POST", "/api/v1/channels", { name: "projects" }) as Promise<Res>,
  );
  await ok(
    s.victor.request("POST", `/api/v1/channels/${channel.id}/members`, {
      kind: "agent",
      id: s.scoutId,
    }) as Promise<Res>,
  );
  const ev = await s.turnOf(s.victor, channel.id, s.scoutId, { body: "@scout review the plan" });
  const post = () =>
    s.cell(`/turns/${ev.eventId}/activity`, { agentId: s.scoutId, phase: "reasoning", text: "Never shared" });
  await ok(post());
  expect(await stored(ev.eventId)).toBeUndefined();
  await ok(
    s.cell("/turns/" + ev.eventId + "/activity", {
      agentId: s.scoutId,
      phase: "start",
      tool: "ocw_ask",
      toolCallId: "channel-search",
    }),
  );
  expect((await stored(ev.eventId)).thread_root_message_id).toBe(ev.message.id);
  await s.su.query("update app.agent_turns set done_at=now() where event_id=$1", [ev.eventId]);
  expect((await post()).status).toBe(404);
});
