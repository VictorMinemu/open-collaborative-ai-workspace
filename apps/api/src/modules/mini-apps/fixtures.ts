import { randomUUID } from "node:crypto";
import { inspectionExample } from "@ocw/contracts";
import { type SkillsStack, startSkillsStack } from "../../testing-skills";
import { createConversationAccess } from "../chat";
import { createPermissionService } from "../organization";

// Disposable integration fixtures. Browser and production entry points never import this file.
export function miniAppStack() {
  return startSkillsStack({ storage: true, env: { OCW_APP_VIEWER_ORIGIN: "http://viewer.localhost:4999" } });
}
export function fixtureContext(s: Pick<SkillsStack, "stack">) {
  const { core, storage, approvals } = s.stack.built;
  if (!storage) throw new Error("Garage missing");
  return {
    core,
    storage,
    approvals,
    perms: createPermissionService(core),
    conversations: createConversationAccess(core),
  };
}
export const privateInput = () => ({
  requestId: randomUUID(),
  manifest: inspectionExample.manifest,
  source: inspectionExample.source,
});

import type { MiniAppCollection, MiniAppManifest, MiniAppTarget } from "@ocw/contracts";
import { stageMiniAppVersion } from "./drafts";

// These fixtures exercise projection and storage prior to review registration. Full publication tests
// and browser journeys use the human approval endpoint. No fixture data is made available to the app.
export async function seedRelease(
  s: SkillsStack,
  input: { manifest: MiniAppManifest; source: string } = privateInput(),
) {
  const ctx = fixtureContext(s);
  const draft = await stageMiniAppVersion(
    ctx,
    { organizationId: s.orgA, userId: s.anaId },
    { ...input, requestId: randomUUID() },
  );
  const { appId, versionId, digest, manifest } = draft;
  const releaseId = randomUUID(),
    reviewId = randomUUID(),
    approvalId = randomUUID();
  const q = (text: string, values: unknown[]) => s.su.query(text, [s.orgA, appId, ...values]);
  await s.su.query(
    "insert into app.approval_requests(organization_id,id,kind,mode,resource_type,resource_id,action_hash,requested_for_user_id,status,decided_by,expires_at) values($1,$2,'mini_app.publish','server_apply','mini_app_review',$3,$4,$5,'applied',$6,now()+interval '1 hour')",
    [s.orgA, approvalId, reviewId, digest, s.anaId, s.samId],
  );
  await q(
    "insert into app.mini_app_reviews(organization_id,app_id,id,version_id,requested_by,approval_id,kind,status,request,impact,plan_hash,policy_hash,data_revision,audience_revision,expires_at) values($1,$2,$3,$4,$5,$6,'publish','approved','{}','{}',$7,$8,0,0,now()+interval '1 day')",
    [reviewId, versionId, s.anaId, approvalId, digest, digest],
  );
  await q(
    "insert into app.mini_app_releases(organization_id,app_id,id,version_id,approval_id,published_by,generation) values($1,$2,$3,$4,$5,$6,1)",
    [releaseId, versionId, approvalId, s.samId],
  );
  for (const collection of manifest.collections)
    await q(
      "insert into app.mini_app_collections(organization_id,app_id,id,source,mode) values($1,$2,$3,$4,$5)",
      [collection.id, collection.source.kind, collection.mode],
    );
  await q("insert into app.mini_app_heads(organization_id,app_id,release_id,generation) values($1,$2,$3,1)", [
    releaseId,
  ]);
  for (const state of ["pending", "published"])
    await q("update app.mini_app_drafts set state=$3 where organization_id=$1 and app_id=$2", [state]);
  return { scope: { appId, releaseId, digest, generation: 1 }, manifest, versionId };
}

export async function grantFixture(
  s: Pick<SkillsStack, "orgA" | "su" | "samId">,
  appId: string,
  target: MiniAppTarget,
  collections: MiniAppCollection[],
  rights = { write: true, export: true },
) {
  const grant = randomUUID();
  await s.su.query(
    "insert into app.mini_app_grants(organization_id,app_id,id,target_kind,target_id,granted_by) values($1,$2,$3,$4,$5,$6)",
    [s.orgA, appId, grant, target.kind, target.id, s.samId],
  );
  for (const c of collections) {
    const recipient = c.source.kind === "submissions";
    await s.su.query(
      "insert into app.mini_app_rights(organization_id,app_id,grant_id,collection_id,can_write,can_export,recipient) values($1,$2,$3,$4,$5,$6,$7)",
      [s.orgA, appId, grant, c.id, !recipient && rights.write, !recipient && rights.export, recipient],
    );
  }
  return grant;
}

export async function grantedRelease(s: SkillsStack, input?: { manifest: MiniAppManifest; source: string }) {
  const release = await seedRelease(s, input);
  const grantId = await grantFixture(
    s,
    release.scope.appId,
    { kind: "team", id: s.sales },
    release.manifest.collections,
  );
  return { ...release, grantId };
}

export async function seedDocument(
  s: Pick<SkillsStack, "su" | "orgA">,
  appId: string,
  collectionId: string,
  userId: string,
  body: unknown,
) {
  const id = randomUUID();
  const value = JSON.stringify(body);
  await s.su.query(
    "insert into app.mini_app_documents(organization_id,app_id,collection_id,id,author_id,body,bytes) values($1,$2,$3,$4,$5,$6::jsonb,$7)",
    [s.orgA, appId, collectionId, id, userId, value, Buffer.byteLength(value)],
  );
  return id;
}

import { SessionList } from "@ocw/contracts";
import { TestClient } from "../../testing";
import { ok } from "../../testing-skills";

export async function appSession(
  s: SkillsStack,
  who: "ana" | "mia" | "sam" | "lia" | "leo" = "ana",
  client = s[who],
) {
  const sessions = SessionList.parse(await ok(client.request("GET", "/api/v1/me/sessions")));
  const current = sessions.sessions.find((row) => row.current);
  if (!current) throw new Error("No current fixture session");
  return {
    userId: s[(who + "Id") as "anaId" | "miaId" | "samId" | "liaId" | "leoId"],
    organizationId: who === "leo" ? s.orgB : s.orgA,
    sessionId: current.id,
    clientKind: current.clientKind,
    name: "Fixture",
    email: "fixture@example.test",
  };
}
export async function secondAna(s: SkillsStack) {
  const client = new TestClient(s.stack.baseUrl);
  await ok(
    client.request("POST", "/api/auth/sign-in/email", {
      email: "ana-skills@example.test",
      password: "another-long-password",
    }),
  );
  return client;
}
