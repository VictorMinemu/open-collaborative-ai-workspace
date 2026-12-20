import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthDevice, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { afterPromptDenial, prepareSessionActions } from "../../testing-work-session-core";

let s: GrowthWorld;
let d: Awaited<ReturnType<typeof startGrowthDevice>>;
beforeAll(async () => {
  s = await startGrowthWorld({ storage: true });
  d = await startGrowthDevice(s, { acknowledge: false });
  await prepareSessionActions(s.stack, s.sam, s.ana, d.sessionId, [G.PROMPT, G.QUEUE, G.CANCEL]);
});
afterAll(async () => {
  await d?.device.close();
  await s?.stop();
});
it("uses only a delivered and acknowledged version from the sender's own session", async () => {
  const version = d.canaries.personal.versionId;
  expect((await d.send("Pending", version)).status).toBe(409);
  d.apply();
  await d.ready();
  const unrelated = randomUUID();
  const bad = await ok(afterPromptDenial(s.sam, s.ana, d.sessionId, () => d.send("Unrelated", unrelated)));
  expect(await d.prompt(bad.id)).toMatchObject({
    learning_input: "excluded",
    learning_skill_version_id: null,
  });
  const pending = await ok(d.send("Correct the title", version));
  const row = await d.prompt(pending.id);
  expect(row).toMatchObject({
    status: "queued",
    learning_input: "typed",
    learning_feedback: "correction",
    learning_skill_version_id: version,
    author_user_id: s.anaId,
  });
  const route = `/api/v1/work-sessions/${d.sessionId}/prompts`;
  expect(
    (
      await s.leo.request("POST", route, {
        body: "No",
        learningInput: { kind: "typed", feedback: { kind: "correction", skillVersionId: version } },
      })
    ).status,
  ).toBe(404);
  await ok(s.ana.request("PATCH", `${route}/${pending.id}`, { body: "Changed in the queue" }));
  expect(await d.prompt(pending.id)).toMatchObject({
    learning_input: "excluded",
    learning_skill_version_id: null,
  });
  await ok(s.ana.request("PATCH", `${route}/${pending.id}`, { status: "cancelled" }));
  await d.run(bad.id);
  const normal = await ok(d.send("Unrelated ordinary prompt"));
  await d.run(normal.id);
  expect(
    (await s.su.query("select count(*) as n from app.skill_uses where work_session_id=$1", [d.sessionId]))
      .rows[0].n,
  ).toBe("0");
});
