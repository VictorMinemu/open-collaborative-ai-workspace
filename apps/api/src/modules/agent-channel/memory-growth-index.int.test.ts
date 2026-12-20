import { AgentChannelMemoryReadResponse } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { searchCall, searchTurn } from "../../testing-search";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const delivered = (conversationId?: string) => searchTurn(s, { conversationId, tools: ["ocw_memory_read"] });
const read = async (
  turn: Awaited<ReturnType<typeof delivered>>,
  path: string,
  extra: Record<string, unknown> = {},
) =>
  AgentChannelMemoryReadResponse.parse(
    await ok(searchCall(s, "/memory/read", { ...turn, scope: "personal", path, ...extra })),
  );
it("keeps physical index priority, pages the filtered directory and taints reads of outside names", async () => {
  const opening = await delivered();
  await ok(
    s.ana.request("POST", `/api/v1/memory/scopes/${s.ids.anaScope}/files`, {
      path: "INDEX.md",
      content: "Real, editable index",
    }),
  );
  await s.su.query(
    `insert into app.memory_files(id,organization_id,scope_id,path,content,bytes,updated_by_kind,outside_content)
 select gen_random_uuid(),$1,$2,'topics/'||lpad(i::text,3,'0')||'.md','note',4,'system',i=53 from generate_series(1,53)i`,
    [s.orgA, s.ids.anaScope],
  );
  expect(await read(opening, "INDEX.md")).toMatchObject({ file: { content: "Real, editable index" } });
  expect(await read(opening, "INDEX.md", { view: "index" })).toMatchObject({
    outsideContent: true,
    index: {
      entries: expect.arrayContaining([{ kind: "folder", path: "topics/INDEX.md", label: "topics" }]),
    },
  });
  // The generated root also exposes an outside folder name. Start a fresh turn for the clean first page.
  const turn = await delivered();
  const first = await read(turn, "topics/INDEX.md");
  if (!("index" in first)) throw Error("missing virtual page");
  expect(first.index.entries).toHaveLength(50);
  expect(first.index.cursor).toBeTruthy();
  expect(
    (await s.su.query("select tainted from app.agent_turns where event_id=$1", [turn.eventId])).rows[0]
      .tainted,
  ).toBe(false);
  const next = await read(turn, "topics/INDEX.md", { view: "index", cursor: first.index.cursor });
  expect(next).toMatchObject({
    index: {
      cursor: null,
      entries: expect.arrayContaining([{ kind: "file", path: "053.md", label: "053.md" }]),
    },
    outsideContent: true,
  });
  expect(
    (await s.su.query("select tainted from app.agent_turns where event_id=$1", [turn.eventId])).rows[0]
      .tainted,
  ).toBe(true);
});
it("returns an indistinguishable refusal for missing, denied, stale and foreign directories, then checks Stop", async () => {
  const turn = await delivered(s.conv.ventas);
  const absent = { refused: "not_found" };
  expect(await read(turn, "INDEX.md", { scope: s.ids.miaScope, view: "index" })).toEqual(absent);
  expect(await read(turn, "missing/INDEX.md", { scope: s.ids.teamScope, view: "index" })).toEqual(absent);
  expect(
    await read(turn, "INDEX.md", { scope: s.ids.teamScope, view: "index", cursor: "a".repeat(64) }),
  ).toEqual(absent);
  expect(await read(turn, "INDEX.md", { scope: s.ids.anaScope, view: "index" })).toEqual(absent);
  await s.denyFolder("hr/");
  expect(await read(turn, "hr/INDEX.md", { scope: s.ids.teamScope, view: "index" })).toEqual(absent);
  await s.su.query("update app.agent_turns set stopped_at=clock_timestamp() where event_id=$1", [
    turn.eventId,
  ]);
  expect(
    (
      await searchCall(s, "/memory/read", {
        ...turn,
        scope: s.ids.teamScope,
        path: "INDEX.md",
        view: "index",
      })
    ).status,
  ).toBe(403);
});
