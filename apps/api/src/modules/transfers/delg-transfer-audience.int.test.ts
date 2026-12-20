import { expect, it } from "vitest";
import { ownDelegationBot } from "../../testing-delegation";
import { keysFixture } from "../../testing-keys";
import {
  privateTransferSource,
  readyTeam,
  reviewTransfer,
  transferApi,
  transferChoices,
} from "../../testing-transfers";

const get = keysFixture();
it("offers active readers and enabled team bots only and creates nothing while selecting", async () => {
  const f = get(),
    s = await privateTransferSource(f),
    other = await ownDelegationBot(f, f.marta);
  await readyTeam(f);
  const count = async () =>
    Number(
      (await f.su.query("select count(*) from app.conversations where organization_id=$1", [f.orgA])).rows[0]
        .count,
    );
  const before = await count();
  const view = await transferChoices(f, s.source);
  expect(view.people).toContainEqual({ id: f.luisId, name: "Luis Mora" });
  expect(view.agents).toContainEqual({ id: f.keeperId, name: "Keeper" });
  for (const id of [f.samId, f.eveId, s.agentId, other.agentId])
    expect(JSON.stringify(view)).not.toContain(id);
  for (const destination of [
    { kind: "invite" as const, userId: f.eveId },
    { kind: "invite" as const, userId: f.samId },
    { kind: "handoff" as const, agentId: other.agentId },
  ])
    expect((await f.sam.request("POST", `${transferApi}/preview`, s.draft(destination))).status).toBe(404);
  const handoff = await reviewTransfer(f, s.draft({ kind: "handoff", agentId: f.keeperId }));
  expect(handoff.preview.participants[1]).toMatchObject({
    id: f.keeperId,
    name: "Keeper",
    detail: "@keeper",
    role: "team_bot",
  });
  await f.su.query("update app.agents set status='disabled' where id=$1", [f.keeperId]);
  expect((await transferChoices(f, s.source)).agents.some((a) => a.id === f.keeperId)).toBe(false);
  expect(
    (await f.sam.request("POST", `${transferApi}/preview`, s.draft({ kind: "handoff", agentId: f.keeperId })))
      .status,
  ).toBe(404);
  const changed = await f.su.query(
    "update app.org_members set display_name='Morgan' where organization_id=$1 and user_id=any($2::uuid[])",
    [f.orgA, [f.luisId, f.martaId]],
  );
  expect(changed.rowCount).toBe(2);
  const named = (await transferChoices(f, s.source)).people.filter((entry) => entry.name === "Morgan");
  expect(named.map((entry) => entry.id).sort()).toEqual([f.luisId, f.martaId].sort());
  expect(new Set(named.map((entry) => entry.detail)).size).toBe(2);
  for (const member of named) {
    expect(member.detail).toMatch(/joined .*UTC/);
    expect(member.detail).not.toContain(member.id);
    const exact = await reviewTransfer(f, s.draft({ kind: "invite", userId: member.id }));
    expect(exact.preview.participants[1]).toEqual({ ...member, role: "chat" });
    expect(exact.confirm.destination).toEqual({ kind: "invite", userId: member.id });
    expect(exact.confirm).not.toHaveProperty("participants");
  }
  expect(await count()).toBe(before);
}, 120000);
