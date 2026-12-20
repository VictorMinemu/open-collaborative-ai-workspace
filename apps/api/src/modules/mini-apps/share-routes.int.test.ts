import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fails, ok, type SkillsStack } from "../../testing-skills";
import { miniAppStack, privateInput, seedRelease } from "./fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("checks fresh scope and exact recipient preview, winning one of two revision claims", async () => {
  const { scope, manifest } = await seedRelease(s);
  const path = "/api/v1/mini-apps/" + scope.appId + "/access";
  const target = { kind: "person", id: s.anaId };
  const grant = {
    target,
    open: true,
    collections: manifest.collections.map((c) => ({
      id: c.id,
      read: true,
      write: true,
      recipient: false,
      export: false,
    })),
  };
  const request = { scope, audienceRevision: 0, action: { kind: "grant", grant } };
  const preview = (body: unknown) => s.sam.request("POST", path + "/preview", body);
  await fails(s.ana.request("POST", path + "/preview", request), 403);
  await fails(s.leo.request("POST", path + "/preview", request), 404);
  await fails(preview({ ...request, scope: { ...scope, appId: randomUUID() } }), 404);
  await fails(
    preview({
      ...request,
      action: { kind: "grant", grant: { ...grant, target: { kind: "team", id: s.orgB } } },
    }),
    404,
  );
  const view = await ok(preview(request));
  expect(view.affected).toBe(1);
  const commit = () => s.sam.request("POST", path, { ...request, preview: view.preview });
  await fails(s.sam.request("POST", path, request), 400);
  await fails(s.sam.request("POST", path, { ...request, preview: "0".repeat(64) }), 409);
  expect((await Promise.all([commit(), commit()])).map((v) => v.status).sort()).toEqual([200, 409]);
  await fails(commit(), 409);
  const other = {
    ...request,
    audienceRevision: 1,
    action: { kind: "grant", grant: { ...grant, target: { kind: "person", id: s.miaId } } },
  };
  const before = await ok(preview(other));
  await ok(s.sam.request("POST", "/api/v1/members/" + s.miaId + "/deactivate", {}));
  await fails(s.sam.request("POST", path, { ...other, preview: before.preview }), 404);
  const remove = { ...request, audienceRevision: 1, action: { kind: "revoke", target } };
  const after = await ok(preview(remove));
  await ok(s.sam.request("POST", path, { ...remove, preview: after.preview }));
  expect(
    (await s.su.query("select id from app.mini_app_grants where app_id=$1", [scope.appId])).rows,
  ).toHaveLength(0);
  const draft = await ok(s.sam.request("POST", "/api/v1/mini-apps/drafts", privateInput()));
  await fails(
    s.sam.request("POST", "/api/v1/mini-apps/" + draft.appId + "/access/preview", {
      ...request,
      scope: { ...scope, appId: draft.appId },
    }),
    404,
  );
});

it("recomputes remaining collection rights after one overlapping grant is revoked", async () => {
  const { scope, manifest } = await seedRelease(s);
  const path = "/api/v1/mini-apps/" + scope.appId + "/access";
  const field = manifest.collections[0]!;
  const person = { kind: "person", id: s.anaId },
    team = { kind: "team", id: s.sales };
  const grant = (target: typeof person, write: boolean) => ({
    kind: "grant",
    grant: {
      target,
      open: true,
      collections: [{ id: field.id, read: true, write, export: write, recipient: false }],
    },
  });
  const change = async (audienceRevision: number, action: unknown) => {
    const body = { scope, audienceRevision, action };
    const view = await ok(s.sam.request("POST", path + "/preview", body));
    const updated = await ok(s.sam.request("POST", path, { ...body, preview: view.preview }));
    expect(updated.audienceRevision).toBe(audienceRevision + 1);
    expect(updated.effective).toEqual(view.effective);
    return updated;
  };
  await change(0, grant(person, true));
  await change(1, grant(team, false));
  const removed = await change(2, { kind: "revoke", target: person });
  expect(removed).toMatchObject({ retained: 1, affected: 1 });
  expect(removed.effective).toContainEqual({ id: field.id, readers: 1, writers: 0, exporters: 0 });
  const ended = await change(3, { kind: "revoke", target: team });
  expect(ended.retained).toBe(0);
  expect(ended.effective).toContainEqual({ id: field.id, readers: 0, writers: 0, exporters: 0 });
  await fails(s.ana.request("GET", "/api/v1/mini-apps/" + scope.appId), 404);
});
