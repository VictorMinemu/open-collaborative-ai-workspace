import { randomUUID } from "node:crypto";
import { MiniAppDraft, MiniAppMount } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ok, type SkillsStack } from "../../testing-skills";
import { fixtureContext, grantedRelease, miniAppStack, privateInput } from "./fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("fails an interrupted object write before creating a version, leaves independent chat and Files usable and retries cleanly", async () => {
  const ctx = fixtureContext(s);
  const seed = privateInput();
  const request = () => s.ana.request("POST", "/api/v1/mini-apps/drafts", seed);
  const outage = "UnpublishedFailure" + randomUUID().slice(0, 8);
  const observedBefore = s.logs.length;
  const put = vi.spyOn(ctx.storage, "put").mockRejectedValueOnce(new Error(outage));
  try {
    const result = await request();
    expect(put).toHaveBeenCalledTimes(1);
    expect([404, 503]).toContain(result.status);
    expect(JSON.stringify(result.body).includes(outage)).toBe(false);
    expect(
      (await s.su.query("select id from app.mini_app_versions where author_id=$1", [s.anaId])).rows,
    ).toHaveLength(0);
    const quota = await s.ana.request("GET", "/api/v1/me/saved-files/quota");
    expect(quota.status).toBe(200);
    const channel = await ok(
      s.sam.request("POST", "/api/v1/channels", {
        name: "checks-" + randomUUID().slice(0, 7),
        visibility: "private",
      }),
    );
    const path = "/api/v1/conversations/" + channel.id + "/messages";
    const message = await ok(s.sam.request("POST", path, { body: "Storage incident check" }));
    expect(JSON.stringify(await ok(s.sam.request("GET", path + "?limit=10"))).includes(message.id)).toBe(
      true,
    );
  } finally {
    put.mockRestore();
  }
  const created = MiniAppDraft.parse(await ok(request()));
  expect(MiniAppDraft.parse(await ok(request())).versionId).toBe(created.versionId);
  const audit = await s.su.query(
    "select action,metadata from app.audit_events where resource_id=$1 and action='mini_app.draft_created'",
    [created.appId],
  );
  expect(audit.rows).toHaveLength(1);
  expect(s.logs.length).toBeGreaterThan(observedBefore);
  expect((JSON.stringify(audit.rows) + s.logs.join("")).includes(outage)).toBe(false);
});

it("refuses a request when Redis admission fails, without advancing sequence, leaking handles or committing rows", async () => {
  const ctx = fixtureContext(s);
  const { scope } = await grantedRelease(s);
  const path = "/api/v1/mini-apps/" + scope.appId;
  const { mountId, handle } = MiniAppMount.parse(
    await ok(s.ana.request("POST", path + "/mounts", { scope })),
  );
  const token = randomUUID();
  const request = {
    mountId,
    handle,
    scope,
    seq: 1,
    call: { op: "ocw.db.create", alias: "visits", values: { site: "Test appointment", due: "2026-12-04" } },
    confirmation: { id: token, issuedAt: new Date().toISOString() },
  };
  const send = () => s.ana.request("POST", path + "/rpc", request);
  const before = async () =>
    (await s.su.query("select id from app.mini_app_documents where app_id=$1 order by id", [scope.appId]))
      .rows;
  const initial = await before();
  const admission = vi
    .spyOn(ctx.core.bus.pub, "eval")
    .mockRejectedValueOnce(new Error("Admission unavailable"));
  try {
    const rejected = await send();
    expect(rejected.status).toBe(409);
    expect(JSON.stringify(rejected.body).includes(token)).toBe(false);
    expect(await before()).toEqual(initial);
  } finally {
    admission.mockRestore();
  }
  const committed = await ok(send());
  expect(committed.result).toMatchObject({ kind: "saved", version: 1 });
  expect(await before()).toHaveLength(initial.length + 1);
  expect([handle, token].some((value) => s.logs.join("").includes(value))).toBe(false);
});
