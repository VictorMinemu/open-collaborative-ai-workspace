import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { humanInstruction, privateReply, reactionExchange } from "../../testing-growth-reaction";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { loadGrowthEvidence, verifyEvidence } from "./evidence";
import type { GrowthDeps } from "./index";
import { collectGrowthSignals } from "./signals";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("uses current private down ratings once, only for a trusted live user request and exact skill receipt", async () => {
  const { deps, enroll, asOwner, night } = growthContext(s);
  await enroll({ skills: true, memory: false });
  const { skill, command, instruction, submit } = await reactionExchange(s);
  const plain = await submit(null, "Summarize any remaining work.");
  // The real reaction and nightly window use the database clock. Test the inclusive reply
  // boundary without depending on the relative clocks of Node and the database container.
  const {
    rows: [reply],
  } = await s.su.query<{ created_at: Date }>(
    "select created_at from app.messages where id=$1 and organization_id=$2",
    [instruction.replyId, s.orgA],
  );
  if (!reply) throw new Error("Missing private reply");
  const down = {
    messageId: instruction.replyId,
    direction: "down" as const,
    reactedAt: reply.created_at.toISOString(),
  };
  const run = await night();
  expect(reply.created_at.getTime()).toBeGreaterThan(Date.parse(run.windowStart!));
  expect(reply.created_at.getTime()).toBeLessThan(Date.parse(run.windowEnd!));
  const read = async (reader?: GrowthDeps["reactions"], lock = false) => {
    const injected = { ...deps, reactions: reader };
    return asOwner(async (tx) => {
      const pack = await loadGrowthEvidence(tx, injected, run, "private", { lock });
      if (!pack) return { signals: [], pack: null };
      return { signals: await collectGrowthSignals(tx, injected, run, pack, lock), pack };
    });
  };
  expect((await read()).signals).toEqual([]);
  for (const item of [
    { ...down, direction: "up" as const },
    { ...down, messageId: command.replyId },
    { ...down, messageId: plain.replyId },
    { ...down, messageId: plain.messageId },
    { ...down, messageId: randomUUID() },
    { ...down, reactedAt: new Date(reply.created_at.getTime() - 1).toISOString() },
    { ...down, reactedAt: run.windowEnd! },
    { ...down, reactedAt: new Date(Date.parse(run.windowStart!) - 1).toISOString() },
  ])
    expect((await read(async () => [item])).signals).toEqual([]);
  const reader: NonNullable<GrowthDeps["reactions"]> = async (_tx, args) => {
    expect(args).toEqual({ agentId: s.nova, userId: s.anaId, since: new Date(run.windowStart!), limit: 100 });
    return [down, down];
  };
  const { signals, pack } = await read(reader, true);
  expect(signals).toMatchObject([
    { versionId: skill.versionId, skillId: skill.skillId, sources: [expect.any(String)] },
  ]);
  const source = pack!.sources.find((row) => row.messageId === instruction.messageId)!;
  expect(source).toMatchObject({
    text: humanInstruction,
    signal: "down",
    reactionId: instruction.replyId,
    reactedAt: down.reactedAt,
  });
  expect(JSON.stringify(pack)).not.toContain(privateReply);
  expect(
    await asOwner((tx) => verifyEvidence(tx, { ...deps, reactions: reader }, run, "private", [source])),
  ).toBe(true);
  expect(
    await asOwner((tx) =>
      verifyEvidence(tx, { ...deps, reactions: async () => [] }, run, "private", [source], true),
    ),
  ).toBe(false);
  expect((await read(async () => [down, { ...down, direction: "up" }])).signals).toEqual([]);
  const changing = async () => {
    let calls = 0;
    return read(async () => (++calls === 1 ? [down] : []), true);
  };
  expect((await changing()).signals).toEqual([]);

  // An injected reader never gets to widen the audience, even if it reports a
  // rating on what used to be a private exchange.
  await s.su.query(
    "insert into app.conversation_members(conversation_id,organization_id,member_kind,member_id) values ($1,$2,'user',$3)",
    [s.conv.dm, s.orgA, s.miaId],
  );
  expect((await read(reader)).signals).toEqual([]);
  await s.su.query(
    "delete from app.conversation_members where conversation_id=$1 and member_kind='user' and member_id=$2",
    [s.conv.dm, s.miaId],
  );
  expect((await read(reader)).signals).toHaveLength(1);
  await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [instruction.eventId]);
  expect((await read(reader)).signals).toEqual([]);
  await s.su.query("update app.agent_turns set tainted=false where event_id=$1", [instruction.eventId]);
  expect((await read(reader)).signals).toHaveLength(1);
  await s.su.query("update app.messages set deleted_at=now() where id=$1", [instruction.replyId]);
  expect((await read(reader)).signals).toEqual([]);
  await s.su.query("update app.messages set deleted_at=null where id=$1", [instruction.replyId]);
  await s.su.query(
    "update app.skills set state='archived',archived_at=now(),archived_by=owner_user_id where id=$1",
    [skill.skillId],
  );
  expect((await read(reader)).signals).toEqual([]);
  await s.su.query("update app.skills set state='active',archived_at=null,archived_by=null where id=$1", [
    skill.skillId,
  ]);
  expect((await read(reader)).signals).toHaveLength(1);
  for (const [organizationId, userId] of [
    [s.orgA, s.miaId],
    [s.orgB, s.leoId],
  ] as const) {
    const others = await deps.core.db.withTenant({ organizationId, userId }, (tx) =>
      loadGrowthEvidence(tx, { ...deps, reactions: reader }, run, "private"),
    );
    expect(others).toBeNull();
  }
  const fakeRun = { ...run, agentId: s.scout };
  expect(
    await asOwner((tx) => loadGrowthEvidence(tx, { ...deps, reactions: reader }, fakeRun, "private")),
  ).toBeNull();
  await ok(s.ana.request("DELETE", `/api/v1/messages/${instruction.messageId}`));
  expect((await read(reader)).signals).toEqual([]);
  const correction = await submit("correction", "Use a heading.");
  const next = await night();
  await asOwner(async (tx) => {
    const pack = await loadGrowthEvidence(tx, deps, next, "private");
    const cue = pack?.sources.find((row) => row.messageId === correction.messageId);
    expect(cue?.signal).toBe("correction");
    expect(await collectGrowthSignals(tx, deps, next, pack!)).toHaveLength(1);
  });
  await s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.anaId]);
  expect((await read(reader)).signals).toEqual([]);
  expect(s.requests()).toEqual([]);
});
