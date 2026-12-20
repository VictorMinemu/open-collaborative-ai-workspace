import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper, helperRecords } from "../../testing-helper-delivery";
import { answerHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok, type Res, SANDBOX_CELL_TOKEN } from "../../testing-sandbox";
import { taskRow } from "../../testing-tasks";
import { createPermissionService } from "../organization";
import { createCellAuth } from "./auth";
import { admitHelper } from "./private-admission";

const f = useBackground();
it("rolls back an admission and its daily and task debits together, then accepts one legitimate retry", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const { helperId } = await p.launch("Count");
    await p.send(helperId, "Only the signed date");
    const h = await dispatchTestHelper(core, p, helperId);
    const actor = { organizationId: s.orgA, userId: s.samId, agentId: s.scoutId };
    const cell = await createCellAuth(core).authenticate(`Bearer ${SANDBOX_CELL_TOKEN}`);
    if (!cell) throw new Error("Missing local cell");
    const deps = { core, perms: createPermissionService(core) };
    const usage = async () =>
      Number(
        (
          await s.su.query("select sum(turns) as total from app.agent_usage_daily where agent_id=$1", [
            s.scoutId,
          ])
        ).rows[0].total,
      );
    const before = await taskRow(s, p.taskId),
      daily = await usage();
    for (const wrong of [
      { organizationId: s.orgB, userId: s.eveId },
      { organizationId: s.orgA, userId: s.victorId },
    ]) {
      expect(await core.db.withTenant(wrong, (tx) => admitHelper(tx, deps, cell, h.input))).toBeNull();
    }
    const crash = new Error("Crash after local admission");
    await expect(
      core.db.withTenant(actor, async (tx) => {
        const admitted = await admitHelper(tx, deps, cell, h.input);
        expect(admitted).toMatchObject({ eventId: h.input.eventId, mailbox: ["Only the signed date"] });
        throw crash;
      }),
    ).rejects.toBe(crash);
    expect(await h.row()).toMatchObject({ state: "queued", admitted_at: null });
    expect((await taskRow(s, p.taskId)).turns_used).toBe(before.turns_used);
    expect(await usage()).toBe(daily);
    expect((await h.accepted()).mailbox).toEqual(["Only the signed date"]);
    expect((await h.admit()).status).toBe(404);
    expect(await usage()).toBe(daily + 1);
    expect((await taskRow(s, p.taskId)).turns_used).toBe(before.turns_used + 1);
  });
});

it("rejects a delayed answer after a roster change and keeps its queued instructions out of a new execution", async () => {
  const { s, core, channelId } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s, channelId);
    const { helperId } = await p.launch("Only this audience", { references: [p.reference] });
    const h = await dispatchTestHelper(core, p, helperId);
    await h.accepted();
    await p.send(helperId, "Read the updated note");
    const before = await taskRow(s, p.taskId);
    await ok(
      s.victor.request("DELETE", `/api/v1/channels/${channelId}/members/user/${s.samId}`) as Promise<Res>,
    );
    const late = await answerHelper(h, p.reference, "Late private fact");
    expect(late.status).toBe(404);
    expect(JSON.stringify(late.body)).not.toContain("Late private fact");
    await core.jobs.drain("background.helper");
    expect(await helperRecords(p, helperId)).toHaveLength(1);
    expect((await taskRow(s, p.taskId)).turns_used).toBe(before.turns_used);
    expect((await p.rows())[0]).toMatchObject({ claims: [], mailbox: [] });
  });
});
