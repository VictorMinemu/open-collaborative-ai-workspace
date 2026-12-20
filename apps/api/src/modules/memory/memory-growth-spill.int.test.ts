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
it("creates and updates a full root, then splits repeatedly with two real authored revisions per spill", async () => {
  const route = `/api/v1/memory/scopes/${s.ids.anaScope}/files`;
  const content = "á".repeat(4096);
  const root = await ok(s.ana.request("POST", route, { path: "MEMORY.md", content }));
  expect(root).toMatchObject({ bytes: 8192, content, version: 1 });
  const update = `/api/v1/memory/files/${root.id}`;
  const once = await ok(s.ana.request("PUT", update, { expectedVersion: 1, content }));
  expect(once.content).toBe(content);
  const bodies = [`${content}!`, `A\r\n\r\n${"🧭".repeat(2700)} first `, `${"c".repeat(8191)}ñ`];
  const paths = new Set<string>();
  for (const [i, body] of bodies.entries()) {
    const result = await ok(s.ana.request("PUT", update, { expectedVersion: i + 2, content: body }));
    expect(result.bytes).toBeLessThanOrEqual(8192 - 256);
    const {
      rows: [pair],
    } = await s.su.query(
      `select t.path,t.content,t.id,r.author_id as root_author,v.author_id as topic_author
 from app.memory_spill_links l join app.memory_files t on t.id=l.topic_file_id
 join app.memory_file_revisions r on (r.file_id,r.version)=(l.root_file_id,l.root_version)
 join app.memory_file_revisions v on (v.file_id,v.version)=(l.topic_file_id,l.topic_version)
 where l.scope_id=$1 and l.root_file_id=$2 and l.root_version=$3`,
      [s.ids.anaScope, root.id, result.version],
    );
    expect(pair).toMatchObject({ root_author: s.anaId, topic_author: s.anaId });
    expect(Buffer.from(result.content + pair.content).equals(Buffer.from(body))).toBe(true);
    expect(pair.path).toMatch(/^topics\/main-[0-9a-f-]{36}\.md$/u);
    paths.add(pair.path);
    expect((await s.leo.request("GET", `/api/v1/memory/files/${pair.id}`)).status).toBe(404);
  }
  expect(paths.size).toBe(3);
  const created = await ok(
    s.mia.request("POST", `/api/v1/memory/scopes/${s.ids.miaScope}/files`, {
      path: "Memory.md",
      content: `${content}!`,
    }),
  );
  expect(created.bytes).toBe(7936);
  const { core, memory } = s.stack.built;
  await core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    await expect(
      memory.writeFile(
        tx,
        { kind: "user", userId: s.anaId },
        {
          op: "update",
          fileId: root.id,
          expectedVersion: 5,
          content: `${content}!`,
          spill: { path: [...paths][0]!, content: `${"á".repeat(128)}!` },
        },
      ),
    ).rejects.toMatchObject({ code: "memory_path_exists" });
  });
  // One remaining place cannot accommodate a root plus a continuation.
  await s.su.query(
    `insert into app.memory_files(id,organization_id,scope_id,path,content,bytes,updated_by_kind)
    select gen_random_uuid(),$1,$2,'entries/'||i||'.md','note',4,'system' from generate_series(1,1998) i`,
    [s.orgA, s.ids.orgScope],
  );
  const denied = await s.sam.request("POST", `/api/v1/memory/scopes/${s.ids.orgScope}/files`, {
    path: "MEMORY.md",
    content: `${content}!`,
  });
  expect(denied.body?.error).toMatchObject({ code: "memory_scope_full" });
  await s.denyFolder("topics/");
  const team = await ok(
    s.lia.request("POST", `/api/v1/memory/scopes/${s.ids.teamScope}/files`, {
      path: "MEMORY.md",
      content: "original",
    }),
  );
  const write = `/api/v1/memory/files/${team.id}`;
  expect(
    (await s.ana.request("PUT", write, { expectedVersion: 1, content: `${content}!` })).status,
  ).toBeOneOf([403, 404]);
  expect((await ok(s.lia.request("GET", write))).version).toBe(1);
});
