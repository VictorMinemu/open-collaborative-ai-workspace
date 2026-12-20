import { randomUUID } from "node:crypto";
import { AgentCard, type MiniAppScope } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import type { SandboxStack } from "../../testing-sandbox";
import { ok } from "../../testing-skills";
import { appChannel, miniAppAgentStack } from "../agent-channel/mini-app-fixtures";
import { postMiniAppCard } from "./cards";
import { fixtureContext, grantFixture, privateInput } from "./fixtures";
import { currentRelease, decideAs, draftAs, impactAs, proposeAs, requestAs } from "./review-fixtures";

let s: SandboxStack, conversationId: string;
beforeAll(async () => {
  s = await miniAppAgentStack();
  conversationId = await appChannel(s, "inspection-review");
});
afterAll(async () => s?.stop());

function post(appId: string, versionId: string, scope?: MiniAppScope) {
  const ctx = fixtureContext(s);
  return ctx.core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
    postMiniAppCard(tx, ctx, {
      appId,
      versionId,
      releaseId: scope?.releaseId ?? null,
      agentId: s.scoutId,
      userId: s.samId,
      conversationId,
      threadRootId: null,
      eventId: randomUUID(),
    }),
  );
}
const cardPath = (id: string) => "/api/v1/cards/" + id;
const read = async (client: TestClient, id: string) =>
  AgentCard.parse(await ok(client.request("GET", cardPath(id))));

it("keeps the fallback in history and restricts the single draft view to its author or current reviewer", async () => {
  const draft = await draftAs(s.sam);
  const { appId, versionId } = draft;
  const id = await post(appId, versionId);
  expect(await read(s.sam, id)).toMatchObject({
    kind: "mini_app_draft",
    title: "App draft",
    platformOwned: true,
    miniAppDraft: { appId, versionId },
    actions: [],
    fields: [],
  });
  for (const client of [s.victor, s.alex]) {
    const card = await read(client, id);
    expect(card.miniAppDraft).toBeUndefined();
    expect(JSON.stringify(card)).not.toContain(appId);
  }
  expect((await s.eve.request("GET", cardPath(id))).status).toBe(404);
  const history = await ok(s.sam.request("GET", "/api/v1/conversations/" + conversationId + "/messages"));
  const rows = JSON.stringify(history);
  expect(rows).toContain("App draft");
  for (const secret of [appId, versionId, draft.title, draft.sourceHash]) expect(rows).not.toContain(secret);
  const review = await requestAs(
    s.sam,
    await impactAs(s.sam, appId, { kind: "release", versionId, transforms: [] }),
  );
  expect((await read(s.victor, id)).miniAppDraft).toEqual({ appId, versionId });
  expect((await read(s.alex, id)).miniAppDraft).toBeUndefined();
  expect((await decideAs(s.victor, review, "denied")).status).toBe("denied");
  expect((await read(s.victor, id)).miniAppDraft).toBeUndefined();
  await ok(s.sam.request("POST", "/api/v1/mini-apps/drafts/" + versionId + "/discard", {}));
  expect((await read(s.sam, id)).miniAppDraft).toBeUndefined();
});

it("resolves a release only to current grantees, with a new explicit review after replacement", async () => {
  const first = await proposeAs(s.sam);
  const { appId } = first;
  expect((await decideAs(s.victor, first)).status).toBe("applied");
  const member = { ...s, samId: s.victorId };
  const { scope, version } = await currentRelease(member, appId);
  await grantFixture(member, appId, { kind: "person", id: s.samId }, []);
  const grant = await grantFixture(member, appId, { kind: "person", id: s.alexId }, []);
  const id = await post(appId, version.id, scope);
  expect((await read(s.alex, id)).miniApp).toEqual({
    appId,
    releaseId: scope.releaseId,
    state: "current",
    form: false,
  });
  const next = privateInput();
  const second = await proposeAs(s.sam, {
    ...next,
    source: next.source.replace("Inspection visits", "Revised visits"),
    base: scope,
  });
  expect((await decideAs(s.victor, second)).status).toBe("applied");
  expect((await read(s.alex, id)).miniApp).toEqual({ appId, releaseId: scope.releaseId, state: "changed" });
  await s.su.query("delete from app.mini_app_grants where id=$1", [grant]);
  expect((await read(s.alex, id)).miniApp).toBeUndefined();
  expect(
    (await s.alex.request("POST", cardPath(id) + "/decision", { expectedVersion: 1, outcome: "approved" }))
      .status,
  ).not.toBe(200);
  const card = await read(s.sam, id);
  expect(card).toMatchObject({ title: "Mini app", fields: [], actions: [], status: "info", version: 1 });
  expect(JSON.stringify(card)).not.toContain(version.sourceHash);
});
