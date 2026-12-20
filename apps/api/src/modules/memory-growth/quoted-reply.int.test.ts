import { expect, it } from "vitest";
import { growthWorker } from "../../testing-growth-worker";
import { startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

it("excludes direct quotes and their edited replies from both worker prompts while retaining an eligible control", async () => {
  const s = await startGrowthWorld();
  try {
    const w = growthWorker(s);
    const conv = s.conv.dm;
    const post = async (body: string, fields: Record<string, unknown> = {}) => {
      const id = await s.post(body, { conv, fields });
      const turn = await s.su.query(
        "update app.agent_turns set done_at=now() where organization_id=$1 and message_id=$2 and done_at is null",
        [s.orgA, id],
      );
      expect(turn.rowCount).toBe(1);
      return id;
    };
    const source = await post("A reference to the amber exhibit.");
    await w.enroll({ style: true });
    const own = await post("Start weekly reports with open decisions.");
    const fields = { quotedMessageId: source, learningInput: { kind: "typed" } };
    const reply = await post("Describe the indigo margin.", fields);
    const edited = await post("Describe an early ornament.", fields);
    await ok(
      s.ana.request("PATCH", "/api/v1/messages/" + edited, {
        body: "Describe a later ornament.",
        learningInput: { kind: "typed" },
      }),
    );
    const marker = await s.su.query(
      "select learning_input,quoted_message_id from app.messages where id=any($1::uuid[])",
      [[reply, edited]],
    );
    expect(marker.rows).toEqual(
      Array.from({ length: 2 }, () => ({ learning_input: "excluded", quoted_message_id: source })),
    );
    const { runId } = await w.queue();
    await w.drain();
    expect((await w.detail(runId)).state).toBe("completed");
    const evidence = await s.su.query(
      "select message_id,purpose from app.memory_growth_evidence where organization_id=$1 and run_id=$2 and message_id=any($3::uuid[])",
      [s.orgA, runId, [source, own, reply, edited]],
    );
    for (const purpose of ["private", "style"] as const) {
      expect(evidence.rows.filter((row) => row.purpose === purpose).map((row) => row.message_id)).toEqual([
        own,
      ]);
      const observed = JSON.stringify(s.requests(purpose));
      expect(observed.includes("weekly reports with open decisions")).toBe(true);
      expect(/amber exhibit|indigo margin|ornament/iu.test(observed)).toBe(false);
    }
  } finally {
    await s.stop();
  }
}, 180000);
