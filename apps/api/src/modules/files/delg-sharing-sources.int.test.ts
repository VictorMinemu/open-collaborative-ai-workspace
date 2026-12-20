import { randomUUID } from "node:crypto";
import { MemoryScopeList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { makeNote, shareApi, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("recognizes the exact writer, version and root, with no foreign or legacy metadata", async () => {
  const s = get();
  const note = await makeNote(s.sam, "Notes.txt", "Working/");
  const path = `${shareApi}/source`;
  const query = { ref: { root: "saved", savedFileId: note.id } };
  expect(await ok(s.sam.request("POST", path, query))).toEqual({
    item: { id: note.id, name: "Notes.txt", bytes: note.size, version: 1 },
    canEdit: true,
  });
  for (const who of [s.alex, s.victor, s.eve]) {
    const r = await who.request("POST", path, query);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain(note.name);
  }
  await s.su.query("update app.saved_files set sha256=repeat('0',64) where id=$1", [note.id]);
  expect((await s.sam.request("POST", path, query)).status).toBe(404);
  for (const root of ["shared", "work_zone", "connector", "import"])
    expect((await s.sam.request("POST", path, { ref: { root, id: randomUUID() } })).status).toBe(400);
  expect(
    (await s.sam.request("POST", path, { ref: { root: "sandbox", agentId: s.scoutId, path: "draft.txt" } }))
      .status,
  ).toBe(404);
}, 120000);

it("offers only independently readable, nonpersonal memory under the writer's own policy", async () => {
  const s = get(),
    path = `${shareApi}/source`;
  const scopes = MemoryScopeList.parse(await ok(s.victor.request("GET", "/api/v1/memory/scopes")));
  const org = scopes.scopes.find((row) => row.kind === "org");
  if (!org) throw new Error("No organization notebook");
  const news = await ok(
    s.victor.request("POST", `/api/v1/memory/scopes/${org.id}/files`, {
      path: "news/availability.md",
      content: "Available stock",
    }),
  );
  const query = { ref: { root: "memory", fileId: news.id } };
  expect(await ok(s.victor.request("POST", path, query))).toMatchObject({
    item: { id: news.id, name: "availability.md" },
    canEdit: false,
  });
  expect((await s.sam.request("POST", path, query)).status).toBe(404);
  const personal = await ok(s.sam.request("POST", "/api/v1/agents/personal", {}));
  const scope = await ok(
    s.sam.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId: personal.agent.id }),
  );
  const privateFile = await ok(
    s.sam.request("POST", `/api/v1/memory/scopes/${scope.id}/files`, {
      path: "journal.md",
      content: "Private notes",
    }),
  );
  expect(
    (await s.sam.request("POST", path, { ref: { root: "memory", fileId: privateFile.id } })).status,
  ).toBe(404);
  await s.su.query("update app.memory_files set outside_content=true where id=$1", [news.id]);
  expect((await s.victor.request("POST", path, query)).status).toBe(404);
}, 120000);
