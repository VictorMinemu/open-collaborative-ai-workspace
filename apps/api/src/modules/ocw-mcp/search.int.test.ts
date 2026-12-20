import { randomUUID } from "node:crypto";
import { OCW_MCP_PROTOCOL, type OcwMcpTarget } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SEARCH_CANARIES, type SearchWorld, startSearchWorld } from "../../testing-search";
import type { McpAuthority } from "./index";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});
it("intersects every source selection before ranking, including personal files and memory", async () => {
  const source = {
    kind: "client" as const,
    policyId: randomUUID(),
    linkId: randomUUID(),
    generation: 1,
    revision: 1,
  };
  const all: OcwMcpTarget[] = [
    ...Object.values(s.conv).map((id) => ({ kind: "conversation" as const, id })),
    { kind: "scope", id: s.ids.anaScope },
    { kind: "scope", id: s.ids.teamScope },
    { kind: "scope", id: s.ids.miaScope },
    { kind: "saved", id: s.ids.anaSaved },
    { kind: "saved", id: s.ids.miaSaved },
    { kind: "attachment", id: s.ids.file },
  ];
  const search = (
    kind: string,
    resources = all,
    query = "quarterly",
    userId = s.anaId,
    cursor?: string,
    limit = 20,
  ) => {
    const authority: McpAuthority = {
      organizationId: s.orgA,
      userId,
      resolve: async () => ({
        organizationId: s.orgA,
        userId,
        readers: [userId],
        scopes: ["search:read"],
        resources,
        source,
      }),
    };
    return s.stack.built.workspaceMcp.dispatch(
      authority,
      { name: "search", arguments: { query, kind, limit, cursor } },
      { protocol: OCW_MCP_PROTOCOL },
    );
  };
  for (const [kind, id] of [
    ["message", s.ids.salesMessage],
    ["file", s.ids.anaSaved],
    ["file", s.ids.file],
    ["memory", s.ids.anaMemory],
    ["card", s.ids.boardCard],
  ] as const) {
    const page = await search(kind);
    expect(page).toMatchObject({ status: "ok", name: "search" });
    expect(JSON.stringify(page)).toContain(id);
    expect(JSON.stringify(page)).not.toContain("projections.md");
    expect(await search(kind, [])).toMatchObject({ status: "ok", result: { items: [], cursor: null } });
    for (const canary of [
      SEARCH_CANARIES.private,
      SEARCH_CANARIES.miaDm,
      SEARCH_CANARIES.memory,
      SEARCH_CANARIES.saved,
      SEARCH_CANARIES.otherOrg,
    ]) {
      expect(await search(kind, all, canary)).toMatchObject({ status: "ok", result: { items: [] } });
    }
  }
  expect(JSON.stringify(await search("memory", all, SEARCH_CANARIES.memory, s.miaId))).toContain(
    s.ids.miaMemory,
  );
  expect(JSON.stringify(await search("file", all, SEARCH_CANARIES.saved, s.miaId))).toContain(s.ids.miaSaved);
  const page = await search("message", all, "quarterly", s.anaId, undefined, 1);
  if (page.status !== "ok" || page.name !== "search" || !page.result.cursor)
    throw Error("Expected a signed cursor");
  const cursor = page.result.cursor;
  expect(await search("message", all, "quarterly", s.miaId, cursor, 1)).toEqual({ status: "denied" });
  expect(
    await search("message", [{ kind: "conversation", id: s.conv.ventas }], "quarterly", s.anaId, cursor, 1),
  ).toEqual({ status: "denied" });
  expect(await search("message", all, "quarterly", s.anaId, cursor, 1)).toMatchObject({ status: "ok" });
});
