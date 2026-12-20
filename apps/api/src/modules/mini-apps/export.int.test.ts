import { randomUUID } from "node:crypto";
import { type MiniAppMount, sampleVisit } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import { inspectionBoard } from "../../testing-mini-app-boards";
import type { SkillsStack } from "../../testing-skills";
import {
  appSession,
  fixtureContext,
  grantedRelease,
  grantFixture,
  miniAppStack,
  seedDocument,
} from "./fixtures";
import { openMiniAppMount } from "./mounts";
import { appRoute, currentRelease, decideAs, proposeAs } from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

function download(
  mount: MiniAppMount,
  id: string,
  extra: Record<string, unknown> = {},
  client = "" as "" | "ana" | "leo" | "mia" | "none",
  origin = WEB_ORIGIN,
) {
  const { handle, mountId, scope } = mount;
  return fetch(s.stack.baseUrl + appRoute(scope.appId) + "/export", {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      ...(client === "none" ? {} : { cookie: s[client || "ana"].cookieHeader }),
    },
    body: JSON.stringify({
      handle,
      mountId,
      scope,
      collectionId: id,
      query: { fields: ["site", "due"] },
      ...extra,
    }),
  });
}
it("exports the selected columns from authorized records only, with no input escape or cross-session reuse", async () => {
  const { scope, manifest, grantId } = await grantedRelease(s);
  const { id } = manifest.collections[0]!;
  const ctx = fixtureContext(s);
  await seedDocument(s, scope.appId, id, s.anaId, {
    ...sampleVisit,
    site: "+West",
    report: "NEVER-IN-EXPORT",
  });
  await seedDocument(s, scope.appId, id, s.miaId, { ...sampleVisit, site: "Wrong month", due: "2027-01-05" });
  const mount = await openMiniAppMount(ctx, await appSession(s), scope);
  const res = await download(mount, id, {
    query: { fields: ["due", "site"], where: [{ field: "due", op: "month", value: "2026-12" }] },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/csv");
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(res.headers.get("content-disposition")).toBe('attachment; filename="mini-app.csv"');
  expect(await res.text()).toBe('"Visit date","Site"\r\n"2026-12-19","Text: +West"\r\n');
  for (const extra of [
    { rows: [{ site: "False" }] },
    { header: "My site" },
    { filename: "local.csv" },
    { query: { fields: ["private"] } },
  ]) {
    expect((await download(mount, id, extra)).ok).toBe(false);
  }
  for (const who of ["leo", "mia", "none"] as const)
    expect((await download(mount, id, {}, who)).ok).toBe(false);
  expect((await download(mount, id, {}, "ana", "null")).ok).toBe(false);
  await s.su.query("update app.mini_app_rights set can_export=false where grant_id=$1", [grantId]);
  expect((await download(mount, id)).ok).toBe(false);
  const read = await openMiniAppMount(ctx, await appSession(s), scope);
  expect((await download(read, id)).ok).toBe(false);
});
it("returns a complete approved board projection or nothing after a source change", async () => {
  const board = await inspectionBoard(s);
  const review = await proposeAs(s.ana, { ...board.example, requestId: randomUUID() });
  expect((await decideAs(s.sam, review)).status).toBe("applied");
  const { scope } = await currentRelease(s, review.appId);
  await grantFixture(s, review.appId, { kind: "team", id: s.sales }, [board.collection]);
  const mount = await openMiniAppMount(fixtureContext(s), await appSession(s), scope);
  const response = await download(mount, board.collection.id);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe('"Site","Visit date"\r\n"West annex","2026-12-19"\r\n');
  expect(
    (await download(mount, board.collection.id, { query: { fields: ["site", "private_note"] } })).ok,
  ).toBe(false);
  await s.sam.request("DELETE", "/api/v1/channels/" + board.id + "/members/user/" + s.anaId);
  expect((await download(mount, board.collection.id)).ok).toBe(false);
});
it("discards every byte after a mid-page revocation even when the first page was already read", async () => {
  const { scope, manifest, grantId } = await grantedRelease(s);
  const { id } = manifest.collections[0]!;
  const values = JSON.stringify({ ...sampleVisit, site: "PAGE-ONE-MUST-NOT-ESCAPE" });
  await s.su.query(
    "insert into app.mini_app_documents(organization_id,app_id,collection_id,author_id,body,bytes) select $1,$2,$3,$4,$5::jsonb,$6 from generate_series(1,55)",
    [s.orgA, scope.appId, id, s.anaId, values, Buffer.byteLength(values)],
  );
  const mount = await openMiniAppMount(fixtureContext(s), await appSession(s), scope);
  const gate = new pg.Client(s.stack.db.superuserUrl);
  await gate.connect();
  let response: Promise<Response>;
  try {
    await gate.query("begin");
    await gate.query("lock table app.mini_app_cursors in share mode");
    response = download(mount, id);
    await expect
      .poll(
        async () =>
          Number(
            (
              await s.su.query(
                "select count(*) from pg_locks where relation='app.mini_app_cursors'::regclass and not granted",
              )
            ).rows[0].count,
          ),
        { timeout: 10000 },
      )
      .toBeGreaterThan(0);
    await s.su.query("update app.mini_app_rights set can_export=false where grant_id=$1", [grantId]);
  } finally {
    await gate.query("rollback");
    await gate.end();
  }
  const result = await response;
  expect(result.ok).toBe(false);
  expect(result.headers.get("content-type")).not.toContain("text/csv");
  expect(await result.text()).not.toMatch(/PAGE-ONE|Site|West annex/);
});
