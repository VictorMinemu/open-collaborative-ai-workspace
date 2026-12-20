import { randomUUID } from "node:crypto";
import { OCW_MCP_PROTOCOL } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { ok } from "../../testing-skills";
import type { McpAuthority } from "./index";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});
it("projects only the selected visible folder and version and excludes personal profile material even from ranking", async () => {
  const source = {
    kind: "client" as const,
    linkId: randomUUID(),
    policyId: randomUUID(),
    generation: 1,
    revision: 1,
  };
  const { teamScope, teamMemory, hrMemory, anaScope, anaMemory, miaMemory, miaScope } = s.ids;
  await ok(
    s.sam.request("POST", "/api/v1/permission-rules", {
      scopeUnitId: s.sales,
      subjectKind: "user",
      subjectId: s.anaId,
      permission: "memory.read",
      effect: "deny",
      pathPrefix: "hr/",
    }),
  );
  const scopes = [teamScope, anaScope, miaScope];
  const ask = (args: unknown, selection = scopes, userId = s.anaId, name = "memory") => {
    const authority: McpAuthority = {
      organizationId: s.orgA,
      userId,
      resolve: async () => ({
        organizationId: s.orgA,
        userId,
        source,
        readers: [userId],
        scopes: ["memory:read", "search:read"],
        resources: selection.map((id) => ({ kind: "scope", id })),
      }),
    };
    return s.stack.built.workspaceMcp.dispatch(
      authority,
      { name, arguments: args },
      { protocol: OCW_MCP_PROTOCOL },
    );
  };
  const note = { op: "read", scopeId: teamScope, noteId: teamMemory, revision: 1 };
  expect(await ask(note)).toEqual({
    status: "ok",
    name: "memory",
    result: { ...note, body: "Shared sales information" },
  });
  expect(await ask({ ...note, revision: 2 })).toEqual({ status: "conflict" });
  for (const patch of [
    { noteId: hrMemory },
    { noteId: anaMemory },
    { scopeId: miaScope, noteId: miaMemory },
    { noteId: randomUUID() },
  ])
    expect(await ask({ ...note, ...patch })).toEqual({ status: "denied" });
  expect(await ask(note, [])).toEqual({ status: "denied" });
  expect(await ask(note, scopes, s.leoId)).toEqual({ status: "denied" });
  expect(await ask({ ...note, scopeId: anaScope, noteId: anaMemory })).toMatchObject({
    status: "ok",
    result: { body: "Quarterly private forecast" },
  });
  const page = await ask({ op: "search", scopeId: teamScope, query: "information", limit: 1 });
  expect(page).toMatchObject({
    status: "ok",
    result: { op: "search", items: [{ scopeId: teamScope, noteId: teamMemory, revision: 1 }], cursor: null },
  });
  expect(JSON.stringify(page)).not.toContain("notes.md");
  expect(await ask({ op: "search", scopeId: teamScope, query: "foldercanary" })).toMatchObject({
    status: "ok",
    result: { items: [], cursor: null },
  });
  await s.su.query("update app.memory_files set path='PROFILE.md' where id=$1", [anaMemory]);
  expect(await ask({ ...note, scopeId: anaScope, noteId: anaMemory })).toEqual({ status: "denied" });
  expect(await ask({ op: "search", scopeId: anaScope, query: "Quarterly" })).toMatchObject({
    status: "ok",
    result: { items: [], cursor: null },
  });
  expect(await ask({ kind: "memory", query: "Quarterly" }, [anaScope], s.anaId, "search")).toMatchObject({
    status: "ok",
    result: { items: [], cursor: null },
  });
});
