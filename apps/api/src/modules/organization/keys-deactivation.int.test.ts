import { keyUseAction } from "@ocw/contracts";
import { orgMembers } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { entry, file, preview } from "../../testing-key-import";
import { keyOwnerPassword, keyUseFixture } from "../../testing-key-use";
import { linkFixture } from "../../testing-mcp-links";
import { aliasInput, saveProfile } from "../../testing-profiles";
import { govern } from "../../testing-quorum";
import { callFor, decideAs, requiredId, seedTurn } from "../../testing-tool-approvals";
import { privateProof } from "../../testing-vault";
import { prepareKeyUse } from "../keychain";

const setup = linkFixture();
it("retires the member as an owner, recipient, asker and client without granting the administrator a private view", async () => {
  const { f, prepare, consent } = setup();
  const { core, tenant, input } = await keyUseFixture(f);
  const request = await core.db.withTenant(tenant, (tx) => prepareKeyUse(tx, core, input));
  if (request.kind !== "pending") throw Error("Missing key request");
  const proof = await privateProof(
    f.sam,
    keyOwnerPassword,
    await keyUseAction(request.id, 1, request.actionHash, "once"),
  );
  expect(
    (
      await f.sam.request(
        "POST",
        `/api/v1/keychain/uses/${request.id}/decision`,
        { decision: "allow", scope: "once", actionHash: request.actionHash },
        proof,
      )
    ).status,
  ).toBe(200);
  const waiting = await keyUseFixture(f);
  expect((await core.db.withTenant(tenant, (tx) => prepareKeyUse(tx, core, waiting.input))).kind).toBe(
    "pending",
  );
  const own = await saveProfile(f.sam);
  const shared = await saveProfile(
    f.victor,
    { ...aliasInput(), kind: "shared", recipientIds: [f.samId, f.luisId] },
    "correct-horse-battery",
  );
  await preview(f, file(entry("https://one.test")));
  expect((await consent(await prepare())).status).toBe(200);
  await govern(f);
  const id = requiredId(await callFor(f, await seedTurn(f), { text: "Proposed" }, { floor: "always" }));
  expect((await decideAs(f, f.marta, id, "approved")).status).toBe(200);
  const state = async () =>
    (
      await f.su.query(
        `select
 (select count(*)::int from app.key_use_requests where user_id=$1 and status in ('pending','granted')) requests,
 (select count(*)::int from app.key_use_grants where user_id=$1 and revoked_at is null) grants,
 (select count(*)::int from app.key_import_receipts where user_id=$1 and status='pending') previews,
 (select count(*)::int from app.signin_profiles where id=$2 and revoked_at is null) profiles,
 (select count(*)::int from app.signin_profile_grants where profile_id=$3 and revoked_at is null) recipients,
 (select count(*)::int from app.mcp_subject_links where user_id=$1 and revoked_at is null) links,
 (select count(*)::int from app.mcp_user_consents where user_id=$1 and revoked_at is null) consents,
 (select count(*)::int from app.approval_review_bindings where approval_id=$4 and invalidated_at is null) reviews,
 (select count(*)::int from app.approval_votes where approval_id=$4) votes`,
        [f.samId, own, shared, id],
      )
    ).rows[0];
  const before = {
    requests: 2,
    grants: 1,
    previews: 1,
    profiles: 1,
    recipients: 2,
    links: 1,
    consents: 1,
    reviews: 1,
    votes: 1,
  };
  expect(await state()).toEqual(before);
  await expect(
    core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, async (tx) => {
      await tx.update(orgMembers).set({ deactivatedAt: sql`now()` }).where(eq(orgMembers.userId, f.samId));
      await core.revokeMemberAuthority?.(tx, f.samId);
      throw Error("Rollback");
    }),
  ).rejects.toThrow("Rollback");
  expect(await state()).toEqual(before);
  const member = `/api/v1/members/${f.samId}`;
  expect((await f.eve.request("POST", `${member}/deactivate`)).status).toBe(404);
  expect((await f.victor.request("POST", `${member}/deactivate`)).status).toBe(200);
  const after = {
    requests: 0,
    grants: 0,
    previews: 0,
    profiles: 0,
    recipients: 1,
    links: 0,
    consents: 0,
    reviews: 0,
    votes: 1,
  };
  expect(await state()).toEqual(after);
  expect((await decideAs(f, f.luis, id, "approved")).status).not.toBe(200);
  expect((await f.victor.request("POST", `${member}/reactivate`)).status).toBe(200);
  expect(await state()).toEqual(after);
  expect((await core.db.withTenant(tenant, (tx) => prepareKeyUse(tx, core, input))).kind).not.toBe(
    "permitted",
  );
  expect(
    (
      await core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, (tx) =>
        tx.execute(sql`select id from app.key_use_requests where user_id=${f.samId}`),
      )
    ).rows,
  ).toEqual([]);
}, 60000);
