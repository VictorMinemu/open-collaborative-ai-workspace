import { SearchMessagesResult } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { type SearchWorld, startSearchWorld } from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";
import { ok } from "../../testing-skills";
import { handleSearchEmbed } from "./embed-jobs";

let s: SearchWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startSearchWorld({ env: { OCW_EMBEDDINGS_URL: tei.url } });
  const { rows } = await s.su.query(
    `insert into app.messages(organization_id,conversation_id,seq,author_kind,author_id,created_at,body)
     select $1,$2,5000+n,'user',$3,now() + n*interval '1 second',
       case when n=1 then repeat('pagingterm ',20) else 'pagingterm' end
     from generate_series(1,32) n returning id,seq`,
    [s.orgA, s.conv.ventas, s.anaId],
  );
  const { core } = s.stack.built;
  await handleSearchEmbed(core, createEmbeddingsClient(core.env), {
    organizationId: s.orgA,
    kind: "message",
    id: rows[0].id,
    sourceVersion: 1,
  });
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});

async function page(limit: number, cursor?: string) {
  const query = new URLSearchParams({
    q: "pagingterm",
    in: s.conv.ventas,
    limit: String(limit),
    ...(cursor ? { cursor } : {}),
  });
  return SearchMessagesResult.parse(await ok(s.ana.request("GET", `/api/v1/search/messages?${query}`)));
}

it("keeps the existing message page size when the results include meaning", async () => {
  const first = await page(30);
  expect(first.meaning).toBe(true);
  expect(first.hits).toHaveLength(30);
  expect(first.nextCursor).toBeTruthy();
  const rest = await page(30, first.nextCursor!);
  expect(rest.nextCursor).toBeNull();
  expect(new Set([...first.hits, ...rest.hits].map((h) => h.messageId)).size).toBe(32);
});
it("uses newest-first word pages through a provider outage, even after the provider recovers", async () => {
  tei.state.status = 503;
  const first = await page(2);
  tei.state.status = 200;
  expect(first.meaning ?? false).toBe(false);
  expect(first.hits.map((h) => h.seq)).toEqual([5032, 5031]);
  const next = await page(2, first.nextCursor!);
  expect(next.hits.map((h) => h.seq)).toEqual([5030, 5029]);
});
