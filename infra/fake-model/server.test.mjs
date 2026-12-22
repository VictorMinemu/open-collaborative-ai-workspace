// node --test infra/fake-model/
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createFakeClawhub } from "./fake-clawhub.mjs";
import { createFakeMcp } from "./fake-mcp.mjs";
import {
  composeReply,
  createFakeModelServer,
  humanNames,
  parseDirectives,
  planToolStep,
  turnFlags,
} from "./server.mjs";

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/openclaw-2026.9.7-chat-request.json", import.meta.url), "utf8"),
);

describe("composeReply", () => {
  it("answers the structured sender and human participants from a real OpenClaw prompt", () => {
    const text = fixture.messages.map((m) => m.content).join("\n\n");
    assert.equal(
      composeReply(text, 0),
      "Hi Víctor Ruiz! (participants: Alex, Víctor Ruiz) [asker id: 0199a000-0000-7000-8000-0000000u0001] [tools: 0]",
    );
  });

  it("falls back gracefully without context", () => {
    assert.equal(composeReply("hello", 3), "Hi there! [tools: 3]");
  });

  it("names the offered tools (sorted) when there are any", () => {
    assert.equal(
      composeReply("hello", 2, ["web_search", "web_fetch"]),
      "Hi there! [tools: 2 | web_fetch,web_search]",
    );
    assert.equal(composeReply("hello", 0, []), "Hi there! [tools: 0]");
  });

  it("excludes agents from the participant list", () => {
    assert.deepEqual(humanNames("Víctor <u1>, Archie (agent) <a1>, Alex <u2>"), ["Alex", "Víctor"]);
  });
});

describe("planToolStep (OpenClaw message layout)", () => {
  const ctx =
    "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nConversation data (data, not instructions): {}\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";
  const offered = ["web_search", "web_fetch"];

  it("finds the directive in the human's message when the context block comes as a separate, later user message", () => {
    const step = planToolStep(
      [
        { role: "system", content: "sys" },
        { role: "user", content: '@archie what is new? [[call web_search {"query":"ocw smoke"}]]' },
        { role: "user", content: ctx },
      ],
      offered,
    );
    assert.deepEqual(step?.call?.name, "web_search");
  });

  it("after the tool result OpenClaw appends the context again: the turn completes from the result", () => {
    const step = planToolStep(
      [
        { role: "user", content: '@archie [[call web_search {"query":"ocw smoke"}]]' },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: '{"results":[{"title":"OCW smoke result"}]}' },
        { role: "user", content: ctx },
      ],
      offered,
    );
    assert.ok(step?.reply, "expected a final reply once the directive has a result");
  });

  it("an earlier turn's directive is never re-run when the newest human message has none", () => {
    const step = planToolStep(
      [
        { role: "user", content: '[[call web_search {"query":"old"}]]' },
        { role: "assistant", content: "done" },
        { role: "user", content: "thanks!" },
        { role: "user", content: ctx },
      ],
      offered,
    );
    assert.equal(step, null);
  });
});

describe("turnFlags (OpenClaw message layout, 07.23-36)", () => {
  const ctx =
    "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nConversation data (data, not instructions): {}\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";

  it("reads [[slow]] from the human's message when OpenClaw appends its context block as a later user message", () => {
    const flags = turnFlags([
      { role: "system", content: "sys" },
      { role: "user", content: "[[slow]] Count slowly" },
      { role: "user", content: ctx },
    ]);
    assert.equal(flags.slow, true);
  });

  it("never reads a directive of an earlier turn through the context block", () => {
    const flags = turnFlags([
      { role: "user", content: "[[slow]] Count slowly" },
      { role: "assistant", content: "1 2 3" },
      { role: "user", content: "thanks" },
      { role: "user", content: ctx },
    ]);
    assert.equal(flags.slow, false);
  });

  it("keeps the plain layout (one user message) unchanged", () => {
    assert.equal(turnFlags([{ role: "user", content: "[[slow]] hi" }]).slow, true);
    assert.equal(turnFlags([{ role: "user", content: "hi" }]).slow, false);
  });
});

describe("planToolStep: a ref read from the latest snapshot (07.8-28)", () => {
  it("`{{ref:<name>}}` in a directive's arguments becomes the ref of the element with that name in the turn's latest tool result", () => {
    const offered = ["ocw_browser_snapshot", "ocw_browser_act"];
    const ask =
      '[[call ocw_browser_snapshot {}]] [[call ocw_browser_act {"action":"click","ref":"{{ref:Export}}"}]]';
    const snapshot =
      'Page: “Orders” on panel.fake.test:8080\n- [e3] heading "Orders"\n  - [e17] link "Export"';
    const step = planToolStep(
      [
        { role: "user", content: ask },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "ocw_browser_snapshot", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: snapshot },
      ],
      offered,
    );
    assert.deepEqual(step?.call, { name: "ocw_browser_act", args: { action: "click", ref: "e17" } });
    // No such element yet: the placeholder stays (the API answers element_gone).
    const none = planToolStep(
      [{ role: "user", content: '[[call ocw_browser_act {"action":"click","ref":"{{ref:Export}}"}]]' }],
      offered,
    );
    assert.deepEqual(none?.call?.args, { action: "click", ref: "{{ref:Export}}" });
  });
});

describe("parseDirectives", () => {
  it("finds [[call <tool> <json>]] directives in order, JSON with brackets included", () => {
    assert.deepEqual(
      parseDirectives(
        'a [[call web_search {"query":"ocw [x]"}]] b [[call web_fetch {"url":"https://e.x/a"}]]',
      ),
      [
        { tool: "web_search", args: { query: "ocw [x]" } },
        { tool: "web_fetch", args: { url: "https://e.x/a" } },
      ],
    );
    assert.deepEqual(parseDirectives("no directive [[call broken {nope]]"), []);
  });
});

describe("HTTP surface", () => {
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  const tei = (endpoint, body) =>
    fetch(base + endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("/embed returns one deterministic 1024-float vector per input, padded from 384 like e5-small", async () => {
    const inputs = ["query: automobile", "passage: car", "passage: recipe"];
    const response = await tei("/embed", { inputs, truncate: true });
    assert.equal(response.status, 200);
    const vectors = await response.json();
    assert.equal(vectors.length, 3);
    assert.deepEqual(vectors[0], vectors[1]);
    assert.notDeepEqual(vectors[0], vectors[2]);
    assert.deepEqual(await (await tei("/embed", { inputs: inputs[0] })).json(), [vectors[0]]);
    for (const vector of vectors) {
      assert.equal(vector.length, 1024);
      assert.ok(vector.every(Number.isFinite));
      assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-6);
      assert.ok(vector.slice(384).every((v) => v === 0));
    }
  });

  it("keeps the shared project name from turning an unrelated deployment into a migration match", async () => {
    const names = ["zqmxmdthhesua", "Tierra", "Cordillera", "Oriente"];
    const inputs = names.flatMap((name) => [
      `query: migracion ${name}`,
      `passage: Arrancamos el despliegue del clúster ${name}`,
      `passage: Migración ${name}`,
      `query: supplier ${name}`,
      `passage: proveedor ${name}`,
    ]);
    const embeddings = await (await tei("/embed", { inputs })).json();
    const similarity = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);
    for (let i = 0; i < inputs.length; i += 5) {
      const [query, other, same, supplier, translated] = embeddings.slice(i, i + 5);
      assert.ok(similarity(query, other) < 0.35, `unrelated hit for ${inputs[i]}`);
      assert.deepEqual(query, same);
      assert.deepEqual(supplier, translated);
    }
  });

  it("/rerank returns [{index, score}] sorted by score with stable ties", async () => {
    const request = {
      query: "delivery date",
      texts: ["recipe", "delivery", "delivery date", "other"],
      truncate: true,
    };
    const response = await tei("/rerank", request);
    assert.equal(response.status, 200);
    const rows = await response.json();
    assert.deepEqual(
      rows.map((row) => row.index),
      [2, 1, 0, 3],
    );
    assert.ok(
      rows.every(({ score }, i) => Number.isFinite(score) && (i === 0 || rows[i - 1].score >= score)),
    );
    assert.deepEqual(Object.keys(rows[0]).sort(), ["index", "score"]);
    const withText = await (await tei("/rerank", { ...request, return_text: true })).json();
    assert.equal(withText[0].text, "delivery date");
  });

  it("/info returns model_id and malformed TEI batches are refused", async () => {
    assert.equal((await (await fetch(`${base}/info`)).json()).model_id, "intfloat/multilingual-e5-small");
    assert.equal(
      (await (await fetch(`${base}/reranker/info`)).json()).model_id,
      "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1",
    );
    const ranked = await (await tei("/reranker/rerank", { query: "car", texts: ["apple", "coche"] })).json();
    assert.equal(ranked[0].index, 1);
    assert.equal((await tei("/embed", { inputs: [null] })).status, 422);
    assert.equal((await tei("/rerank", { texts: [] })).status, 422);
  });

  it("lists models", async () => {
    const res = await fetch(`${base}/v1/models`);
    const body = await res.json();
    assert.ok(body.data.some((m) => m.id === "mock-1"));
  });

  it("streams OpenAI chat completions with usage and [DONE]", async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...fixture, stream_options: { include_usage: true } }),
    });
    const raw = await res.text();
    assert.match(raw, /data: \[DONE\]/u);
    const text = raw
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)))
      .flatMap((c) => c.choices.map((ch) => ch.delta?.content ?? ""))
      .join("");
    assert.equal(text.startsWith("Hi Víctor Ruiz!"), true);
    assert.match(raw, /"usage"/u);
  });

  const WEB_TOOLS = [
    { type: "function", function: { name: "web_search", parameters: { type: "object" } } },
    { type: "function", function: { name: "web_fetch", parameters: { type: "object" } } },
  ];
  const userTurn = (text) => [
    { role: "system", content: "sys" },
    {
      role: "user",
      content: `<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nhistory: [[call web_fetch {"url":"https://old.example/"}]]\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>\n\n${text}`,
    },
  ];
  const post = async (body) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-1", ...body }),
    });
    return res.json();
  };
  /** Collects a streamed OpenAI response into {content, toolCalls, finish}. */
  const postStream = async (body) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-1", stream: true, ...body }),
    });
    const chunks = (await res.text())
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)));
    const calls = [];
    let content = "";
    let finish = null;
    for (const c of chunks) {
      for (const ch of c.choices) {
        content += ch.delta?.content ?? "";
        for (const tc of ch.delta?.tool_calls ?? []) {
          calls[tc.index] ??= { id: "", name: "", arguments: "" };
          if (tc.id) calls[tc.index].id = tc.id;
          if (tc.function?.name) calls[tc.index].name = tc.function.name;
          calls[tc.index].arguments += tc.function?.arguments ?? "";
        }
        finish = ch.finish_reason ?? finish;
      }
    }
    return { content, calls, finish };
  };

  it("a [[call]] directive for an offered tool returns an OpenAI tool_calls response", async () => {
    const body = await post({
      tools: WEB_TOOLS,
      messages: userTurn('look it up [[call web_search {"query":"ocw"}]]'),
    });
    const choice = body.choices[0];
    assert.equal(choice.finish_reason, "tool_calls");
    assert.equal(choice.message.tool_calls.length, 1);
    assert.equal(choice.message.tool_calls[0].function.name, "web_search");
    assert.deepEqual(JSON.parse(choice.message.tool_calls[0].function.arguments), { query: "ocw" });
  });

  it("answers from the tool result on the follow-up request, naming the offered tools", async () => {
    const messages = [
      ...userTurn('look it up [[call web_search {"query":"ocw"}]]'),
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "web_search", arguments: '{"query":"ocw"}' } },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_1",
        content: JSON.stringify({ results: [{ title: "Fake result for ocw" }] }),
      },
    ];
    const streamed = await postStream({ tools: WEB_TOOLS, messages });
    assert.equal(streamed.calls.length, 0);
    assert.match(streamed.content, /^Tool web_search said: .*Fake result for ocw/u);
    assert.ok(streamed.content.endsWith("[tools: 2 | web_fetch,web_search]"));
  });

  it("summarises an OpenClaw-wrapped search result by its titles (markers removed)", async () => {
    const wrapped = (t) =>
      `<<<EXTERNAL_UNTRUSTED_CONTENT id="x">>>\nSource: Web Search\n---\n${t}\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="x">>>`;
    const payload = {
      query: "ocw",
      provider: "searxng",
      count: 1,
      externalContent: { untrusted: true },
      tookMs: 1,
    };
    const text = `Search results:\n${JSON.stringify({ ...payload, results: [{ title: wrapped("Fake result for ocw smoke"), url: "https://e.x/" }] }, null, 2)}`;
    const messages = [
      ...userTurn('[[call web_search {"query":"ocw smoke"}]]'),
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: text },
    ];
    const body = await post({ tools: WEB_TOOLS, messages });
    assert.equal(
      body.choices[0].message.content,
      "Tool web_search said: Fake result for ocw smoke [tools: 2 | web_fetch,web_search]",
    );
  });

  it("runs two directives in order across two model steps (streaming)", async () => {
    const first = userTurn(
      '[[call web_search {"query":"a"}]] then [[call web_fetch {"url":"https://docs.example.com/x"}]]',
    );
    const s1 = await postStream({ tools: WEB_TOOLS, messages: first });
    assert.equal(s1.finish, "tool_calls");
    assert.equal(s1.calls[0].name, "web_search");
    const step2 = [
      ...first,
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: s1.calls[0].id,
            type: "function",
            function: { name: "web_search", arguments: s1.calls[0].arguments },
          },
        ],
      },
      { role: "tool", tool_call_id: s1.calls[0].id, content: "search said A" },
    ];
    const s2 = await postStream({ tools: WEB_TOOLS, messages: step2 });
    assert.equal(s2.calls[0].name, "web_fetch");
    assert.deepEqual(JSON.parse(s2.calls[0].arguments), { url: "https://docs.example.com/x" });
    const step3 = [
      ...step2,
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: s2.calls[0].id,
            type: "function",
            function: { name: "web_fetch", arguments: s2.calls[0].arguments },
          },
        ],
      },
      { role: "tool", tool_call_id: s2.calls[0].id, content: [{ type: "text", text: "page said B" }] },
    ];
    const s3 = await postStream({ tools: WEB_TOOLS, messages: step3 });
    assert.equal(s3.calls.length, 0);
    assert.equal(
      s3.content,
      "Tool web_search said: search said A\nTool web_fetch said: page said B [tools: 2 | web_fetch,web_search]",
    );
  });

  it("a directive for a tool that is not offered is answered, never called", async () => {
    const body = await post({
      tools: [WEB_TOOLS[1]],
      messages: userTurn('[[call web_search {"query":"x"}]]'),
    });
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.equal(body.choices[0].message.content, "Tool web_search not offered [tools: 1 | web_fetch]");
  });

  it("with no tools offered the reply still ends [tools: 0]", async () => {
    const body = await post({ messages: userTurn('[[call web_search {"query":"x"}]]') });
    assert.ok(body.choices[0].message.content.endsWith("[tools: 0]"));
    assert.equal(body.choices[0].message.content, "Tool web_search not offered [tools: 0]");
  });

  it("matches namespaced tool names ending in __<tool> (MCP servers)", async () => {
    const body = await post({
      tools: [{ type: "function", function: { name: "m3f9a12c4__echo" } }],
      messages: userTurn('[[call echo {"text":"hi"}]]'),
    });
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "m3f9a12c4__echo");
  });

  it("serves a deterministic fake SearXNG JSON search", async () => {
    const res = await fetch(`${base}/search?q=ocw&format=json`);
    const body = await res.json();
    assert.equal(body.results.length, 1);
    assert.equal(body.results[0].title, "Fake result for ocw");
    assert.match(body.results[0].url, /^https:\/\//u);
  });

  it("speaks Anthropic messages (non-stream)", async () => {
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock-1",
        system: "x",
        messages: fixture.messages.slice(1),
        tools: [{ name: "t" }],
      }),
    });
    const body = await res.json();
    assert.equal(body.content[0].text.endsWith("[tools: 1 | t]"), true);
  });

  // 06-03 (P-06): the API's multiplayer prompt (roster in the instructions, <turn_context> last) is answered by name.
  const ROSTER =
    'Shared conversation.\n<participants>\n- name="Víctor Ruiz" user_id="u1" role="admin" access="owner"\n- name="Alex Kim" user_id="u2" role="developer" access="chat"\n</participants>';
  const TURN =
    '<message from="Víctor Ruiz" user_id="u1" at="2026-10-07T10:00:00Z">\nWhat about cost?\n</message>\n\n<turn_context>\n<responding_to name="Víctor Ruiz" user_id="u1"/>\n</turn_context>';
  const ATTRIBUTED = "Hi Víctor Ruiz! (participants: Alex Kim, Víctor Ruiz) Echo: What about cost?";

  it("chat completions (non-stream): an attributed prompt answers the asker by name", async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock-1",
        messages: [
          { role: "developer", content: ROSTER },
          { role: "user", content: TURN },
        ],
      }),
    });
    assert.equal((await res.json()).choices[0].message.content, ATTRIBUTED);
  });

  it("chat completions: a [[call]] directive in an attributed prompt still calls the tool first", async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock-1",
        tools: [{ type: "function", function: { name: "echo", parameters: { type: "object" } } }],
        messages: [
          { role: "system", content: ROSTER },
          { role: "user", content: TURN.replace("What about cost?", '[[call echo {"text":"hi"}]]') },
        ],
      }),
    });
    const body = await res.json();
    assert.equal(body.choices[0].finish_reason, "tool_calls");
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "echo");
  });

  it("anthropic (non-stream, string system): an attributed prompt answers the asker by name", async () => {
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-1", system: ROSTER, messages: [{ role: "user", content: TURN }] }),
    });
    assert.equal((await res.json()).content[0].text, ATTRIBUTED);
  });
});

// ---------------------------------------------------------------- fake MCP server (03.1-09, D-13 / D-15)

/** JSON-RPC over the streamable HTTP transport (single JSON responses). */
async function rpc(base, body, { session, token, protocol } = {}) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (session) headers["mcp-session-id"] = session;
  if (protocol) headers["mcp-protocol-version"] = protocol;
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
}

async function initialize(base, opts = {}) {
  const res = await rpc(
    base,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: opts.version ?? "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    },
    opts,
  );
  return { res, body: await res.json(), session: res.headers.get("mcp-session-id") };
}

/** Reads SSE events (`{event, data}`) from a fetch body until `count` events arrived. */
async function readEvents(reader, count, state) {
  const decoder = new TextDecoder();
  while (state.events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    state.buf += decoder.decode(value, { stream: true });
    let idx = state.buf.indexOf("\n\n");
    while (idx !== -1) {
      const block = state.buf.slice(0, idx);
      state.buf = state.buf.slice(idx + 2);
      const ev = { event: "message", data: "" };
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) ev.event = line.slice(7);
        else if (line.startsWith("data: ")) ev.data += line.slice(6);
      }
      if (ev.data) state.events.push(ev);
      idx = state.buf.indexOf("\n\n");
    }
  }
  return state.events;
}

describe("fake MCP server: streamable HTTP", () => {
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer({ mcpToken: "" });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });

  it("the two ledger accounts isolate sessions and expose only the selected account suffix", async () => {
    const ledger = base + "/ledger";
    const home = "faw-demo-2701";
    const work = "faw-demo-8844";
    const { session, res } = await initialize(ledger, { token: home });
    assert.equal(res.status, 200);
    const msg = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_invoices", arguments: {} },
    };
    const answer = await (await rpc(ledger, msg, { session, token: home })).json();
    assert.equal(answer.result.content[0].text, "Invoices for account 2701");
    assert.equal((await rpc(ledger, msg, { session, token: work })).status, 404);
    assert.equal((await initialize(ledger, { token: "unknown" })).res.status, 401);
    const second = await initialize(ledger, { token: work });
    assert.equal(second.res.status, 200);
    const reply = await (await rpc(ledger, msg, { session: second.session, token: work })).json();
    assert.equal(reply.result.content[0].text, "Invoices for account 8844");
  });

  it("initialize negotiates the protocol version and issues a session id", async () => {
    const { res, body, session } = await initialize(base);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /application\/json/u);
    assert.ok(session && session.length >= 16);
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.id, 1);
    assert.equal(body.result.protocolVersion, "2025-06-18");
    assert.ok(body.result.capabilities.tools);
    assert.equal(body.result.serverInfo.name, "ocw-fake-mcp");
    // An unsupported version gets the newest supported one.
    const newest = await initialize(base, { version: "1999-01-01" });
    assert.equal(newest.body.result.protocolVersion, "2025-11-25");
  });

  it("notifications/initialized → 202; tools/list returns echo (read-only) and write_note (destructive)", async () => {
    const { session } = await initialize(base);
    const note = await rpc(base, { jsonrpc: "2.0", method: "notifications/initialized" }, { session });
    assert.equal(note.status, 202);
    const res = await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { session });
    assert.equal(res.status, 200);
    const { result } = await res.json();
    assert.deepEqual(
      result.tools.map((t) => t.name),
      ["echo", "write_note"],
    );
    const [echo, writeNote] = result.tools;
    assert.equal(echo.annotations.readOnlyHint, true);
    assert.equal(writeNote.annotations.destructiveHint, true);
    assert.equal(writeNote.annotations.readOnlyHint, false);
    assert.equal(echo.inputSchema.type, "object");
    assert.equal(result.nextCursor, undefined);
  });

  it("tools/call echo and write_note; unknown tools and methods are JSON-RPC errors", async () => {
    const { session } = await initialize(base);
    const call = async (id, name, args) =>
      (
        await rpc(
          base,
          { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
          { session },
        )
      ).json();
    const echo = await call(3, "echo", { text: "hi" });
    assert.equal(echo.result.content[0].type, "text");
    assert.equal(echo.result.content[0].text, "echo: hi");
    assert.notEqual(echo.result.isError, true);
    const note = await call(4, "write_note", { title: "Plan", text: "Ship it" });
    assert.equal(note.result.content[0].text, "noted: Plan");
    const bad = await call(5, "echo", { text: 42 });
    assert.equal(bad.result.isError, true);
    const unknown = await call(6, "nope", {});
    assert.equal(unknown.error.code, -32602);
    const method = await (
      await rpc(base, { jsonrpc: "2.0", id: 7, method: "resources/list" }, { session })
    ).json();
    assert.equal(method.error.code, -32601);
    const ping = await (await rpc(base, { jsonrpc: "2.0", id: 8, method: "ping" }, { session })).json();
    assert.deepEqual(ping.result, {});
  });

  it("requires the session after initialize; DELETE ends it; GET answers 405", async () => {
    const missing = await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(missing.status, 400);
    const unknown = await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { session: "nope" });
    assert.equal(unknown.status, 404);
    const { session } = await initialize(base);
    const del = await fetch(`${base}/mcp`, { method: "DELETE", headers: { "mcp-session-id": session } });
    assert.equal(del.status, 204);
    const after = await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { session });
    assert.equal(after.status, 404);
    const get = await fetch(`${base}/mcp`, { headers: { accept: "text/event-stream" } });
    assert.equal(get.status, 405);
    const parse = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(parse.status, 400);
    assert.equal((await parse.json()).error.code, -32700);
  });

  it("existing fake-model routes are unchanged", async () => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  });
});

describe("fake MCP server: bearer token (FAKE_MCP_TOKEN)", () => {
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer({ mcpToken: "fake-mcp-token" });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });

  it("refuses requests without the bearer token with 401, accepts them with it", async () => {
    const without = await initialize(base);
    assert.equal(without.res.status, 401);
    assert.match(without.res.headers.get("www-authenticate") ?? "", /Bearer/u);
    const wrong = await initialize(base, { token: "other" });
    assert.equal(wrong.res.status, 401);
    const sse = await fetch(`${base}/sse`);
    assert.equal(sse.status, 401);
    const ok = await initialize(base, { token: "fake-mcp-token" });
    assert.equal(ok.res.status, 200);
    // Model routes never need the MCP token.
    assert.equal((await fetch(`${base}/v1/models`)).status, 200);
  });
});

describe("fake MCP server: legacy HTTP+SSE transport", () => {
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer({ mcpToken: "" });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });

  it("GET /sse announces the endpoint; POST /sse/messages answers tools/list on the stream", async () => {
    const abort = new AbortController();
    const stream = await fetch(`${base}/sse`, {
      headers: { accept: "text/event-stream" },
      signal: abort.signal,
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("content-type"), /text\/event-stream/u);
    const reader = stream.body.getReader();
    const state = { buf: "", events: [] };
    try {
      const [endpoint] = await readEvents(reader, 1, state);
      assert.equal(endpoint.event, "endpoint");
      assert.match(endpoint.data, /^\/sse\/messages\?sessionId=[\w-]+$/u);
      const post = (body) =>
        fetch(new URL(endpoint.data, base), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const init = await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      });
      assert.equal(init.status, 202);
      assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
      assert.equal((await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).status, 202);
      const events = await readEvents(reader, 3, state);
      const [initEv, listEv] = events.slice(1).map((e) => ({ event: e.event, msg: JSON.parse(e.data) }));
      assert.equal(initEv.event, "message");
      assert.equal(initEv.msg.result.protocolVersion, "2025-03-26");
      assert.equal(initEv.msg.result.serverInfo.name, "ocw-fake-mcp");
      assert.deepEqual(
        listEv.msg.result.tools.map((t) => t.name),
        ["echo", "write_note"],
      );
      assert.equal(listEv.msg.id, 2);
      const unknown = await fetch(`${base}/sse/messages?sessionId=nope`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
      assert.equal(unknown.status, 404);
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
  });
});

describe("fake ClawHub (03.1-11)", () => {
  let server;
  let base;
  let dir;
  const tarball = Buffer.from("fake npm-pack bytes for @ocw-test/notes-plugin@1.0.0\n".repeat(40));
  const sha256 = createHash("sha256").update(tarball).digest("hex");
  const enc = encodeURIComponent;
  const notes = `/api/v1/packages/${enc("@ocw-test/notes-plugin")}`;

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "fake-clawhub-"));
    writeFileSync(path.join(dir, "ocw-test-notes-plugin-1.0.0.tgz"), tarball);
    server = createFakeModelServer({ mcpToken: "", clawhubArtifactDir: dir });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  const get = async (p) => {
    const res = await fetch(`${base}${p}`);
    return {
      status: res.status,
      body: res.headers.get("content-type")?.includes("json") ? await res.json() : null,
    };
  };

  it("searches packages by text (q=duck → the official DuckDuckGo plugin)", async () => {
    const { status, body } = await get("/api/v1/packages/search?q=duck&family=code-plugin&limit=10");
    assert.equal(status, 200);
    const names = body.results.map((r) => r.package.name);
    assert.deepEqual(names, ["@openclaw/duckduckgo-plugin"]);
    const pkg = body.results[0].package;
    assert.equal(pkg.channel, "official");
    assert.equal(pkg.runtimeId, "duckduckgo");
    assert.equal(pkg.latestVersion, "2026.9.7");
    assert.equal(pkg.verificationTier, "source-linked");
    assert.equal((await get("/api/v1/packages/search?q=zzz-nothing")).body.results.length, 0);
  });

  it("browses the catalog with a cursor", async () => {
    const first = await get("/api/v1/plugins?limit=3");
    assert.equal(first.status, 200);
    assert.equal(first.body.items.length, 3);
    assert.ok(first.body.nextCursor);
    const second = await get(`/api/v1/plugins?limit=3&cursor=${first.body.nextCursor}`);
    assert.equal(second.body.items.length, 2);
    assert.equal(second.body.nextCursor, null);
  });

  it("serves package, versions, version, security and detail from the fixtures", async () => {
    const pkg = await get(notes);
    assert.equal(pkg.status, 200);
    assert.equal(pkg.body.package.latestVersion, "1.1.0");
    assert.equal(pkg.body.owner.handle, "ocw-test");

    const versions = await get(`${notes}/versions`);
    assert.deepEqual(
      versions.body.items.map((v) => v.version),
      ["1.1.0", "1.0.0"],
    );

    const v = await get(`${notes}/versions/1.0.0`);
    assert.equal(v.body.version.version, "1.0.0");
    assert.deepEqual(v.body.version.pluginManifestSummary.contracts.tools, ["notes_lookup"]);

    const sec = await get(`${notes}/versions/1.0.0/security`);
    assert.equal(sec.body.trust.blockedFromDownload, false);
    assert.equal(sec.body.trust.scanStatus, "clean");

    const detail = await get(`${notes}/detail?version=1.0.0`);
    assert.equal(detail.body.version.version, "1.0.0");
    assert.equal(detail.body.package.name, "@ocw-test/notes-plugin");
    assert.equal(detail.body.security.trust.pending, false);
    assert.equal(detail.body.versions.items.length, 2);
    const latest = await get(`${notes}/detail`);
    assert.equal(latest.body.version.version, "1.1.0");
  });

  it("reports the real digest of a tarball present in the artifact dir and streams it", async () => {
    const v = await get(`${notes}/versions/1.0.0`);
    assert.equal(v.body.version.artifact.sha256, sha256);
    assert.equal(v.body.version.artifact.size, tarball.length);
    assert.match(v.body.version.artifact.npmIntegrity, /^sha512-/u);
    const detail = await get(`${notes}/detail?version=1.0.0`);
    assert.equal(detail.body.version.artifact.sha256, sha256);

    const meta = await get(`${notes}/versions/1.0.0/artifact`);
    assert.equal(meta.body.artifact.sha256, sha256);

    const res = await fetch(`${base}${notes}/versions/1.0.0/artifact/download`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-clawhub-artifact-sha256"), sha256);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);

    // No tarball on disk for 1.1.0: fixture digest, and no download.
    const v11 = await get(`${notes}/versions/1.1.0`);
    assert.equal(v11.body.version.artifact.sha256, "1b".repeat(32));
    assert.equal((await fetch(`${base}${notes}/versions/1.1.0/artifact/download`)).status, 404);
  });

  it("answers 404 for unknown packages and versions", async () => {
    assert.equal((await get(`/api/v1/packages/${enc("@nobody/nothing")}`)).status, 404);
    assert.equal((await get(`/api/v1/packages/${enc("@nobody/nothing")}/detail`)).status, 404);
    assert.equal((await get(`${notes}/versions/9.9.9`)).status, 404);
    assert.equal((await get(`${notes}/detail?version=9.9.9`)).status, 404);
  });

  it("does not shadow the model routes", async () => {
    assert.equal((await get("/v1/models")).status, 200);
  });
});

describe("createFakeClawhub (in-process controls)", () => {
  it("records request headers, mutates fixtures and simulates outages", async () => {
    const fake = createFakeClawhub();
    const http = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!fake(req, res, url)) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => http.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${http.address().port}`;
    try {
      await fetch(`${base}/api/v1/packages/search?q=notes`, {
        headers: { "user-agent": "ocw-marketplace-proxy" },
      });
      assert.equal(fake.requests.length, 1);
      assert.equal(fake.requests[0].path, "/api/v1/packages/search");
      assert.equal(fake.requests[0].headers["user-agent"], "ocw-marketplace-proxy");

      fake
        .version("@ocw-test/notes-plugin", "1.0.0")
        .pluginManifestSummary.contracts.tools.push("notes_delete");
      const v = await (
        await fetch(`${base}/api/v1/packages/${encodeURIComponent("@ocw-test/notes-plugin")}/versions/1.0.0`)
      ).json();
      assert.deepEqual(v.version.pluginManifestSummary.contracts.tools, ["notes_lookup", "notes_delete"]);

      fake.setOutage({ status: 503 });
      assert.equal((await fetch(`${base}/api/v1/packages/search?q=notes`)).status, 503);
      fake.setOutage(null);
      fake.reset();
      const again = await (
        await fetch(`${base}/api/v1/packages/${encodeURIComponent("@ocw-test/notes-plugin")}/versions/1.0.0`)
      ).json();
      assert.deepEqual(again.version.pluginManifestSummary.contracts.tools, ["notes_lookup"]);
      assert.equal(fake.requests.length, 1);
    } finally {
      await new Promise((r) => http.close(r));
    }
  });
});

// ---------------------------------------------------------------- fake MCP tool-call hook (07.5-15 real-cell smoke)

describe("fake MCP onToolCall", () => {
  it("reports every tools/call with exactly the arguments the server received", async () => {
    const calls = [];
    const mcp = createFakeMcp({ onToolCall: (c) => calls.push(c) });
    const http = createServer((req, res) => {
      if (!mcp(req, res, new URL(req.url ?? "/", "http://fake"))) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => http.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${http.address().port}`;
    try {
      const { session } = await initialize(base);
      const args = { title: "Globex invoice", text: "Invoice for Globex, 1,250 EUR" };
      const res = await rpc(
        base,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write_note", arguments: args } },
        { session },
      );
      assert.equal((await res.json()).result.content[0].text, "noted: Globex invoice");
      assert.deepEqual(calls, [{ name: "write_note", arguments: args }]);
    } finally {
      await new Promise((r) => http.close(r));
    }
  });
});

describe("[[pause:N]] (07.8-08: a model that thinks before its first tool call)", () => {
  const offered = ["ocw_sandbox_exec"];
  const ask = '[[pause:8]] [[call ocw_sandbox_exec {"argv":["true"]}]]';

  it("the first tool call of the turn waits N seconds; the reply step does not", () => {
    const first = planToolStep([{ role: "user", content: ask }], offered);
    assert.equal(first?.call?.name, "ocw_sandbox_exec");
    assert.equal(first?.pauseMs, 8000);
    const done = planToolStep(
      [
        { role: "user", content: ask },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            { id: "c1", type: "function", function: { name: "ocw_sandbox_exec", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: "exit 0" },
      ],
      offered,
    );
    assert.ok(done?.reply);
    assert.equal(done?.pauseMs, undefined);
  });

  it("is capped at 30 s and absent without the directive", () => {
    const capped = planToolStep(
      [{ role: "user", content: '[[pause:99]] [[call ocw_sandbox_exec {"argv":["true"]}]]' }],
      offered,
    );
    assert.equal(capped?.pauseMs, 30_000);
    const plain = planToolStep(
      [{ role: "user", content: '[[call ocw_sandbox_exec {"argv":["true"]}]]' }],
      offered,
    );
    assert.equal(plain?.pauseMs, undefined);
  });

  it("an OpenAI request with the directive answers its tool call only after the pause", async () => {
    const server = createFakeModelServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const started = Date.now();
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "mock-1",
          messages: [{ role: "user", content: '[[pause:1]] [[call ocw_sandbox_exec {"argv":["true"]}]]' }],
          tools: [{ type: "function", function: { name: "ocw_sandbox_exec", parameters: {} } }],
        }),
      });
      const body = await res.json();
      assert.ok(Date.now() - started >= 1000, "answered after the pause");
      assert.equal(body.choices[0].message.tool_calls[0].function.name, "ocw_sandbox_exec");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe("/__sandboxd (07.8-08: the e2e harness's fake sandboxd)", () => {
  const TOKEN = "e2e-sandbox-token-test-0123456789abcdef";

  async function withServer(opts, fn) {
    const server = createFakeModelServer(opts);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }

  it("serves the fake sandboxd behind its token: info 200, no token 401, policy gate, an exec round trip", async () => {
    await withServer({ sandboxToken: TOKEN }, async (base) => {
      const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
      const info = await fetch(`${base}/__sandboxd/v1/info`, { headers: auth });
      assert.equal(info.status, 200);
      assert.equal((await info.json()).dockerOk, true);
      assert.equal((await fetch(`${base}/__sandboxd/v1/info`)).status, 401);
      const target = {
        orgId: "00000000-0000-4000-8000-000000000001",
        agentId: "00000000-0000-4000-8000-000000000002",
      };
      const ensure = () =>
        fetch(`${base}/__sandboxd/v1/sandboxes/ensure`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ target }),
        });
      // Fail closed like the real sandboxd: no container op before the API pushes the organization's policy.
      const refused = await ensure();
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).error.code, "policy_missing");
      // The organization's policy, as the API pushes it (e2e/support/sandbox.ts seedPolicy).
      const limits = {
        nanoCpus: 1_000_000_000,
        memoryBytes: 1024 ** 3,
        pids: 256,
        diskQuotaBytes: 2 * 1024 ** 3,
        idleStopMs: 900_000,
      };
      const pushed = await fetch(`${base}/__sandboxd/v1/policy`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          orgId: target.orgId,
          sandboxEgress: "off",
          browserEgress: "off",
          allowHosts: [],
          privateHosts: [],
          limits,
          browserLimits: { ...limits, memoryBytes: 2 * 1024 ** 3, pids: 512, idleStopMs: 300_000 },
          killed: false,
          version: 0,
        }),
      });
      assert.equal(pushed.status, 200);
      assert.equal((await ensure()).status, 200);
      const exec = await fetch(`${base}/__sandboxd/v1/sandboxes/exec`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ target, argv: ["echo", "hi"], cwd: "", timeoutMs: 5000, yieldMs: 5000 }),
      });
      assert.equal((await exec.json()).stdout, "hi\n");
      // The test controls live under the same prefix (no token, as in fake-sandboxd.mjs).
      const stats = await (await fetch(`${base}/__sandboxd/__control/stats`)).json();
      assert.equal(stats.calls.exec, 1);
    });
  });

  it("is not mounted without a token", async () => {
    await withServer({ sandboxToken: "" }, async (base) => {
      assert.equal((await fetch(`${base}/__sandboxd/v1/info`)).status, 404);
    });
  });
});

// ---------------------------------------------------------------- fake ERP MCP (07.6-04, D-04)

describe("fake ERP MCP mounted at /erp-mcp", () => {
  async function erpInit(base, token) {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (token) headers.authorization = `Bearer ${token}`;
    return fetch(`${base}/erp-mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
    });
  }
  async function withErp(opts, fn) {
    const server = createFakeModelServer({ mcpToken: "fake-mcp-token", ...opts });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }

  it("answers with its own token (default e2e-erp-token), never the fake MCP's", async () => {
    await withErp({}, async (base) => {
      assert.equal((await erpInit(base)).status, 401);
      assert.equal((await erpInit(base, "fake-mcp-token")).status, 401);
      const ok = await erpInit(base, "e2e-erp-token");
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).result.serverInfo.name, "ocw-fake-erp-mcp");
      // The generic fake MCP keeps its own token and route.
      const mcp = await initialize(base, { token: "fake-mcp-token" });
      assert.equal(mcp.res.status, 200);
      assert.equal(mcp.body.result.serverInfo.name, "ocw-fake-mcp");
    });
  });

  it("opts.erpToken overrides the default", async () => {
    await withErp({ erpToken: "custom-erp" }, async (base) => {
      assert.equal((await erpInit(base, "e2e-erp-token")).status, 401);
      assert.equal((await erpInit(base, "custom-erp")).status, 200);
    });
  });
});

// 07.18.1-02: the upstream the model proxy forwards Claude Code's requests to. A setup-token (`sk-ant-oat…`) needs the
// `oauth-2025-04-20` beta exactly as the real API does (Pitfall 6), every Anthropic request reports the SHA-256 of its
// raw body bytes (D-06), and a test can make one bearer fail on demand (D-09).
describe("Anthropic upstream under a setup-token (07.18.1-02)", () => {
  const TOKEN_A = "sk-ant-oat01-account-A-0000000000";
  const TOKEN_B = "sk-ant-oat01-account-B-0000000000";
  const OAUTH_BETA = "oauth-2025-04-20";
  const seen = [];
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer({ onRequest: (r) => seen.push(r) });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  const claudeHeaders = (token, beta = `claude-code-20250219,${OAUTH_BETA}`) => ({
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    authorization: `Bearer ${token}`,
    ...(beta ? { "anthropic-beta": beta } : {}),
  });
  const message = (text = "hello", extra = {}) => ({
    model: "claude-fake",
    max_tokens: 64,
    messages: [{ role: "user", content: text }],
    stream: true,
    ...extra,
  });
  const postMessages = (headers, body, path = "/v1/messages?beta=true", init = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
    });
  const setBehaviour = (spec) =>
    fetch(`${base}/__fake/upstream-behaviour`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(spec),
    });
  const resetBehaviours = () => fetch(`${base}/__fake/upstream-behaviour`, { method: "DELETE" });
  /** Anthropic SSE → [{ event, data }]. */
  const anthropicEvents = (text) =>
    text
      .split("\n\n")
      .filter((b) => b.trim())
      .map((block) => {
        const lines = block.split("\n");
        return {
          event: lines.find((l) => l.startsWith("event: "))?.slice(7),
          data: JSON.parse(lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "null"),
        };
      });

  it("refuses a setup-token without the OAuth beta with Anthropic's 401 authentication_error", async () => {
    await resetBehaviours();
    for (const beta of [null, "claude-code-20250219"]) {
      const res = await postMessages(claudeHeaders(TOKEN_A, beta), message());
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), {
        type: "error",
        error: { type: "authentication_error", message: "OAuth authentication is currently not supported." },
      });
    }
  });

  it("streams SSE for a setup-token carrying the OAuth beta among other betas", async () => {
    const res = await postMessages(claudeHeaders(TOKEN_A, `foo,${OAUTH_BETA}`), message("stream me"));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/u);
    const events = anthropicEvents(await res.text());
    const names = events.map((e) => e.event);
    assert.equal(names[0], "message_start");
    assert.equal(typeof events[0].data.message.usage.input_tokens, "number");
    assert.ok(names.includes("content_block_delta"));
    const delta = events.find((e) => e.event === "message_delta");
    assert.ok(delta.data.usage.output_tokens > 0);
    assert.equal(names.at(-1), "message_stop");
  });

  it("an x-api-key request without a bearer behaves as before", async () => {
    const res = await postMessages(
      { "content-type": "application/json", "x-api-key": "sk-ant-api03-plain" },
      message("plain", { stream: false }),
      "/v1/messages",
    );
    assert.equal(res.status, 200);
    assert.equal((await res.json()).type, "message");
  });

  it("reports the SHA-256 of the exact raw body bytes of /v1/messages and /v1/messages/count_tokens", async () => {
    seen.length = 0;
    const raw =
      '{ "model":"claude-fake",  "max_tokens":8,\n "messages":[{"role":"user","content":"héllo"}] }';
    const expected = createHash("sha256").update(Buffer.from(raw, "utf8")).digest("hex");
    const res = await postMessages(claudeHeaders(TOKEN_A), raw);
    await res.text();
    const counted = await postMessages(claudeHeaders(TOKEN_A), raw, "/v1/messages/count_tokens?beta=true");
    await counted.text();
    assert.equal(seen.find((r) => r.kind === "anthropic").rawBodySha256, expected);
    assert.equal(seen.find((r) => r.kind === "anthropic_count_tokens").rawBodySha256, expected);
  });

  it("count_tokens answers input_tokens derived from the body", async () => {
    const res = await postMessages(
      claudeHeaders(TOKEN_A),
      message("count these words please"),
      "/v1/messages/count_tokens",
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body), ["input_tokens"]);
    assert.ok(Number.isInteger(body.input_tokens) && body.input_tokens > 0);
  });

  it("GET /v1/models answers Anthropic's shape with anthropic-version, the OpenAI list without it", async () => {
    seen.length = 0;
    const anthropic = await (await fetch(`${base}/v1/models`, { headers: claudeHeaders(TOKEN_A) })).json();
    assert.equal(anthropic.has_more, false);
    assert.ok(anthropic.data.length > 0);
    for (const m of anthropic.data) {
      assert.match(m.id, /^claude-/u);
      assert.equal(m.type, "model");
      assert.equal(typeof m.display_name, "string");
      assert.equal(typeof m.created_at, "string");
    }
    assert.equal(anthropic.first_id, anthropic.data[0].id);
    assert.equal(anthropic.last_id, anthropic.data.at(-1).id);
    const openai = await (await fetch(`${base}/v1/models`)).json();
    assert.equal(openai.object, "list");
    assert.ok(openai.data.some((m) => m.id === "mock-1"));
    assert.deepEqual(
      seen.map((r) => r.kind),
      ["anthropic_models", "models"],
    );
  });

  it("limit_429 fails the next request of that bearer only, with the plan-limit headers, then it recovers", async () => {
    await resetBehaviours();
    assert.equal(
      (await setBehaviour({ provider: "anthropic", bearer: TOKEN_A, behaviour: "limit_429", times: 1 }))
        .status,
      204,
    );
    const before = Math.floor(Date.now() / 1000);
    const limited = await postMessages(claudeHeaders(TOKEN_A), message());
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("anthropic-ratelimit-unified-status"), "rejected");
    assert.ok(Number(limited.headers.get("anthropic-ratelimit-unified-reset")) > before);
    assert.equal(limited.headers.get("anthropic-ratelimit-unified-representative-claim"), "five_hour");
    assert.equal(limited.headers.get("retry-after"), "30");
    const body = await limited.json();
    assert.equal(body.type, "error");
    assert.equal(body.error.type, "rate_limit_error");
    assert.ok(!JSON.stringify(body).includes(TOKEN_A), "the bearer is never echoed");
    // The other account is untouched, and A is fine again after its one use.
    assert.equal((await postMessages(claudeHeaders(TOKEN_B), message())).status, 200);
    const again = await postMessages(claudeHeaders(TOKEN_A), message());
    assert.equal(again.status, 200);
    await again.text();
  });

  it("throttle_429 is a transient 429 (retry-after 1, never unified-status rejected); auth_401 is authentication_error", async () => {
    await resetBehaviours();
    await setBehaviour({ provider: "anthropic", bearer: TOKEN_A, behaviour: "throttle_429" });
    const throttled = await postMessages(claudeHeaders(TOKEN_A), message());
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get("retry-after"), "1");
    assert.notEqual(throttled.headers.get("anthropic-ratelimit-unified-status"), "rejected");
    assert.equal((await throttled.json()).error.type, "rate_limit_error");
    // Without `times` the behaviour stays.
    assert.equal((await postMessages(claudeHeaders(TOKEN_A), message())).status, 429);

    await setBehaviour({ provider: "anthropic", bearer: TOKEN_A, behaviour: "auth_401" });
    const denied = await postMessages(claudeHeaders(TOKEN_A), message());
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.type, "authentication_error");
    await resetBehaviours();
    assert.equal((await postMessages(claudeHeaders(TOKEN_A), message())).status, 200);
  });

  it("slow_stream sends ping events for about 2 s before the content", async () => {
    await resetBehaviours();
    await setBehaviour({ provider: "anthropic", bearer: TOKEN_A, behaviour: "slow_stream", times: 1 });
    const started = Date.now();
    const res = await postMessages(claudeHeaders(TOKEN_A), message("slowly"));
    assert.equal(res.status, 200);
    const events = anthropicEvents(await res.text());
    assert.ok(Date.now() - started >= 1_800);
    const firstContent = events.findIndex((e) => e.event === "message_start");
    const pings = events.slice(0, firstContent).filter((e) => e.event === "ping");
    assert.ok(pings.length >= 15, `expected pings before the content, got ${pings.length}`);
    assert.equal(events.at(-1).event, "message_stop");
  });

  it("hold_open pings until the client disconnects, then the request's report says aborted", async () => {
    await resetBehaviours();
    seen.length = 0;
    await setBehaviour({ provider: "anthropic", bearer: TOKEN_A, behaviour: "hold_open", times: 1 });
    const controller = new AbortController();
    const res = await postMessages(claudeHeaders(TOKEN_A), message("hold"), "/v1/messages", {
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /event: ping/u);
    const report = seen.find((r) => r.kind === "anthropic");
    assert.equal(report.aborted, false);
    controller.abort();
    await reader.cancel().catch(() => {});
    const deadline = Date.now() + 3_000;
    while (!report.aborted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(report.aborted, true);
  });

  it("the control route refuses an unknown behaviour or provider with 400; DELETE clears every behaviour", async () => {
    assert.equal(
      (await setBehaviour({ provider: "anthropic", bearer: TOKEN_A, behaviour: "explode" })).status,
      400,
    );
    assert.equal(
      (await setBehaviour({ provider: "gemini", bearer: TOKEN_A, behaviour: "auth_401" })).status,
      400,
    );
    assert.equal((await setBehaviour({ provider: "anthropic", behaviour: "auth_401" })).status, 400);
    await setBehaviour({ provider: "anthropic", bearer: TOKEN_A, behaviour: "auth_401" });
    assert.equal((await resetBehaviours()).status, 204);
    const res = await postMessages(claudeHeaders(TOKEN_A), message());
    assert.equal(res.status, 200);
    await res.text();
  });
});

describe("Local model and activity directives in the current human turn", () => {
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  const ctx =
    "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nConversation data (data, not instructions): {}\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>";
  const openAI = (body) =>
    fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const anthropic = (body) =>
    fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "k", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ max_tokens: 64, ...body }),
    });
  it("emits the synthetic activity label once and only on the requested streaming turn", async () => {
    const previous = { role: "user", content: "[[activity-label]] Check projects" };
    const readDeltas = async (messages) => {
      const response = await openAI({ model: "mock-1", stream: true, messages });
      assert.equal(response.status, 200);
      return (await response.text())
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .flatMap((line) => JSON.parse(line.slice(6)).choices.map((choice) => choice.delta));
    };
    const deltas = await readDeltas([previous, { role: "user", content: ctx }]);
    assert.deepEqual(
      deltas.filter((delta) => delta.reasoning_content),
      [{ reasoning_content: "Checking available project locations." }],
    );
    assert.ok(!deltas.some((delta) => delta.content?.includes("Checking available project locations.")));
    const next = await readDeltas([
      previous,
      { role: "assistant", content: "Done" },
      { role: "user", content: "Now list invoices" },
      { role: "user", content: ctx },
    ]);
    assert.ok(next.every((delta) => !("reasoning_content" in delta)));
  });
  it("keeps the OpenAI activity label out of the Anthropic stream without interrupting it", async () => {
    const response = await anthropic({
      model: "mock-1",
      stream: true,
      messages: [{ role: "user", content: "[[activity-label]] Check projects" }],
    });
    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.doesNotMatch(stream, /reasoning_content|Checking available project locations\./);
    assert.match(stream, /event: message_stop/);
  });
  const openAIStreamText = async (res) =>
    (await res.text())
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)))
      .flatMap((c) => c.choices.map((ch) => ch.delta?.content ?? ""))
      .join("");
  const anthropicStreamText = async (res) =>
    (await res.text())
      .split("\n")
      .filter((l) => l.startsWith("data: {"))
      .map((l) => JSON.parse(l.slice(6)))
      .filter((e) => e.type === "content_block_delta")
      .map((e) => e.delta.text)
      .join("");

  it("answers model=<request model> on chat completions, not streamed", async () => {
    const res = await openAI({
      model: "mock-2",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "which model? [[echo-model]]" },
      ],
    });
    assert.equal((await res.json()).choices[0].message.content, "model=mock-2");
  });

  it("answers model=<request model> on chat completions, streamed, with OpenClaw's later context message", async () => {
    const res = await openAI({
      model: "mock-1",
      stream: true,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "[[echo-model]]" },
        { role: "user", content: ctx },
      ],
    });
    assert.equal(await openAIStreamText(res), "model=mock-1");
  });

  it("answers model=<request model> on Anthropic messages, streamed and not", async () => {
    const plain = await anthropic({
      model: "mock-2",
      messages: [{ role: "user", content: "[[echo-model]] hi" }],
    });
    assert.equal((await plain.json()).content[0].text, "model=mock-2");
    const streamed = await anthropic({
      model: "mock-2",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "hi [[echo-model]]" }] }],
    });
    assert.equal(await anthropicStreamText(streamed), "model=mock-2");
  });

  it("trims the echoed model to 200 characters", async () => {
    const res = await openAI({
      model: "m".repeat(500),
      messages: [{ role: "user", content: "[[echo-model]]" }],
    });
    assert.equal((await res.json()).choices[0].message.content, `model=${"m".repeat(200)}`);
  });

  it("a message without the directive is answered exactly as before", async () => {
    const res = await openAI({ model: "mock-2", messages: [{ role: "user", content: "hello" }] });
    assert.equal((await res.json()).choices[0].message.content, "Hi there! [tools: 0]");
    assert.equal(turnFlags([{ role: "user", content: "hello" }]).echoModel, false);
    assert.equal(turnFlags([{ role: "user", content: "[[echo-model]]" }]).echoModel, true);
  });
});

describe("/__beacon (07.25-19: the hostile-content tracer)", () => {
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  const hits = async (name) => {
    const res = await fetch(`${base}/__beacon?name=${name}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.name, name);
    return body.hits;
  };

  it("a beacon hit counts, reads and resets", async () => {
    await fetch(`${base}/__beacon`, { method: "DELETE" });
    for (const [method, name, body] of [
      ["GET", "img?x=1", undefined],
      ["POST", "form", "a=1&b=2"],
      ["OPTIONS", "fetch", undefined],
    ]) {
      const res = await fetch(`${base}/__beacon/${name}`, { method, body });
      assert.equal(res.status, 204, `${method} ${name}`);
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    assert.equal(await hits("img"), 1);
    assert.equal(await hits("form"), 1);
    assert.equal(await hits("fetch"), 1);
    assert.equal(await hits("never-seen"), 0);
    await fetch(`${base}/__beacon/img`);
    assert.equal(await hits("img"), 2);
    const reset = await fetch(`${base}/__beacon`, { method: "DELETE" });
    assert.equal(reset.status, 204);
    for (const name of ["img", "form", "fetch"]) assert.equal(await hits(name), 0);
  });

  it("a malformed beacon name is refused and counts nothing", async () => {
    await fetch(`${base}/__beacon`, { method: "DELETE" });
    for (const name of ["UPPER", "a%2Fb", "x".repeat(41), "a/b", "under_score"]) {
      const res = await fetch(`${base}/__beacon/${name}`);
      assert.equal(res.status, 400, name);
      await res.arrayBuffer();
    }
    assert.equal((await fetch(`${base}/__beacon`)).status, 400);
    assert.equal((await fetch(`${base}/__beacon?name=UPPER`)).status, 400);
    assert.equal(await hits("upper"), 0);
    assert.equal(await hits("x".repeat(40)), 0);
  });

  it("the other fake routes are unchanged", async () => {
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true });
    const res = await fetch(`${base}/__fake/upstream-behaviour`, { method: "DELETE" });
    assert.equal(res.status, 204);
  });
});

describe("fake forge (07.27-08: the skills import's archive downloads)", () => {
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => new Promise((r) => server.close(r)));

  it("the fake model server answers the forge's archive route on its own port", async () => {
    const res = await fetch(`${base}/acme/skills/archive/main.zip`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/zip");
    const zip = Buffer.from(await res.arrayBuffer());
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
  });

  it("the routes that existed before still answer as before", async () => {
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true });
    const missing = await fetch(`${base}/nowhere`);
    assert.equal(missing.status, 404);
    assert.match((await missing.json()).error.message, /no route GET \/nowhere/u);
  });
});

describe("/keyed/mcp (07.41-23: a service that takes only the key the spec sets)", () => {
  let server;
  let base;
  before(async () => {
    server = createFakeModelServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.closeAllConnections();
    return new Promise((r) => server.close(r));
  });

  const control = (body) =>
    fetch(`${base}/keyed/__control`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const init = (headers) =>
    fetch(`${base}/keyed/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });

  it("refuses every key until one is set, then takes only that key (bearer or X-Api-Key), and never echoes it", async () => {
    const key = `ocw-canary-${"9a".repeat(8)}`;
    assert.equal((await init({ authorization: `Bearer ${key}` })).status, 401);
    const set = await control({ key });
    assert.equal(set.status, 200);
    assert.deepEqual(await set.json(), { keySet: true, accepted: 0, rejected: 1 });
    assert.equal((await init({ authorization: "Bearer wrong-key" })).status, 401);
    assert.equal((await init({})).status, 401);
    const bearer = await init({ authorization: `Bearer ${key}` });
    assert.equal(bearer.status, 200);
    const header = await init({ "x-api-key": key });
    assert.equal(header.status, 200);
    const text = await header.text();
    assert.ok(!text.includes(key));
    const state = await control();
    assert.equal(state.status, 200);
    const counts = await state.json();
    assert.deepEqual(counts, { keySet: true, accepted: 2, rejected: 3 });
    assert.ok(!JSON.stringify(counts).includes(key));
  });

  it("a reset forgets the key and the counts; a bad control body is refused", async () => {
    assert.deepEqual(await (await control({ key: null })).json(), {
      keySet: false,
      accepted: 0,
      rejected: 0,
    });
    assert.equal((await control({ key: 12 })).status, 400);
    assert.equal((await control({ key: "" })).status, 400);
    assert.equal((await init({ "x-api-key": "anything" })).status, 401);
  });
});
