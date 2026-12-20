import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthDevice, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
let d: Awaited<ReturnType<typeof startGrowthDevice>>;
beforeAll(async () => {
  s = await startGrowthWorld({ storage: true });
  d = await startGrowthDevice(s, { acknowledge: false });
});
afterAll(async () => {
  await d?.device.close();
  await s?.stop();
});

import { createPermissionService } from "../organization";
import { loadWorkGrowthFeedback } from "./index";

it("binds one actual completed use, keeps retries idempotent and checks the live session and device again", async () => {
  const versionId = d.canaries.personal.versionId;
  const view = async () => await ok(s.ana.request("GET", `/api/v1/work-sessions/${d.sessionId}/skills`));
  expect(JSON.stringify(await view())).not.toContain("feedbackVersionId");
  d.apply();
  await d.ready();
  expect((await view()).skills).toContainEqual(expect.objectContaining({ feedbackVersionId: versionId }));
  const { id } = await ok(d.send("Please correct the next step", versionId));
  const uses = () =>
    s.su
      .query("select version_id,work_prompt_id,user_id from app.skill_uses where work_session_id=$1", [
        d.sessionId,
      ])
      .then((r) => r.rows);
  const core = s.stack.built.core;
  const read = (userId = s.anaId, organizationId = s.orgA) =>
    core.db.withTenant({ userId, organizationId }, (tx) =>
      loadWorkGrowthFeedback(tx, createPermissionService(core), { userId, sessionId: d.sessionId }),
    );
  expect(await uses()).toEqual([]);
  expect(await read()).toEqual([]);
  await d.run(id);
  expect(await uses()).toEqual([{ version_id: versionId, work_prompt_id: id, user_id: s.anaId }]);
  expect((await d.prompt(id)).applied_skill_version_id).toBe(versionId);
  expect(await read()).toMatchObject([
    {
      workPromptId: id,
      versionId,
      skillId: d.canaries.personal.skillId,
      text: "Please correct the next step",
      signal: "correction",
    },
  ]);
  expect(await read(s.miaId)).toEqual([]);
  expect(await read(s.leoId, s.orgB)).toEqual([]);
  // A duplicate local sequence is ignored by the Device Link.
  d.device.event(
    d.sessionId,
    { type: "prompt.completed", promptId: id, usage: { inputTokens: 1, outputTokens: 1 } },
    1,
  );
  await d.ready();
  expect(await uses()).toHaveLength(1);
  await s.su.query("update app.devices set revoked_at=now() where id=$1", [d.deviceId]);
  expect(await read()).toEqual([]);
});
