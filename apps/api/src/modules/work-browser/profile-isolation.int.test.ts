import { randomUUID } from "node:crypto";
import { signInRemoveAction } from "@ocw/contracts";
import { workBrowserSignins } from "@ocw/db";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { profilePassword, profilePath, saveProfile, testOrigin } from "../../testing-profiles";
import { privateProof } from "../../testing-vault";
import { browserSessionAad } from "../browser";
import {
  openWorkSignIn,
  resealWorkSignIn,
  revokeWorkSignIn,
  sealWorkSignIn,
  siteKeyOfOrigin,
  workSignInAad,
} from "./signins";

const setup = keysFixture();
it("never opens, rewrites or revokes profile material or a bot-derived seal through Work Zone", async () => {
  const f = setup(),
    { core } = f.stack.built;
  const member = { organizationId: f.orgA, userId: f.samId };
  const siteKey = "signin.ocw.test";
  const profileId = await saveProfile(f.sam);
  const botAad = browserSessionAad({
    ...member,
    profileId,
    profileRevision: 1,
    agentId: f.keeperId,
    siteKey,
  });
  expect(botAad).not.toEqual(workSignInAad({ ...member, siteKey }));
  const rawState = JSON.stringify({
    cookies: [{ name: "fixture", value: randomUUID(), domain: siteKey, path: "/", expires: 2_000_000_000 }],
    origins: [],
  });
  const profile = (
    await f.su.query<{ secret_id: string }>("select secret_id from app.signin_profiles where id=$1", [
      profileId,
    ])
  ).rows[0];
  if (!profile) throw Error("Missing test profile");
  const derived = await core.db.withTenant(member, (tx) =>
    core.secrets.putSealed(tx, {
      name: "browser_session",
      kind: "browser_session",
      value: rawState,
      aad: botAad,
    }),
  );
  for (const secretId of [profile.secret_id, derived]) {
    const id = randomUUID(),
      expiresAt = new Date(Date.now() + 60_000).toISOString();
    const insert = () =>
      core.db.withTenant(member, (tx) =>
        tx.insert(workBrowserSignins).values({ ...member, id, secretId, siteKey, expiresAt }),
      );
    expect(
      await insert().then(
        () => false,
        () => true,
      ),
    ).toBe(true);
    // A mismatched historical reference must be harmless even if its FK is valid.
    await f.su.query(
      "insert into app.work_browser_signins (id,organization_id,user_id,site_key,secret_id,expires_at) values ($1,$2,$3,$4,$5,$6)",
      [id, f.orgA, f.samId, siteKey, secretId, expiresAt],
    );
    for (const actor of [
      member,
      { organizationId: f.orgA, userId: f.martaId },
      { organizationId: f.orgB, userId: f.eveId },
    ]) {
      const { userId } = actor;
      await core.db.withTenant(actor, async (tx) => {
        expect((await openWorkSignIn(tx, core, { userId, siteKey })) === null).toBe(true);
        expect(await resealWorkSignIn(tx, core, { userId, signinId: id, rawState })).toBeNull();
        expect(await revokeWorkSignIn(tx, core, { userId, id })).toBeNull();
      });
    }
    expect((await f.su.query("select id from app.secrets where id=$1", [secretId])).rowCount).toBe(1);
    await f.su.query("delete from app.work_browser_signins where id=$1", [id]);
  }
});

it("keeps the member's independent Work Zone sign-in usable when a bot profile for the same site is removed", async () => {
  const f = setup(),
    { core } = f.stack.built;
  const member = { organizationId: f.orgA, userId: f.samId };
  const siteKey = siteKeyOfOrigin(testOrigin);
  if (!siteKey) throw Error("No synthetic site");
  const cookie = randomUUID();
  const work = await core.db.withTenant(member, (tx) =>
    sealWorkSignIn(tx, core, {
      userId: member.userId,
      origin: testOrigin,
      device: { deviceId: randomUUID(), sessionId: randomUUID() },
      rawState: JSON.stringify({
        cookies: [
          {
            name: "fixture",
            value: cookie,
            domain: "signin.ocw.test",
            path: "/",
            expires: 2_000_000_000,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
          },
        ],
        origins: [],
      }),
    }),
  );
  if (!work) throw Error("Missing Work Zone sign-in");
  const available = () =>
    core.db.withTenant(member, async (tx) => {
      const record = await openWorkSignIn(tx, core, { userId: member.userId, siteKey });
      return (
        !!record &&
        record !== "expired" &&
        record.signinId === work.signinId &&
        record.state.cookies.length === 1 &&
        record.state.cookies[0]?.value === cookie
      );
    });
  try {
    const profile = await saveProfile(f.sam);
    expect(await available()).toBe(true);
    const proof = await privateProof(f.sam, profilePassword, await signInRemoveAction(profile, 1));
    expect(
      (await f.sam.request("POST", `${profilePath}/${profile}/remove`, { expectedRevision: 1 }, proof))
        .status,
    ).toBe(200);
    expect(await available()).toBe(true);
  } finally {
    await core.db.withTenant(member, (tx) =>
      revokeWorkSignIn(tx, core, { userId: member.userId, id: work.signinId }),
    );
  }
  expect(await available()).toBe(false);
});
