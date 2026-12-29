import { randomUUID } from "node:crypto";
import { AgentChannelSearchResponse, BUILTIN_TOOLS, FILE_SEND_FLAGS } from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type SearchWorld, searchCall, searchTurn, startSearchWorld } from "../../testing-search";
import { ok } from "../../testing-skills";
import { conversationSnippets, hybridSearch, readableSet } from "../search";
import { claimToolCall } from "./claim";
import { hitTaints } from "./search-audience";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});
const tainted = async (eventId: string): Promise<boolean> =>
  (await s.su.query("select tainted from app.agent_turns where event_id=$1", [eventId])).rows[0].tainted;
const run = async (args: unknown) =>
  AgentChannelSearchResponse.parse(await ok(searchCall(s, "/search", args)));
async function sideEffect(eventId: string) {
  const { core } = s.stack.built;
  return core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, async (tx) => {
    const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, eventId));
    if (!turn) throw new Error("test turn missing");
    return claimToolCall(tx, core, {
      cell: { organizationId: s.orgA, cellId: "test", credentialId: "env", source: "env" },
      turn,
      tool: BUILTIN_TOOLS.fileSend,
      flags: FILE_SEND_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: null,
      metadata: { eventId },
    });
  });
}
it("human messages, cards and trusted memory do not taint. Every returned file does", async () => {
  for (const [query, kind, expected] of [
    ["entrega", "message", false],
    ["pipeline", "card", false],
    ["private forecast", "memory", false],
    ["invoices", "file", true],
    ["notebook", "file", true],
  ] as const) {
    const turn = await searchTurn(s);
    const r = await run({ ...turn, query, kinds: [kind] });
    expect(r.hits).toHaveLength(1);
    expect(await tainted(turn.eventId)).toBe(expected);
  }
});
it("nothing withheld or outside the answer's limit can taint the turn", async () => {
  const turn = await searchTurn(s, { conversationId: s.conv.ventas, agentId: s.scout });
  const hidden = await run({ ...turn, query: "notebook", kinds: ["file"] });
  expect(hidden.hidden).toBe(1);
  expect(hidden.hits).toHaveLength(0);
  const id = await s.message(s.conv.ventas, "rankneedle ".repeat(50));
  await s.su.query("update app.search_documents set body='rankneedle invoices' where attachment_id=$1", [
    s.ids.file,
  ]);
  const top = await run({ ...turn, query: "rankneedle", kinds: ["message", "file"], limit: 1 });
  expect(top.hits.map((h) => h.id)).toEqual([id]);
  expect(await tainted(turn.eventId)).toBe(false);
  expect((await sideEffect(turn.eventId)).allowed).toBe(true);
});
it("automation items, imports and replies from a tainted generation taint both search and recall", async () => {
  const origin = await searchTurn(s);
  await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [origin.eventId]);
  for (const kind of ["import", "automation_item", "person_request", "mention"] as const) {
    const query = `untrusted${kind.replace("_", "")}`;
    const id = await s.message(s.conv.dm, query);
    await s.su.query("update app.messages set origin_kind=$1,turn_event_id=$2 where id=$3", [
      kind,
      kind === "mention" ? origin.eventId : null,
      id,
    ]);
    for (const path of ["/search", "/search/recall"]) {
      const turn = await searchTurn(s);
      const r = await ok(searchCall(s, path, { ...turn, query }));
      expect(r.block).toContain(query);
      expect(await tainted(turn.eventId)).toBe(true);
      expect(await sideEffect(turn.eventId)).toMatchObject({ allowed: false, reason: "tainted" });
    }
  }
});
it("outside memory taints and a later trusted result never clears the mark", async () => {
  const turn = await searchTurn(s);
  await s.su.query("update app.memory_files set outside_content=true where id=$1", [s.ids.anaMemory]);
  expect((await run({ ...turn, query: "forecast", kinds: ["memory"] })).hits).toHaveLength(1);
  await run({ ...turn, query: "entrega", kinds: ["message"] });
  expect(await tainted(turn.eventId)).toBe(true);
});
it("an edit after selection cannot lose the trust state of the actual snippets", async () => {
  const { core, memory } = s.stack.built;
  const ctx = { organizationId: s.orgA, userId: s.anaId };
  const id = await s.message(s.conv.dm, "snapshotneedle");
  await s.su.query("update app.messages set origin_kind='import' where id=$1", [id]);
  await s.su.query("update app.memory_files set outside_content=true where id=$1", [s.ids.anaMemory]);
  const hits = await core.db.withTenant(ctx, async (tx) => {
    const readable = await readableSet(tx, core, { userId: s.anaId, memory });
    const message = await hybridSearch(tx, core, {
      q: "snapshotneedle",
      kinds: ["message"],
      readable,
      limit: 1,
    });
    const file = await hybridSearch(tx, core, { q: "forecast", kinds: ["memory"], readable, limit: 1 });
    const history = await conversationSnippets(tx, { query: "snapshotneedle" }, [s.conv.dm], []);
    return [...message.hits, ...file.hits, ...history.hits];
  });
  expect(hits).toHaveLength(3);
  await s.su.query("update app.messages set origin_kind=null where id=$1", [id]);
  await s.su.query("update app.memory_files set outside_content=false where id=$1", [s.ids.anaMemory]);
  for (const hit of hits) {
    expect(await core.db.withTenant(ctx, (tx) => hitTaints(tx, [hit]))).toBe(true);
  }
});
it.each(["attachment", "outside_content", "automation_item", "import", "tainted_message"])(
  "a %s read marks the active return turn and prevents side effects on both",
  async (kind) => {
    const opts = { conversationId: s.conv.ventas, agentId: s.scout };
    const source = await searchTurn(s, opts);
    const back = await searchTurn(s, opts);
    const question = await s.message(s.conv.ventas, "Check these documents");
    const chain = (
      await s.su.query(
        `insert into app.agent_chains (organization_id,conversation_id,thread_root_id,root_event_id,root_agent_id,human_user_id)
    values($1,$2,$3,$4,$5,$6) returning id`,
        [s.orgA, s.conv.ventas, s.ids.salesMessage, source.eventId, s.scout, s.anaId],
      )
    ).rows[0].id;
    const hop = (
      await s.su.query(
        `insert into app.agent_chain_hops(organization_id,chain_id,root_agent_id,source_agent_id,target_agent_id,depth,mode,status,source_event_id,question_message_id,idempotency_key,deadline_at)
    values($1,$2,$3,$3,$4,1,'consult','answered',$5,$6,$7,now()+interval '1 minute') returning id`,
        [s.orgA, chain, s.scout, s.nova, source.eventId, question, randomUUID()],
      )
    ).rows[0].id;
    await s.su.query("update app.agent_turns set chain_id=$1,returning_hop_id=$2 where event_id=$3", [
      chain,
      hop,
      back.eventId,
    ]);
    expect(await tainted(back.eventId)).toBe(false);
    if (kind === "attachment") {
      expect((await run({ ...source, query: "invoices", kinds: ["file"] })).hits).toHaveLength(1);
    } else if (kind === "outside_content") {
      await s.su.query("update app.memory_files set outside_content=true where id=$1", [s.ids.teamMemory]);
      const r = await ok(searchCall(s, "/search/memory", { ...source, query: "information" }));
      expect(r.hits).toHaveLength(1);
    } else {
      const query = `returndanger${kind.replace("_", "")}`;
      const id = await s.message(s.conv.ventas, query);
      if (kind === "tainted_message") {
        const origin = await searchTurn(s, opts);
        await s.su.query("update app.agent_turns set tainted=true where event_id=$1", [origin.eventId]);
        await s.su.query("update app.messages set turn_event_id=$1 where id=$2", [origin.eventId, id]);
      } else {
        await s.su.query("update app.messages set origin_kind=$1 where id=$2", [kind, id]);
      }
      const answer = await ok(searchCall(s, "/search/recall", { ...source, query }));
      expect(answer.block).toContain(query);
    }
    for (const { eventId } of [source, back]) {
      expect(await tainted(eventId)).toBe(true);
      expect(await sideEffect(eventId)).toMatchObject({ allowed: false, reason: "tainted" });
    }
  },
);
