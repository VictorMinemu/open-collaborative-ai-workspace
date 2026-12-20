import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { searchCall, searchTurn } from "../../testing-search";
import { ok } from "../../testing-skills";
import { loadTurnMemory } from "./memory";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const load = (oneHumanDm = true) =>
  s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
    loadTurnMemory(tx, s.stack.built.memory, {
      agentId: s.nova,
      humanUserId: s.anaId,
      oneHumanDm,
      audience: async () => ({ userIds: [s.anaId, s.miaId], unbounded: false }),
    }),
  );
it("uses the bounded root for legacy notes, preserves the bytes on disk and offers a decided full read", async () => {
  const text = `- Starts here\n${"🙂".repeat(2050)}\n- Out of budget\n`;
  await s.su.query(
    `insert into app.memory_files(id,organization_id,scope_id,path,content,bytes,updated_by_kind)
 values(gen_random_uuid(),$1,$2,'MeMoRy.md',$3,octet_length($3::text),'system')`,
    [s.orgA, s.ids.anaScope, text],
  );
  const dm = await load();
  expect(dm.files[0]).toMatchObject({ scopeKind: "personal", truncated: true, overflow: true });
  expect(Buffer.byteLength(dm.files[0]!.content)).toBeLessThanOrEqual(8192);
  expect(dm.items.map((item) => item.text)).toEqual(["Starts here"]);
  expect(await load(false)).toEqual({ items: [], files: [] });
  const turn = await searchTurn(s, { tools: ["ocw_memory_read"] });
  expect(
    await ok(searchCall(s, "/memory/read", { ...turn, scope: "personal", path: "MEMORY.md" })),
  ).toMatchObject({ file: { content: text, version: 1, overflow: true } });
});
it("does not truncate exactly full roots, splits a saved legacy note and offers authorized navigation outside editable bytes", async () => {
  const text = "f".repeat(8192);
  await s.su.query(
    "update app.memory_files set content=$1,bytes=8192 where scope_id=$2 and lower(path)='memory.md'",
    [text, s.ids.anaScope],
  );
  expect((await load()).files[0]).toMatchObject({ content: text, truncated: false });
  const turn = await searchTurn(s, { tools: ["ocw_memory_save", "ocw_memory_read"] });
  const r = await ok(searchCall(s, "/memories", { ...turn, text: "Remember the next day" }));
  expect(r).toMatchObject({ created: true });
  const head = (await load()).files[0]!;
  expect(head.references?.[0]?.kind).toBe("continuation");
  expect(
    Buffer.byteLength(head.content) + Buffer.byteLength(JSON.stringify(head.references)),
  ).toBeLessThanOrEqual(8192);
  const continuation = await ok(
    searchCall(s, "/memory/read", { ...turn, scope: "personal", path: head.references![0]!.path }),
  );
  expect(head.content + String((continuation.file as Record<string, unknown>).content)).toContain(text);
  expect(JSON.stringify(continuation)).toContain("Remember the next day");
  const saveAgain = () => ok(searchCall(s, "/memories", { ...turn, text: "Remember the next day" }));
  expect(await saveAgain()).toEqual({ memoryId: r.memoryId, created: false });

  // The owner's edit breaks the link to the exact version saved by the agent, even with an identical last line.
  const topic = await ok(
    s.ana.request(
      "GET",
      `/api/v1/memory/scopes/${s.ids.anaScope}/file?path=${encodeURIComponent(head.references![0]!.path)}`,
    ),
  );
  const edited = "Updated by the owner\n- Remember the next day\n";
  await ok(
    s.ana.request("PUT", `/api/v1/memory/files/${topic.id}`, {
      expectedVersion: topic.version,
      content: edited,
    }),
  );
  expect(await saveAgain()).toEqual({ memoryId: r.memoryId, created: true });
  expect(await saveAgain()).toEqual({ memoryId: r.memoryId, created: false });
  expect(await ok(s.ana.request("GET", `/api/v1/memory/files/${topic.id}`))).toMatchObject({
    content: edited,
    version: topic.version + 1,
  });
});
