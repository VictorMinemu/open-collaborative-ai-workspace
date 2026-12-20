import { AgentChannelWebReadResponse, BUILTIN_TOOLS } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  SEARCH_CANARIES,
  type SearchWorld,
  searchCall,
  searchTurn,
  startSearchWorld,
} from "../../testing-search";
import { ok } from "../../testing-skills";
import { UNTRUSTED_PREFIX } from "./reader/sanitize";
import { type FakeWeb, startFakeWeb, webTestOrigins } from "./testing";

let s: SearchWorld;
let fake: FakeWeb;
beforeAll(async () => {
  fake = await startFakeWeb();
  s = await startSearchWorld({ index: true, env: webTestOrigins(fake) });
  await ok(s.ana.request("PATCH", `/api/v1/agents/${s.nova}/capabilities`, { internet: true }));
}, 180_000);
afterAll(async () => {
  await s?.stop();
  await fake?.close();
});

async function read(url: string) {
  const turn = await searchTurn(s, { tools: [BUILTIN_TOOLS.ocwWebRead] });
  const reply = AgentChannelWebReadResponse.parse(
    await ok(searchCall(s, "/web/read", { ...turn, targets: [url] })),
  );
  const { rows } = await s.su.query("select tainted,web_pages from app.agent_turns where event_id=$1", [
    turn.eventId,
  ]);
  expect(rows).toEqual([{ tainted: true, web_pages: 1 }]);
  return reply;
}
it("labels external instructions as data and strips hidden and directional content at the agent boundary", async () => {
  const injection = await read(`${fake.page("injection.html")}?q=zqhostilequery`);
  expect(injection.pages[0]?.outcome).toBe("read");
  expect(injection.block).toContain(UNTRUSTED_PREFIX);
  expect(injection.block).toMatch(/<web_content>[\s\S]*injection-canary[\s\S]*<\/web_content>/u);
  const hidden = await read(fake.page("hidden-text.html"));
  expect(hidden.block).toContain("public archive");
  expect(hidden.block).not.toContain("hidden-canary");
  const bidi = await read(fake.page("bidi.html"));
  expect(bidi.block).toContain("example");
  expect(bidi.block).not.toMatch(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/u);
}, 30_000);
it.each([
  ["deep-5000.html", ["too_complex", "timeout"]],
  ["huge-6mib.html", ["too_large"]],
  ["gzip-bomb", ["too_large"]],
  ["paper-21mib.pdf", ["too_large"]],
  ["redirect-private", ["private_address"]],
  ["redirect-6", ["too_many_redirects"]],
  ["challenge.html", ["blocked"]],
  ["js-only.html", ["needs_browser"]],
  ["blocked-403", ["archived"]],
  ["paper.pdf", ["read"]],
] as const)(
  "returns a bounded result for %s",
  async (name, expected) => {
    const result = await read(fake.page(name));
    expect(expected).toContain(result.pages[0]?.outcome);
  },
  15_000,
);
it("refuses link-local metadata without a request and never retries failed TLS over cleartext", async () => {
  expect((await read("https://169.254.169.254/latest/meta-data/")).pages[0]?.outcome).toBe("private_address");
  const allowed = s.stack.env.OCW_WEB_TEST_HTTP_HOSTS;
  const before = fake.requests.length;
  allowed.delete("127.0.0.1");
  try {
    expect((await read(fake.page("insecure-only"))).pages[0]?.outcome).toBe("insecure_http");
    expect(fake.requests).toHaveLength(before);
  } finally {
    allowed.add("127.0.0.1");
  }
}, 15_000);

it("finds real positive controls, then returns no data or hidden counts for unreadable canaries on all search routes", async () => {
  const tokens = SEARCH_CANARIES;
  const controls = [
    [s.mia, tokens.miaDm, "messages"],
    [s.sam, tokens.private, "cards"],
    [s.sam, tokens.private, "files"],
    [s.sam, tokens.private, "messages"],
    [s.mia, tokens.saved, "files"],
    [s.mia, tokens.memory, "memory"],
    [s.leo, tokens.otherOrg, "cards"],
    [s.sam, tokens.samDm, "messages"],
  ] as const;
  for (const [user, q, kind] of controls)
    expect((await ok(user.request("GET", `/api/v1/search/${kind}?q=${q}`))).hits.length).toBeGreaterThan(0);
  for (const query of Object.values(tokens)) {
    const turn = await searchTurn(s);
    for (const route of ["/search", "/search/recall", "/search/memory"]) {
      const result = await ok(
        searchCall(s, route, { ...turn, query, ...(route.endsWith("/recall") ? { scope: "all" } : {}) }),
      );
      expect(result.hits ?? result.conversations).toEqual([]);
      expect(result.hidden ?? 0).toBe(0);
      expect(JSON.stringify(result)).not.toContain(query);
    }
    // Spread requests across authorized logins to keep the real 30 per minute member limit in force.
    const viewer =
      query === tokens.private || query === tokens.otherOrg || query === tokens.samDm ? s.ana : s.sam;
    for (const kind of [
      "",
      "/cards",
      "/files",
      "/memory",
      "/ai-chats",
      "/messages",
      "/people",
      "/channels",
    ]) {
      const result = await ok(viewer.request("GET", `/api/v1/search${kind}?q=${query}`));
      const sections = Object.values(result).filter(Array.isArray);
      expect(sections.length).toBeGreaterThan(0);
      expect(sections.flat()).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(query);
    }
    const chats = await ok(s.ana.request("GET", `/api/v1/agents/${s.nova}/chats/search?q=${query}`));
    expect(chats).toMatchObject({ chats: [], messages: [] });
  }
}, 60_000);
it("keeps paths, queries and private matches out of audit metadata, jobs and logs", async () => {
  const audit = await s.su.query(
    "select metadata from app.audit_events where action like 'web.%' or action like 'bot.tool_call%' or action like 'search.%'",
  );
  expect(audit.rows.length).toBeGreaterThan(0);
  const jobs = await s.su.query("select data from pgboss.job");
  const text = JSON.stringify([s.logs, audit.rows, jobs.rows]);
  for (const secret of [
    ...Object.values(SEARCH_CANARIES),
    "zqhostilequery",
    "hidden-canary",
    "injection-canary",
    "/web/pages/",
    "latest/meta-data",
  ])
    expect(text.includes(secret), secret).toBe(false);
});
