import { randomUUID } from "node:crypto";
import { signInReplaceAction } from "@ocw/contracts";
import { expect, it } from "vitest";
import { keysCanaries, keysFixture } from "../../testing-keys";
import { aliasInput, getProfiles, profilePassword, profilePath, saveProfile } from "../../testing-profiles";
import { privateProof } from "../../testing-vault";
import { profileAad } from "./profile-seal";

const setup = keysFixture();

it("binds a separate seal to one owner and exact revision, even across simultaneous replacements", async () => {
  const f = setup();
  const c = keysCanaries();
  if (!c.values.username || !c.values.password || !c.values.input)
    throw new Error("Missing synthetic markers");
  const body = { ...aliasInput(), username: c.values.username, password: c.values.password };
  const id = await saveProfile(f.sam, body);
  const raw = async () => (await f.su.query("select * from app.signin_profiles where id=$1", [id])).rows[0];
  const first = await raw();
  const core = f.stack.built.core;
  const owner = { userId: f.samId, organizationId: f.orgA };
  const verify = async (aad: string, subject = owner) =>
    core.db
      .withTenant(subject, async (tx) => {
        await core.secrets.revealSealed(tx, first.secret_id, aad);
        return true;
      })
      .catch(() => false);
  const key = { id, kind: "personal" as const, origin: body.origin, revision: 1, ...owner };
  const aad = profileAad(key);
  expect(await verify(aad)).toBe(true);
  for (const other of [
    { id: randomUUID() },
    { userId: f.martaId },
    { organizationId: f.orgB },
    { origin: "https://other.test" },
    { kind: "shared" as const },
    { revision: 2 },
  ])
    expect(await verify(profileAad({ ...key, ...other }))).toBe(false);
  expect(await verify(`${f.orgA}:vault:${id}`)).toBe(false);
  expect(await verify(aad, { ...owner, userId: f.victorId })).toBe(false);
  expect(await verify(aad, { userId: f.eveId, organizationId: f.orgB })).toBe(false);
  const rotation = { expectedRevision: 1, username: "synthetic", password: c.values.input };
  const proofs = await Promise.all(
    [1, 2].map(async () => privateProof(f.sam, profilePassword, await signInReplaceAction(id, rotation))),
  );
  const result = await Promise.all(
    proofs.map((p) => f.sam.request("PUT", `${profilePath}/${id}`, rotation, p)),
  );
  expect(result.map((r) => r.status).sort()).toEqual([200, 409]);
  const current = await raw();
  expect(current.secret_id).toBe(first.secret_id);
  expect(current.revision).toBe(2);
  expect(new Date(current.expires_at).toISOString()).toBe(body.expiresAt);
  expect(await verify(aad)).toBe(false);
  expect(await verify(profileAad({ ...key, revision: 2 }))).toBe(true);
  const audits = (
    await f.su.query("select metadata from app.audit_events where organization_id=$1", [f.orgA])
  ).rows;
  c.assertClean(
    result.map((r) => r.body),
    first,
    current,
    audits,
    await getProfiles(f.sam),
  );
  expect(
    (await f.su.query("select id from app.vault_items where secret_ref->>'secretId'=$1", [current.secret_id]))
      .rows,
  ).toHaveLength(0);
});
