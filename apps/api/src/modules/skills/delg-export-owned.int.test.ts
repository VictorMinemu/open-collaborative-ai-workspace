import { expect, it } from "vitest";
import { exportSkill, withExportOwner } from "../../testing-exports";
import { sharingFixture } from "../../testing-sharing";
import { ownedSkillExport } from "./export-owned";

const get = sharingFixture();
it("accepts only the exact active readable editor-authored skill with all its files", async () => {
  const f = get();
  const id = await exportSkill(f);
  const read = (userId: string | null = f.samId, org = f.orgA) =>
    withExportOwner(f, (tx) => ownedSkillExport(tx, id), userId, org);
  const own = await read();
  expect(own).toMatchObject({
    sourceId: id,
    sourceKind: "skill",
    revision: 1,
    entries: [{ name: "SKILL.md" }],
  });
  for (const user of [null, f.victorId, f.alexId]) expect(await read(user)).toBeNull();
  expect(await read(f.eveId, f.orgB)).toBeNull();
  await f.su.query("update app.skills set source=$2::jsonb where id=$1", [
    id,
    JSON.stringify({ kind: "zip" }),
  ]);
  expect(await read()).toBeNull();
  await f.su.query("update app.skills set source=null,outside_content=true where id=$1", [id]);
  expect(await read()).toBeNull();
  await f.su.query(
    "update app.skills set outside_content=false,state='archived',archived_at=now(),archived_by=$2 where id=$1",
    [id, f.samId],
  );
  expect(await read()).toBeNull();
});
