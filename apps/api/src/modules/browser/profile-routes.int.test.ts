import { randomUUID } from "node:crypto";
import { signInCreateAction, signInRemoveAction, signInShareAction } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { aliasInput, getProfiles, profilePassword, profilePath, saveProfile } from "../../testing-profiles";
import { privateProof } from "../../testing-vault";

const setup = keysFixture();
it("limits every use-only projection to the named recipient and active grant, with no implicit conversion", async () => {
  const f = setup();
  const personal = await saveProfile(f.sam);
  const audience = { recipientIds: [f.luisId], expectedRevision: 1 };
  expect(
    (
      await f.sam.request(
        "POST",
        `${profilePath}/${personal}/share`,
        audience,
        await privateProof(f.sam, profilePassword, await signInShareAction(personal, audience)),
      )
    ).status,
  ).toBe(409);
  const body = { ...aliasInput(), kind: "shared" as const, recipientIds: [f.martaId] };
  expect((await f.sam.request("POST", profilePath, body)).status).toBe(403);
  const bad = { ...body, recipientIds: [f.eveId] };
  expect(
    (
      await f.sam.request(
        "POST",
        profilePath,
        bad,
        await privateProof(f.sam, profilePassword, await signInCreateAction(bad)),
      )
    ).status,
  ).toBe(404);
  const id = await saveProfile(f.sam, body);
  const [item] = (await getProfiles(f.marta)).items;
  expect(item).toMatchObject({ id, access: "recipient", origin: body.origin });
  expect(item).not.toHaveProperty("recipientIds");
  for (const user of [f.luis, f.victor, f.eve]) expect((await getProfiles(user)).items).toHaveLength(0);
  const path = `${profilePath}/${id}`;
  for (const user of [f.victor, f.marta, f.eve]) {
    expect((await user.request("POST", `${path}/share`, audience)).status).toBe(404);
    expect((await user.request("POST", `${path}/remove`, { expectedRevision: 1 })).status).toBe(404);
    expect(
      (await user.request("PUT", path, { expectedRevision: 1, username: "tester", password: randomUUID() }))
        .status,
    ).toBe(404);
  }
  expect(
    (
      await f.sam.request(
        "POST",
        `${path}/share`,
        audience,
        await privateProof(f.sam, profilePassword, await signInShareAction(id, audience)),
      )
    ).status,
  ).toBe(200);
  expect((await getProfiles(f.marta)).items).toHaveLength(0);
  expect((await getProfiles(f.luis)).items).toHaveLength(1);
  const changed = await f.sam.request("POST", `${path}/remove`, { expectedRevision: 1 });
  expect(changed.status).toBe(409);
  expect((await f.sam.request("POST", `${path}/remove`, { expectedRevision: 2 })).status).toBe(403);
  await f.su.query(
    "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
    [f.orgA, f.luisId],
  );
  expect([401, 403]).toContain((await f.luis.request("GET", profilePath)).status);
  const removed = await f.sam.request(
    "POST",
    `${path}/remove`,
    { expectedRevision: 2 },
    await privateProof(f.sam, profilePassword, await signInRemoveAction(id, 2)),
  );
  expect(removed.status).toBe(200);
  expect((await getProfiles(f.sam)).items.map((r) => r.id)).toEqual([personal]);
  expect((await f.su.query("select id from app.signin_profiles where id=$1", [id])).rowCount).toBe(0);
  const emitted = (
    await f.su.query("select payload from app.stream_events where type='signin_profile.updated'")
  ).rows;
  expect(emitted.length).toBeGreaterThan(1);
  for (const row of emitted) expect(Object.keys(row.payload)).toEqual(["id"]);
});
