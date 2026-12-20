import { expect, it } from "vitest";
import { growthWorker } from "../../testing-growth-worker";
import { startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

it("keeps quotes and edited replies out of a real style review even with a typed hint", async () => {
  const s = await startGrowthWorld();
  try {
    const w = growthWorker(s);
    await w.enroll({ style: true });
    const source = await s.post("Imported reference paragraph.", {
      fields: { learningInput: { kind: "excluded" } },
    });
    const own = await s.post("Keep the weekly summary short.");
    const fields = { quotedMessageId: source, learningInput: { kind: "typed" } };
    const reply = await s.post("Reply attached to a quote.", { fields });
    const edited = await s.post("Reply before editing.", { fields });
    const legacy = await s.post("Legacy quoted reply.", { fields });
    await ok(
      s.ana.request("PATCH", `/api/v1/messages/${edited}`, {
        body: "Restated quoted reply.",
        learningInput: { kind: "typed" },
      }),
    );
    const replies = await s.su.query(
      "select quoted_message_id,learning_input from app.messages where id=any($1::uuid[])",
      [[reply, edited, legacy]],
    );
    expect(replies.rows).toHaveLength(3);
    for (const row of replies.rows)
      expect(row).toEqual({ quoted_message_id: source, learning_input: "excluded" });
    await expect(
      s.su.query("update app.messages set learning_input='typed' where id=$1", [legacy]),
    ).rejects.toMatchObject({
      code: "23514",
      message: "immutable_learning_origin",
    });
    // Simulate a pre-upgrade reference on an otherwise eligible row without promoting any excluded content.
    const historical = await s.post("Older referenced reply.");
    const attached = await s.su.query(
      "update app.messages set quoted_message_id=$1 where id=$2 and learning_input='typed' returning id",
      [source, historical],
    );
    expect(attached.rowCount).toBe(1);
    const { runId } = await w.queue();
    await w.drain();
    expect(await w.detail(runId)).toMatchObject({ state: "completed" });
    const rows = await s.su.query(
      "select message_id from app.memory_growth_evidence where organization_id=$1 and run_id=$2 and purpose='style' and message_id is not null",
      [s.orgA, runId],
    );
    expect(rows.rows).toEqual([{ message_id: own }]);
    expect(JSON.stringify(s.requests("style"))).toContain("Keep the weekly summary short.");
    expect(JSON.stringify(s.requests())).not.toMatch(
      /Imported reference|Reply attached|Reply before editing|Restated quoted reply|Legacy quoted reply|Older referenced reply/i,
    );
  } finally {
    await s.stop();
  }
}, 180_000);
