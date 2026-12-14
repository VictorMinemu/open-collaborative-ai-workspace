import { AgentChannelSearchResponse } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  SEARCH_CANARIES,
  type SearchWorld,
  searchCall,
  searchTurn,
  startSearchWorld,
} from "../../testing-search";
import { ok } from "../../testing-skills";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});
const run = async (args: unknown) =>
  AgentChannelSearchResponse.parse(await ok(searchCall(s, "/search", args)));

for (const conv of ["dm", "agent", "group", "ventas", "general", "ai"] as const) {
  it(`resolves live readers for ${conv} before returning any message, board record, attachment, saved file or memory`, async () => {
    const solo = conv === "dm" || conv === "agent";
    const open = conv === "general";
    const turn = await searchTurn(s, { conversationId: s.conv[conv], agentId: solo ? s.nova : s.scout });
    const r = await run({ ...turn, query: "quarterly" });
    const ids = r.hits.map((h) => h.id);
    if (solo) {
      expect(ids).toEqual(
        expect.arrayContaining([
          s.ids.anaSaved,
          s.ids.anaMemory,
          s.ids.boardCard,
          s.ids.file,
          s.ids.salesMessage,
        ]),
      );
      expect(r.hidden).toBe(0);
      expect(r.block).not.toContain("hidden because");
    } else {
      expect(r.hidden).toBeGreaterThan(0);
      expect(r.block).toContain(`${r.hidden} hidden because not everyone here can read them`);
      for (const denied of [
        s.ids.anaSaved,
        s.ids.anaMemory,
        "projections.md",
        "saved notebook",
        "private forecast",
        "chat notes",
        "summary for Nova",
      ])
        expect(JSON.stringify(r)).not.toContain(denied);
      if (open) {
        expect(ids).not.toContain(s.ids.file);
        expect(ids).not.toContain(s.ids.salesMessage);
        expect((await run({ ...turn, query: "welcome" })).hits.some((h) => h.where === "#general")).toBe(
          true,
        );
      } else {
        expect(ids).toEqual(expect.arrayContaining([s.ids.salesMessage, s.ids.file, s.ids.boardCard]));
        expect(
          (await run({ ...turn, query: "information", kinds: ["memory"] })).hits.map((h) => h.id),
        ).toContain(s.ids.teamMemory);
      }
    }
    for (const query of [
      SEARCH_CANARIES.private,
      SEARCH_CANARIES.otherOrg,
      SEARCH_CANARIES.miaDm,
      SEARCH_CANARIES.saved,
      SEARCH_CANARIES.memory,
    ]) {
      const missing = await run({ ...turn, query });
      expect(missing).toEqual({ block: "[]", hits: [], hidden: 0 });
    }
  });
}
it("a newly granted AI reader changes visibility during the same turn", async () => {
  const turn = await searchTurn(s, { conversationId: s.conv.ai, agentId: s.scout });
  const input = { ...turn, query: "invoices", kinds: ["file"] };
  expect((await run(input)).hits).toHaveLength(1);
  await s.su.query(
    `insert into app.ai_chat_grants(organization_id,conversation_id,subject_kind,subject_id,level,granted_by)
    values ($1,$2,'user',$3,'view',$4)`,
    [s.orgA, s.conv.ai, s.samId, s.anaId],
  );
  const hidden = await run(input);
  expect(hidden.hidden).toBe(1);
  expect(hidden.hits).toEqual([]);
  expect(hidden.block).not.toContain("report.pdf");
});
