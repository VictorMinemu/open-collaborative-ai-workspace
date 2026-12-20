import { GrowthOrganizeResult } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const text = `First paragraph.\r\n\r\n${"➜".repeat(3011)}\r\n`;
async function legacy(scopeId: string) {
  const { rows } = await s.su.query(
    `
  with f as (insert into app.memory_files(id,organization_id,scope_id,path,content,bytes,updated_by_kind)
    values(gen_random_uuid(),$1,$2,'Memory.md',$3,octet_length($3::text),'system') returning *)
  insert into app.memory_file_revisions(organization_id,scope_id,file_id,path,content,op,author_kind,version)
   select organization_id,scope_id,id,path,content,'create','system',version from f returning file_id`,
    [s.orgA, scopeId, text],
  );
  const id = String(rows[0].file_id);
  const path = `/api/v1/memory/files/${id}`;
  const preview = async () => {
    const plan = GrowthOrganizeResult.parse(
      await ok(s.ana.request("POST", `${path}/organize`, { action: "preview", expectedVersion: 1 })),
    );
    if (plan.kind !== "preview") throw Error("Expected a dry run");
    expect(plan.head + plan.spill.content).toBe(text);
    return plan;
  };
  const confirm = (digest: string, who = s.ana) =>
    who.request("POST", `${path}/organize`, { action: "confirm", expectedVersion: 1, digest });
  const read = () => ok(s.ana.request("GET", path));
  return { id, path, preview, confirm, read };
}

it("leaves the old bytes and revision untouched until a current personal preview is confirmed", async () => {
  const t = await legacy(s.ids.anaScope);
  expect(await t.read()).toMatchObject({ overflow: true, content: text });
  const plan = await t.preview();
  expect(plan.shared).toBe(false);
  expect(await t.preview()).toEqual(plan);
  for (const who of [s.sam, s.mia, s.leo]) expect((await t.confirm(plan.digest, who)).status).toBe(404);
  expect((await t.confirm("0".repeat(64))).status).toBe(409);
  expect(await t.read()).toMatchObject({ overflow: true, content: text, version: 1 });
  const collision = await ok(
    s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, {
      path: plan.spill.path,
      content: "Already here",
    }),
  );
  expect((await t.confirm(plan.digest)).status).toBe(409);
  const next = await t.preview();
  expect(next.spill.path).not.toBe(plan.spill.path);
  const response = await ok(t.confirm(next.digest));
  expect(response).toMatchObject({
    kind: "saved",
    file: {
      content: next.head,
      version: 2,
      references: expect.arrayContaining([
        expect.objectContaining({ kind: "continuation", path: next.spill.path }),
      ]),
    },
  });
  expect((await t.confirm(next.digest)).status).toBe(409);
  expect((await ok(s.ana.request("GET", `/api/v1/memory/files/${collision.id}`))).content).toBe(
    "Already here",
  );
  const topic = await ok(
    s.ana.request("GET", `/api/v1/memory/scopes/${s.ids.anaScope}/file?path=${next.spill.path}`),
  );
  expect(Buffer.from(response.file.content + topic.content)).toEqual(Buffer.from(text));
  expect(
    (await s.su.query("select content from app.memory_file_revisions where file_id=$1 and version=1", [t.id]))
      .rows[0].content,
  ).toBe(text);
});

it("creates one normal shared approval for the exact two destinations with no writes until promotion", async () => {
  const t = await legacy(s.ids.teamScope);
  const plan = await t.preview();
  expect(plan.shared).toBe(true);
  expect((await t.confirm(plan.digest, s.leo)).status).toBe(404);
  const result = await ok(t.confirm(plan.digest));
  expect(result.kind).toBe("proposed");
  expect(await t.read()).toMatchObject({ content: text, version: 1 });
  const path = `/api/v1/approvals/${result.approvalId}`;
  const view = await ok(s.lia.request("GET", path));
  expect(view).toMatchObject({
    kind: "memory.write",
    status: "pending",
    view: { proposal: { base: text, proposed: plan.head, spill: plan.spill } },
  });
  const approve = { outcome: "approved", actionHash: view.actionHash };
  expect((await s.ana.request("POST", `${path}/decision`, approve)).status).not.toBe(200);
  await ok(s.lia.request("POST", `${path}/decision`, approve));
  expect(await t.read()).toMatchObject({ content: plan.head, version: 2 });
  const pair = await s.su.query(
    "select content from app.memory_file_revisions where approval_request_id=$1 order by path",
    [result.approvalId],
  );
  expect(pair.rows.map((r) => r.content).join("")).toBe(text);
});

it("refuses an obsolete version and a missing place for the topic", async () => {
  const t = await legacy(s.ids.orgScope);
  const plan = await t.preview();
  await s.su.query("update app.memory_files set version=2 where id=$1", [t.id]);
  expect((await t.confirm(plan.digest)).status).toBe(409);
  await s.su.query(
    `insert into app.memory_files(id,organization_id,scope_id,path,content,bytes,updated_by_kind)
    select gen_random_uuid(),$1,$2,'quota/'||i||'.md','a',1,'system' from generate_series(1,2000-(select count(*)::int from app.memory_files where scope_id=$2 and deleted_at is null))i`,
    [s.orgA, s.ids.orgScope],
  );
  expect(
    (await s.ana.request("POST", `${t.path}/organize`, { action: "preview", expectedVersion: 2 })).status,
  ).toBe(409);
  expect(await t.read()).toMatchObject({ content: text, version: 2 });
});

it("rejects a newly denied topic without disclosing a destination", async () => {
  const previous = await ok(
    s.ana.request("GET", `/api/v1/memory/scopes/${s.ids.teamScope}/file?path=Memory.md`),
  );
  await s.su.query(
    "update app.memory_files set content=$1,bytes=octet_length($1::text),version=3 where id=$2",
    [text, previous.id],
  );
  const path = `/api/v1/memory/files/${previous.id}/organize`;
  const preview = await ok(s.ana.request("POST", path, { action: "preview", expectedVersion: 3 }));
  await s.denyFolder("topics/");
  const result = await s.ana.request("POST", path, {
    action: "confirm",
    expectedVersion: 3,
    digest: preview.digest,
  });
  expect([403, 404]).toContain(result.status);
  expect(JSON.stringify(result.body)).not.toContain(preview.spill.path);
  expect(
    (await s.su.query("select content from app.memory_files where id=$1", [previous.id])).rows[0].content,
  ).toBe(text);
});
