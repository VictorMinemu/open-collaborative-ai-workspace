import { expect, it } from "vitest";
import {
  commandWords,
  humanInstruction,
  privateReply,
  reactionExchange,
} from "../../testing-growth-reaction";
import { growthWorker } from "../../testing-growth-worker";
import { startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

it("the mounted scheduler consumes a live owner down rating through the public chat interface, and undo invalidates it", async () => {
  const s = await startGrowthWorld();
  try {
    const { enroll, queue, drain, detail, deliver } = growthWorker(s);
    await enroll({ memory: false, skills: true });
    const { instruction, rate, skill } = await reactionExchange(s);
    const counts = async () =>
      (
        await s.su.query(
          `
   select (select count(*)::int from app.agent_turns where agent_id=$1) as turns,
     (select count(*)::int from app.memory_growth_runs where agent_id=$1) as reviews,
     (select count(*)::int from app.memory_files where scope_id=$2) as files`,
          [s.nova, s.ids.anaScope],
        )
      ).rows;
    const before = await counts();
    await rate("PUT");
    expect(await counts()).toEqual(before);
    expect(s.requests()).toEqual([]);
    const first = await queue();
    await rate("DELETE");
    await drain();
    expect(await detail(first.runId)).toMatchObject({ calls: 0, state: "skipped", reason: "no_sources" });
    await rate("PUT");
    const second = await queue();
    await drain();
    await deliver(second.runId);
    await drain();
    const failures = await s.su.query(
      "select state,left(split_part(output->>'message',chr(10),1),120) as reason from pgboss.job where name='memory_growth.run' and data->>'runId'=$1 and state in ('failed','retry')",
      [second.runId],
    );
    expect(failures.rows).toEqual([]);
    const result = await detail(second.runId);
    expect(result).toMatchObject({ calls: 3, state: "completed" });
    const query = JSON.stringify(s.requests("private"));
    expect(s.requests("private")).toHaveLength(1);
    expect(query).toContain(humanInstruction);
    expect(query).toContain("declinedReplies");
    for (const word of [commandWords, privateReply, instruction.messageId, instruction.replyId])
      expect(query).not.toContain(word);
    const receipt = await s.su.query(
      "select distinct message_id,reaction_id,skill_version_id from app.memory_growth_evidence where run_id=$1 and signal='down'",
      [second.runId],
    );
    expect(receipt.rows).toEqual([
      {
        message_id: instruction.messageId,
        reaction_id: instruction.replyId,
        skill_version_id: skill.versionId,
      },
    ]);
    const suggestion = result.suggestions.find((item) => item.action === "improvement");
    expect(suggestion?.messageId).toBeTruthy();
    const path = `/api/v1/cards/${suggestion!.messageId}`;
    const { approval } = await ok(s.ana.request("GET", path));
    const permitted = await counts();
    await rate("DELETE");
    expect(await counts()).toEqual(permitted);
    expect((await detail(second.runId)).suggestions).toEqual([]);
    expect(
      (
        await s.ana.request("POST", `${path}/decision`, {
          outcome: "approved",
          actionHash: approval.actionHash,
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await s.su.query("select stable_version_id from app.skills where id=$1", [skill.skillId])).rows,
    ).toEqual([{ stable_version_id: skill.versionId }]);
    expect(s.requests()).toHaveLength(3);
  } finally {
    await s.stop();
  }
});
