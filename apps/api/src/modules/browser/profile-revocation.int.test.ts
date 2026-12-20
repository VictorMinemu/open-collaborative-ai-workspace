import { randomUUID } from "node:crypto";
import { signInRemoveAction } from "@ocw/contracts";
import { expect, it } from "vitest";
import { getProfiles, profilePath, saveProfile } from "../../testing-profiles";
import { privateProof } from "../../testing-vault";
import {
  approvedShared,
  eventually,
  heldFixture,
  privatePath,
  privateStack,
  proceed,
} from "./private-testing";
import { revokeDerivedSessions } from "./profile-revocation";
import { keepForSite, loadedSessionActive, sealSession } from "./sessions";
import { createBrowserSweeper } from "./sweep";

const setup = privateStack();
const password = "correct-horse-battery",
  finish = `${privatePath}/return`;
async function shared() {
  const { s } = setup();
  return saveProfile(
    s.victor,
    {
      ...approvedShared(),
      kind: "shared",
      recipientIds: [s.samId],
      expiresAt: new Date(Date.now() + 5 * 86400000).toISOString(),
    },
    password,
  );
}
async function useProfile() {
  const l = setup(),
    { s } = l,
    id = await shared();
  const { operation, socket } = await heldFixture(l, id);
  try {
    expect((await proceed(l, operation)).body?.status).toBe("ready");
    expect((await s.sam.request("POST", finish, operation)).body?.status).toBe("complete");
    const [row] = (
      await s.su.query<{ session: string; context: string; secret: string }>(
        "select b.id as session,c.id as context,b.secret_id as secret from app.browser_sessions b join app.browser_contexts c on c.session_id=b.id where b.profile_id=$1 and c.closed_at is null",
        [id],
      )
    ).rows;
    if (!row) throw Error("No live derived context");
    return { ...row, id };
  } finally {
    socket.close();
  }
}
async function assertRetired(input: { context: string; session: string; secret: string }) {
  const { s } = setup(),
    { core } = s.stack.built;
  const { context, session, secret } = input;
  expect(
    await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      loadedSessionActive(tx, core, session),
    ),
  ).toBe(false);
  expect(
    (await s.su.query("select closed_at from app.browser_contexts where id=$1", [context])).rows[0].closed_at,
  ).toBeTruthy();
  expect((await s.su.query("select id from app.browser_sessions where id=$1", [session])).rowCount).toBe(0);
  expect((await s.su.query("select id from app.secrets where id=$1", [secret])).rowCount).toBe(0);
}
it("closes a pending recipient hold on owner withdrawal before hand-back", async () => {
  const l = setup(),
    { s } = l,
    id = await shared();
  const { operation, socket } = await heldFixture(l, id);
  try {
    expect((await proceed(l, operation)).body?.status).toBe("ready");
    const proof = await privateProof(s.victor, password, await signInRemoveAction(id, 1));
    expect(
      (await s.victor.request("POST", `${profilePath}/${id}/remove`, { expectedRevision: 1 }, proof)).status,
    ).toBe(200);
    expect([403, 409]).toContain((await s.sam.request("POST", finish, operation)).status);
    expect((await s.su.query("select id from app.browser_sessions where profile_id=$1", [id])).rowCount).toBe(
      0,
    );
  } finally {
    socket.close();
  }
});
it("keeps a failed physical close pending across restart, with no authority or duplicate after success", async () => {
  const { s } = setup(),
    { core, sandbox } = s.stack.built;
  const derived = await useProfile();
  await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
    revokeDerivedSessions(core, tx, derived.id, null),
  );
  await assertRetired(derived);
  const pending = async () =>
    (
      await s.su.query("select private_close_pending from app.browser_contexts where id=$1", [
        derived.context,
      ])
    ).rows[0].private_close_pending;
  expect(await pending()).toBe(true);
  await createBrowserSweeper(core, null).runOnce();
  expect(await pending()).toBe(true);
  const sweeper = createBrowserSweeper(core, sandbox.client);
  await sweeper.runOnce();
  await eventually(async () => !(await pending()));
  const closes = s.sandboxd.stats().calls.contextClose;
  await sweeper.runOnce();
  expect(s.sandboxd.stats().calls.contextClose).toBe(closes);
});
it("permanently reduces the cutoff when policy tightens and preserves unrelated sessions", async () => {
  const { s } = setup(),
    { core, browser } = s.stack.built;
  const derived = await useProfile();
  const siteKey = "unrelated.ocw.test",
    kept = keepForSite(
      JSON.stringify({
        cookies: [
          { name: "fixture", value: randomUUID(), domain: siteKey, path: "/", expires: 2_000_000_000 },
        ],
        origins: [],
      }),
      siteKey,
    );
  if (!kept) throw Error();
  const user = { organizationId: s.orgA, userId: s.samId };
  const other = await core.db.withTenant(user, (tx) =>
    sealSession(tx, core, { userId: s.samId, agentId: s.scoutId, siteKey, kept, contextId: null }),
  );
  await s.su.query("update app.signin_profiles set issued_at=now()-interval '2 days' where id=$1", [
    derived.id,
  ]);
  await s.su.query("update app.sandbox_policies set browser_session_max_days=1 where organization_id=$1", [
    s.orgA,
  ]);
  await s.su.query("update app.sandbox_policies set browser_session_max_days=30 where organization_id=$1", [
    s.orgA,
  ]);
  expect(await core.db.withTenant(user, (tx) => loadedSessionActive(tx, core, derived.session))).toBe(false);
  await browser.sweeper.runOnce();
  await assertRetired(derived);
  expect(await core.db.withTenant(user, (tx) => loadedSessionActive(tx, core, other.sessionId))).toBe(true);
  expect((await getProfiles(s.sam)).items.some((p) => p.id === derived.id)).toBe(false);
});
it("removes expired derived sessions and never reactivates grants when a member rejoins", async () => {
  const { s } = setup(),
    { browser } = s.stack.built;
  const expiring = await useProfile();
  await browser.sweeper.runOnce(Date.now() + 3_700_000);
  await assertRetired(expiring);
  const lost = await useProfile();
  await s.su.query(
    "update app.org_members set deactivated_at=now() where organization_id=$1 and user_id=$2",
    [s.orgA, s.samId],
  );
  await s.su.query("update app.org_members set deactivated_at=null where organization_id=$1 and user_id=$2", [
    s.orgA,
    s.samId,
  ]);
  await assertRetired(lost);
  expect((await getProfiles(s.sam)).items.some((p) => p.id === lost.id)).toBe(false);
});
