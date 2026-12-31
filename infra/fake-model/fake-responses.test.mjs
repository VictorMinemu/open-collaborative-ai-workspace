// node --test infra/fake-model/
// The fake OpenAI Responses API (ChatGPT plan backend, Phase 5): SSE shape, usage, plan preview rules,
// failure directives, slow mode, request capture and the plan catalog.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { PLAN_FORBIDDEN_KEYS, planCatalog } from "./fake-responses.mjs";
import { createFakeModelServer } from "./server.mjs";

const seen = [];
let server;
let base;

before(async () => {
  server = createFakeModelServer({ onRequest: (r) => seen.push(r) });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  seen.length = 0;
});

const PLAN = "Bearer fake-plan-user-1-abc";

/** A minimal request in the shape @ai-sdk/openai 4.0.80 sends for the plan backend. */
const planBody = (text, extra = {}) => ({
  model: "gpt-6-astra",
  input: [
    { role: "developer", content: "You are chatting with Sam in Autofy Labs." },
    { role: "user", content: [{ type: "input_text", text }] },
  ],
  store: false,
  stream: true,
  ...extra,
});

async function post(path, body, auth = PLAN) {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth },
    body: JSON.stringify(body),
  });
}

/** Parses an SSE body into [{event, data}] (data JSON-decoded). */
async function sse(res) {
  const text = await res.text();
  return text
    .split("\n\n")
    .filter((b) => b.trim())
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
      const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
      return { event, data: data === "[DONE]" ? data : JSON.parse(data) };
    });
}

const deltasOf = (events) =>
  events.filter((e) => e.data.type === "response.output_text.delta").map((e) => e.data.delta);

describe("POST /v1/responses (stream)", () => {
  it("streams created, output item, several text deltas and completed with usage; reply echoes the user text", async () => {
    const res = await post("/v1/responses", planBody("Hello there, how are you today?"));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const events = await sse(res);
    const types = events.map((e) => e.data.type);
    assert.equal(types[0], "response.created");
    assert.ok(types.includes("response.output_item.added"));
    assert.ok(types.includes("response.content_part.added"));
    assert.ok(types.includes("response.output_text.done"));
    assert.ok(types.includes("response.output_item.done"));
    assert.equal(types.at(-1), "response.completed");
    for (const e of events) {
      assert.equal(e.event, e.data.type, "event name mirrors the data type");
      assert.equal(typeof e.data.sequence_number, "number");
    }
    const deltas = deltasOf(events);
    assert.ok(deltas.length > 1, "several deltas");
    assert.equal(deltas.join(""), "Echo: Hello there, how are you today?");
    const delta = events.find((e) => e.data.type === "response.output_text.delta").data;
    assert.equal(typeof delta.item_id, "string");
    assert.equal(delta.output_index, 0);
    assert.equal(delta.content_index, 0);
    const completed = events.at(-1).data.response;
    assert.equal(completed.status, "completed");
    assert.equal(typeof completed.usage.input_tokens, "number");
    assert.equal(typeof completed.usage.output_tokens, "number");
    assert.equal(typeof completed.usage.input_tokens_details.cached_tokens, "number");
  });

  it("strips directives from the echo and answers with the last user message", async () => {
    const body = planBody("second question [[note]]");
    body.input.splice(1, 0, { role: "user", content: [{ type: "input_text", text: "first" }] });
    body.input.splice(2, 0, {
      role: "assistant",
      content: [{ type: "output_text", text: "Echo: first" }],
    });
    const events = await sse(await post("/v1/responses", { ...body }));
    assert.equal(deltasOf(events).join(""), "Echo: second question");
  });

  it("[[slow]] emits 40 deltas about 100 ms apart: the echo, then counting to forty", async () => {
    const started = Date.now();
    const events = await sse(await post("/v1/responses", planBody("go [[slow]]")));
    const deltas = deltasOf(events);
    assert.equal(deltas.length, 40);
    assert.equal(deltas.join(""), `Echo: go${Array.from({ length: 40 }, (_, i) => ` ${i + 1}`).join("")}`);
    assert.ok(Date.now() - started >= 3_500, "about 4 s in total");
    assert.equal(events.at(-1).data.type, "response.completed");
  });

  it("[[slow:N]] paces the same 40 deltas over about N seconds (multiplayer queue specs, 06-11)", async () => {
    const started = Date.now();
    const events = await sse(await post("/v1/responses", planBody("go [[slow:6]]")));
    const deltas = deltasOf(events);
    assert.equal(deltas.length, 40);
    assert.equal(deltas.join(""), `Echo: go${Array.from({ length: 40 }, (_, i) => ` ${i + 1}`).join("")}`);
    assert.ok(Date.now() - started >= 5_500, "about 6 s in total");
    assert.equal(events.at(-1).data.type, "response.completed");
  });

  it("[[plan:usage_limit]] streams 3 deltas then response.failed with the SIWC code", async () => {
    const events = await sse(await post("/v1/responses", planBody("hi [[plan:usage_limit]]")));
    assert.equal(deltasOf(events).length, 3);
    const failed = events.at(-1).data;
    assert.equal(failed.type, "response.failed");
    assert.equal(failed.response.error.code, "subscription_sharing_usage_limit_exceeded");
    assert.equal(typeof failed.response.error.message, "string");
  });

  it("admission failures answer before streaming with the documented status and code", async () => {
    const cases = [
      ["[[plan:not_eligible]]", 403, "subscription_sharing_user_not_eligible", null],
      ["[[plan:invalid_user]]", 401, "subscription_sharing_invalid_user", null],
      ["[[plan:unavailable]]", 503, "subscription_sharing_usage_unavailable", null],
      ["[[plan:unsupported:tools]]", 400, "subscription_sharing_unsupported_capability", "tools"],
    ];
    for (const [directive, status, code, param] of cases) {
      const res = await post("/v1/responses", planBody(`hi ${directive}`));
      assert.equal(res.status, status, directive);
      const body = await res.json();
      assert.equal(body.error.code, code);
      assert.equal(body.error.param ?? null, param);
      assert.equal(typeof body.error.message, "string");
    }
  });

  it("plan tokens: store, stream, a system item or any forbidden key is a 400 fake_preview_violation naming it", async () => {
    const violations = [
      [{ store: true }, "store"],
      [{ store: undefined }, "store"],
      [{ stream: false }, "stream"],
      ...PLAN_FORBIDDEN_KEYS.map((k) => [{ [k]: k === "metadata" ? {} : 1 }, k]),
    ];
    for (const [extra, key] of violations) {
      const res = await post("/v1/responses", planBody("hi", extra));
      assert.equal(res.status, 400, key);
      const body = await res.json();
      assert.equal(body.error.code, "fake_preview_violation");
      assert.match(body.error.message, new RegExp(key));
    }
    const withSystem = planBody("hi");
    withSystem.input.unshift({ role: "system", content: "nope" });
    const res = await post("/v1/responses", withSystem);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /system/);
  });

  it("the preview rules apply to plan tokens only", async () => {
    const res = await post(
      "/v1/responses",
      planBody("hi", { store: true, temperature: 0.2 }),
      "Bearer sk-org",
    );
    assert.equal(res.status, 200);
    assert.equal(deltasOf(await sse(res)).join(""), "Echo: hi");
  });

  it("image and file parts add [images:N] and [files:N]", async () => {
    const body = planBody("look");
    body.input[1].content.push(
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      { type: "input_image", image_url: "data:image/png;base64,BBBB" },
      { type: "input_file", filename: "a.pdf", file_data: "data:application/pdf;base64,AAAA" },
    );
    const events = await sse(await post("/v1/responses", body));
    assert.equal(deltasOf(events).join(""), "Echo: look [images:2] [files:1]");
  });
});

describe("GET /v1/models", () => {
  it("a plan bearer gets the plan catalog (slug, display_name, visibility)", async () => {
    const res = await fetch(`${base}/v1/models`, { headers: { authorization: PLAN } });
    assert.deepEqual(await res.json(), planCatalog());
    assert.deepEqual(planCatalog(), {
      models: [
        { slug: "gpt-6-astra", display_name: "GPT-6 Astra", visibility: "list" },
        {
          slug: "gpt-5.6-luna",
          display_name: "GPT-5.6 Luna",
          visibility: "list",
          input_modalities: ["text", "image"],
        },
        { slug: "gpt-internal", visibility: "hide" },
      ],
    });
  });

  it("any other caller keeps the OpenAI-shaped list", async () => {
    const res = await fetch(`${base}/v1/models`);
    const body = await res.json();
    assert.equal(body.object, "list");
    assert.ok(body.data.every((m) => typeof m.id === "string"));
  });
});

describe("request capture (onRequest)", () => {
  it("reports kind, path, headers and body of every model request", async () => {
    await sse(await post("/v1/responses", planBody("capture me")));
    await fetch(`${base}/v1/models`, { headers: { authorization: PLAN } });
    const responses = seen.filter((r) => r.kind === "responses");
    assert.equal(responses.length, 1);
    assert.equal(responses[0].path, "/v1/responses");
    assert.equal(responses[0].headers.authorization, PLAN);
    assert.equal(responses[0].body.store, false);
    assert.ok(seen.some((r) => r.kind === "models" && r.headers.authorization === PLAN));
  });
});

describe("chat completions and Anthropic honour [[slow]] and count images", () => {
  it("chat completions: [[slow]] streams 40 chunks and image parts add [images:N]", async () => {
    const res = await post(
      "/v1/chat/completions",
      {
        model: "mock-1",
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "see [[slow]]" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
          },
        ],
      },
      "Bearer x",
    );
    const text = await res.text();
    const chunks = text
      .split("\n\n")
      .filter((b) => b.startsWith("data: {"))
      .map((b) => JSON.parse(b.slice(6)))
      .filter((c) => c.choices?.[0]?.delta?.content);
    assert.equal(chunks.length, 40);
    assert.match(chunks.map((c) => c.choices[0].delta.content).join(""), /\[images:1\]/);
  });

  it("anthropic: [[slow]] streams 40 text deltas and image blocks add [images:N]", async () => {
    const res = await post(
      "/v1/messages",
      {
        model: "mock-1",
        stream: true,
        max_tokens: 100,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "see [[slow]]" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
            ],
          },
        ],
      },
      "Bearer x",
    );
    const text = await res.text();
    const deltas = text
      .split("\n\n")
      .map((b) =>
        b
          .split("\n")
          .find((l) => l.startsWith("data: "))
          ?.slice(6),
      )
      .filter(Boolean)
      .map((d) => JSON.parse(d))
      .filter((d) => d.type === "content_block_delta");
    assert.equal(deltas.length, 40);
    assert.match(deltas.map((d) => d.delta.text).join(""), /\[images:1\]/);
  });
});

describe("chat completions and Anthropic count file parts (05-12)", () => {
  const streamedText = (text) =>
    text
      .split("\n\n")
      .map((b) =>
        b
          .split("\n")
          .find((l) => l.startsWith("data: {"))
          ?.slice(6),
      )
      .filter(Boolean)
      .map((d) => JSON.parse(d))
      .map((d) => d.choices?.[0]?.delta?.content ?? (d.type === "content_block_delta" ? d.delta.text : ""))
      .join("");

  it("chat completions: a `file` part adds [files:1]", async () => {
    const res = await post(
      "/v1/chat/completions",
      {
        model: "mock-1",
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "read" },
              {
                type: "file",
                file: { filename: "a.pdf", file_data: "data:application/pdf;base64,JVBERg==" },
              },
            ],
          },
        ],
      },
      "Bearer x",
    );
    assert.match(streamedText(await res.text()), / \[files:1\]$/);
  });

  it("anthropic: a `document` block adds [files:1] after any images", async () => {
    const res = await post(
      "/v1/messages",
      {
        model: "claude-sonnet-5-5",
        stream: true,
        max_tokens: 100,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "read" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
              {
                type: "document",
                source: { type: "base64", media_type: "application/pdf", data: "JVBERg==" },
              },
            ],
          },
        ],
      },
      "Bearer x",
    );
    assert.match(streamedText(await res.text()), / \[images:1\] \[files:1\]$/);
  });
});

describe("title requests (05-10): instructions asking for a short title answer `Title: <first three words>`", () => {
  const TITLE = "You name chats. Reply with a short title for the user's message and nothing else.";
  const request =
    "Write the title for this message.\n<request>\nPlan the quarterly offsite agenda\n</request>";

  const textOfSse = (text) =>
    text
      .split("\n\n")
      .map((b) =>
        b
          .split("\n")
          .find((l) => l.startsWith("data: "))
          ?.slice(6),
      )
      .filter((d) => d && d !== "[DONE]")
      .map((d) => JSON.parse(d));

  it("responses: a developer item asking for a title (plan bearer) answers the title, with usage", async () => {
    const res = await post("/v1/responses", {
      model: "gpt-5.6-luna",
      input: [
        { role: "developer", content: TITLE },
        { role: "user", content: [{ type: "input_text", text: request }] },
      ],
      store: false,
      stream: true,
    });
    assert.equal(res.status, 200);
    const events = await sse(res);
    assert.equal(deltasOf(events).join(""), "Title: Plan the quarterly");
    assert.ok(events.at(-1).data.response.usage.output_tokens > 0);
  });

  it("responses: `instructions` asking for a title works too; [[title:…]] forces the exact reply", async () => {
    const res = await post(
      "/v1/responses",
      {
        model: "gpt-5",
        instructions: TITLE,
        input: [{ role: "user", content: [{ type: "input_text", text: "Hi [[title:Overlong]] there" }] }],
        store: false,
        stream: true,
      },
      "Bearer sk-org",
    );
    assert.equal(deltasOf(await sse(res)).join(""), "Overlong");
  });

  it("responses: a request for a title cannot start a tool or echo its refusal", async () => {
    const res = await post(
      "/v1/responses",
      planBody(
        'Compare the public sources. [[web ocw release]] [[call web_read {"targets":["https://example.com"]}]]',
        { instructions: TITLE },
      ),
    );
    const events = await sse(res);
    assert.equal(deltasOf(events).join(""), "Title: Compare the public");
    assert.deepEqual(
      events.at(-1).data.response.output.map((item) => item.type),
      ["message"],
    );
  });

  it("responses: without title instructions the echo is unchanged", async () => {
    const res = await post("/v1/responses", planBody("Plan the quarterly offsite agenda"));
    assert.equal(deltasOf(await sse(res)).join(""), "Echo: Plan the quarterly offsite agenda");
  });

  it("chat completions: a system message asking for a title answers the title", async () => {
    const res = await post(
      "/v1/chat/completions",
      {
        model: "mock-1",
        stream: true,
        messages: [
          { role: "system", content: TITLE },
          { role: "user", content: request },
        ],
      },
      "Bearer x",
    );
    const content = textOfSse(await res.text())
      .map((c) => c.choices?.[0]?.delta?.content ?? "")
      .join("");
    assert.equal(content, "Title: Plan the quarterly");
  });

  it("anthropic: a system prompt asking for a title answers the title; [[slow]] still streams slowly", async () => {
    const body = (text) => ({
      model: "claude-haiku-4-5",
      stream: true,
      max_tokens: 100,
      system: [{ type: "text", text: TITLE }],
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    });
    const fast = textOfSse(await (await post("/v1/messages", body(request), "Bearer x")).text())
      .filter((d) => d.type === "content_block_delta")
      .map((d) => d.delta.text)
      .join("");
    assert.equal(fast, "Title: Plan the quarterly");
    const started = Date.now();
    const slow = textOfSse(await (await post("/v1/messages", body(`${request} [[slow]]`), "Bearer x")).text())
      .filter((d) => d.type === "content_block_delta")
      .map((d) => d.delta.text)
      .join("");
    assert.equal(slow, "Title: Plan the quarterly", "a slow title is the same title, later");
    assert.ok(Date.now() - started >= 3_000, "slow title replies take seconds");
  });
});

describe("a request that offers tools is a turn, whatever its instructions say of a short title", () => {
  const TURN = "Compose a panel for richer answers. Each block may have a short title.";
  const text = 'write it [[call note_write {"text":"hi"}]]';

  it("responses: the tool is called", async () => {
    const tools = [{ type: "function", name: "note_write", parameters: { type: "object" } }];
    const res = await post("/v1/responses", planBody(text, { instructions: TURN, tools }));
    const { output } = (await sse(res)).at(-1).data.response;
    assert.deepEqual(
      output.map((item) => [item.type, item.name]),
      [["function_call", "note_write"]],
    );
  });

  it("chat completions and anthropic: the reply after the call says what the tool answered", async () => {
    const chat = await post(
      "/v1/chat/completions",
      {
        model: "mock-1",
        messages: [
          { role: "system", content: TURN },
          { role: "user", content: text },
          {
            role: "assistant",
            tool_calls: [{ id: "c1", type: "function", function: { name: "note_write", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "c1", content: "saved" },
        ],
        tools: [{ type: "function", function: { name: "note_write", parameters: { type: "object" } } }],
      },
      "Bearer x",
    );
    assert.match((await chat.json()).choices[0].message.content, /Tool note_write said: saved/);
    const other = await post(
      "/v1/messages",
      {
        model: "claude-haiku-4-5",
        max_tokens: 100,
        system: TURN,
        messages: [{ role: "user", content: "Plan the quarterly offsite" }],
        tools: [{ name: "note_write", input_schema: { type: "object" } }],
      },
      "Bearer x",
    );
    assert.doesNotMatch(JSON.stringify(await other.json()), /Title: /);
  });
});

describe("agent chat titles (07.23-17, D-04): `<emoji-key> <title>` when the instructions ask for an emoji key", () => {
  const AGENT_TITLE =
    "You name chats between a person and their AI agent. Reply with one line: an emoji key from the list, a space, " +
    "then a short title.";
  const exchange = (first) =>
    `Write the title for this conversation.\n<request>\n${first}\n</request>\n<reply>\nSure, here is a plan.\n</reply>`;

  const anthropicText = async (system, text) => {
    const res = await post(
      "/v1/messages",
      {
        model: "claude-haiku-4-5",
        stream: true,
        max_tokens: 100,
        system: [{ type: "text", text: system }],
        messages: [{ role: "user", content: [{ type: "text", text }] }],
      },
      "Bearer x",
    );
    return (await res.text())
      .split("\n\n")
      .map((b) =>
        b
          .split("\n")
          .find((l) => l.startsWith("data: "))
          ?.slice(6),
      )
      .filter((d) => d && d !== "[DONE]")
      .map((d) => JSON.parse(d))
      .filter((d) => d.type === "content_block_delta")
      .map((d) => d.delta.text)
      .join("");
  };

  it("answers `rocket <first three words of the person's message>` (anthropic and responses)", async () => {
    assert.equal(
      await anthropicText(AGENT_TITLE, exchange("Plan the Q1 launch with the team")),
      "rocket Plan the Q1",
    );
    const res = await post("/v1/responses", {
      model: "gpt-5.6-luna",
      instructions: AGENT_TITLE,
      input: [{ role: "user", content: [{ type: "input_text", text: exchange("Plan the Q1 launch") }] }],
      store: false,
      stream: true,
    });
    assert.equal(deltasOf(await sse(res)).join(""), "rocket Plan the Q1");
  });

  it("`[[title-emoji:<key>]]` in the person's message forces the key; `[[title:…]]` still forces the whole reply", async () => {
    assert.equal(
      await anthropicText(AGENT_TITLE, exchange("Budget review [[title-emoji:money]] for marketing")),
      "money Budget review for",
    );
    assert.equal(
      await anthropicText(AGENT_TITLE, exchange("Hi [[title:pig Odd answer]] there")),
      "pig Odd answer",
    );
  });

  it("the AI chat title reply is unchanged (`Title: <first three words>`, never an emoji key)", async () => {
    const TITLE = "You name chats. Reply with a short title for the user's message and nothing else.";
    assert.equal(
      await anthropicText(
        TITLE,
        "Write the title for this message.\n<request>\nPlan the quarterly offsite\n</request>",
      ),
      "Title: Plan the quarterly",
    );
    assert.equal(
      await anthropicText(TITLE, "<request>Which of the four public sources could you read?</request>"),
      "Title: Public source review",
    );
  });
});

describe("hosted web search (05-11): `[[web <q>]]` with a `web_search` tool offered", () => {
  const URL_OF = "https://example.com/ocw-fake/ocw-release";

  it("one request with hosted web_search and a function web_read round-trips both", async () => {
    const targets = [`${base}/web/pages/doc.md`];
    const body = planBody(`[[web ocw release]] [[call web_read ${JSON.stringify({ targets })}]]`, {
      tools: [{ type: "web_search" }, { type: "function", name: "web_read", parameters: { type: "object" } }],
      include: ["web_search_call.action.sources"],
    });
    const first = await sse(await post("/v1/responses", body));
    const items = first.filter((e) => e.data.type === "response.output_item.done").map((e) => e.data);
    assert.deepEqual(
      items.map((i) => [i.output_index, i.item.type]),
      [
        [0, "web_search_call"],
        [1, "function_call"],
      ],
    );
    const output = first.at(-1).data.response.output;
    assert.deepEqual(
      output,
      items.map((i) => i.item),
    );
    assert.equal(output[0].action.sources[0].url, URL_OF);
    assert.equal(output[1].name, "web_read");
    assert.deepEqual(JSON.parse(output[1].arguments), { targets });
    assert.equal(
      first.find((e) => e.data.type === "response.function_call_arguments.done").data.output_index,
      1,
    );
    const next = await sse(
      await post("/v1/responses", {
        ...body,
        input: [
          ...body.input,
          ...output,
          { type: "function_call_output", call_id: output[1].call_id, output: "Verified passage" },
        ],
      }),
    );
    assert.deepEqual(
      next.at(-1).data.response.output.map((item) => item.type),
      ["message"],
    );
    assert.match(deltasOf(next).join(""), /Tool web_read said: Verified passage/u);
    assert.equal(
      next.find((e) => e.data.type === "response.output_text.annotation.added").data.annotation.url,
      URL_OF,
    );
  });

  it("reviews the offline public sample with two real calls and reports only returned outcomes", async () => {
    const body = planBody("Which of the four public sources could you read?", {
      tools: [{ type: "web_search" }, { type: "function", name: "web_read", parameters: { type: "object" } }],
      include: ["web_search_call.action.sources"],
    });
    for (const [index, pages] of [
      ["clara-campoamor.html", "blocked-403"],
      ["challenge.html", "js-only.html"],
    ].entries()) {
      const step = await sse(await post("/v1/responses", body));
      const output = step.at(-1).data.response.output;
      assert.deepEqual(
        output.map((item) => item.type),
        index === 0 ? ["web_search_call", "function_call"] : ["function_call"],
      );
      const call = output.at(-1);
      assert.deepEqual(JSON.parse(call.arguments), {
        targets: pages.map((page) => `${base}/web/pages/${page}`),
      });
      body.input.push(...output, {
        type: "function_call_output",
        call_id: call.call_id,
        output:
          index === 0
            ? "[S2] 127.0.0.1 archived (archived copy of 2024-01-02)\n[S1] 127.0.0.1 read\nFirst passage\n[S1] 127.0.0.1 read\nAnother passage"
            : "[S3] 127.0.0.1 blocked\n[S4] 127.0.0.1 needs_browser",
      });
    }
    const text = deltasOf(await sse(await post("/v1/responses", body))).join("");
    assert.match(text, /1 live page/u);
    assert.match(text, /1 archived copy/u);
    assert.match(text, /1 blocked/u);
    assert.match(text, /1 requires a browser/u);
  });

  it("charges hosted search only once across both web_read calls for the four-page E2E turn", async () => {
    const batches = [
      ["clara-campoamor.html", "blocked-403"],
      ["challenge.html", "js-only.html"],
    ].map((pages) => ({ targets: pages.map((page) => `${base}/web/pages/${page}`) }));
    const body = planBody(
      ["[[web ocw release]]", ...batches.map((args) => `[[call web_read ${JSON.stringify(args)}]]`)].join(
        " ",
      ),
      {
        tools: [
          { type: "web_search" },
          { type: "function", name: "web_read", parameters: { type: "object" } },
        ],
        include: ["web_search_call.action.sources"],
      },
    );
    for (const [index, args] of batches.entries()) {
      const step = await sse(await post("/v1/responses", body));
      const output = step.at(-1).data.response.output;
      assert.deepEqual(
        output.map((item) => item.type),
        index === 0 ? ["web_search_call", "function_call"] : ["function_call"],
      );
      const call = output.at(-1);
      assert.equal(call.name, "web_read");
      assert.deepEqual(JSON.parse(call.arguments), args);
      body.input.push(...output, {
        type: "function_call_output",
        call_id: call.call_id,
        output: `Read batch ${index}`,
      });
    }
    const final = await sse(await post("/v1/responses", body));
    assert.deepEqual(
      final.at(-1).data.response.output.map((item) => item.type),
      ["message"],
    );
    assert.match(deltasOf(final).join(""), /Read batch 0.*Read batch 1/su);
    assert.equal(
      final.find((e) => e.data.type === "response.output_text.annotation.added").data.annotation.url,
      URL_OF,
    );
  });

  it("streams a web_search_call item, then text carrying a url_citation annotation to the fake result", async () => {
    const res = await post(
      "/v1/responses",
      planBody("latest news [[web ocw release]]", {
        tools: [{ type: "web_search" }],
        include: ["web_search_call.action.sources"],
      }),
    );
    assert.equal(res.status, 200);
    const events = await sse(res);
    const added = events.filter((e) => e.data.type === "response.output_item.added").map((e) => e.data);
    const done = events.filter((e) => e.data.type === "response.output_item.done").map((e) => e.data);
    assert.equal(added[0].item.type, "web_search_call");
    assert.equal(added[0].output_index, 0);
    const call = done.find((d) => d.item.type === "web_search_call");
    assert.equal(call.item.status, "completed");
    assert.deepEqual(call.item.action, {
      type: "search",
      query: "ocw release",
      sources: [{ type: "url", url: URL_OF }],
    });
    // The message is the second output item, its text cites the result.
    const message = done.find((d) => d.item.type === "message");
    assert.equal(message.output_index, 1);
    const text = deltasOf(events).join("");
    assert.match(text, /^Echo: latest news/u);
    assert.ok(text.includes(URL_OF), "the text links the cited page");
    const annotation = events.find((e) => e.data.type === "response.output_text.annotation.added")?.data;
    assert.ok(annotation, "an annotation event");
    assert.equal(annotation.output_index, 1);
    assert.equal(annotation.annotation.type, "url_citation");
    assert.equal(annotation.annotation.url, URL_OF);
    assert.equal(annotation.annotation.title, "Fake result for ocw release");
    assert.equal(
      text.slice(annotation.annotation.start_index, annotation.annotation.end_index).includes(URL_OF),
      true,
      "start/end index cover the inline citation",
    );
    assert.deepEqual(message.item.content[0].annotations, [annotation.annotation]);
    const completed = events.at(-1).data.response;
    assert.deepEqual(
      completed.output.map((o) => o.type),
      ["web_search_call", "message"],
    );
  });

  it("without the tool the directive does nothing: a plain echo, no search item, no annotation", async () => {
    const res = await post("/v1/responses", planBody("latest news [[web ocw release]]"));
    const events = await sse(res);
    assert.equal(deltasOf(events).join(""), "Echo: latest news");
    assert.equal(
      events.some((e) => e.data.item?.type === "web_search_call"),
      false,
    );
    assert.equal(
      events.some((e) => e.data.type === "response.output_text.annotation.added"),
      false,
    );
  });
});

describe("attributed prompts (06-03, P-06): every route answers the people in <turn_context> by name", () => {
  const INSTRUCTIONS = [
    "You are a helpful AI assistant inside Tandem.",
    "This is a shared conversation in Autofy Labs: each person's messages arrive in <message> blocks.",
    "<participants>",
    '- name="Víctor Ruiz" user_id="u1" role="admin" access="owner"',
    '- name="Alex Kim" user_id="u2" role="developer" access="chat"',
    '- name="@backend" agent_id="a1" kind="agent" display="Backend Bot"',
    "</participants>",
  ].join("\n");
  const turn = (body) =>
    [
      '<message from="Víctor Ruiz" user_id="u1" at="2026-10-07T10:00:00Z">\nPropose an architecture\n</message>',
      `<message from="Alex Kim" user_id="u2" at="2026-10-07T10:01:00Z">\n${body}\n</message>`,
      '<turn_context>\n<responding_to name="Alex Kim" user_id="u2"/>\n</turn_context>',
    ].join("\n\n");
  const EXPECTED = "Hi Alex Kim! (participants: Alex Kim, Víctor Ruiz) Echo: But we need multi-tenancy";
  const dataOf = (text) =>
    text
      .split("\n\n")
      .map((b) =>
        b
          .split("\n")
          .find((l) => l.startsWith("data: "))
          ?.slice(6),
      )
      .filter((d) => d && d !== "[DONE]")
      .map((d) => JSON.parse(d));

  it("responses (plan bearer, developer item): the attributed reply with the attachment suffix", async () => {
    const res = await post("/v1/responses", {
      model: "gpt-6-astra",
      input: [
        { role: "developer", content: INSTRUCTIONS },
        {
          role: "user",
          content: [
            { type: "input_text", text: turn("But we need multi-tenancy") },
            { type: "input_image", image_url: "data:image/png;base64,AAAA" },
          ],
        },
      ],
      store: false,
      stream: true,
    });
    assert.equal(res.status, 200);
    assert.equal(deltasOf(await sse(res)).join(""), `${EXPECTED} [images:1]`);
  });

  it("responses: [[slow]] paces the attributed reply over 40 deltas, directive stripped", async () => {
    const res = await post("/v1/responses", {
      model: "gpt-6-astra",
      instructions: INSTRUCTIONS,
      input: [
        { role: "user", content: [{ type: "input_text", text: turn("But we need multi-tenancy [[slow]]") }] },
      ],
      store: false,
      stream: true,
    });
    const deltas = deltasOf(await sse(res));
    assert.equal(deltas.length, 40);
    assert.equal(deltas[0], `${EXPECTED} 1`);
  });

  it("chat completions (system message): the attributed reply, no OpenClaw greeting or tools suffix", async () => {
    const res = await post(
      "/v1/chat/completions",
      {
        model: "mock-1",
        stream: true,
        messages: [
          { role: "system", content: INSTRUCTIONS },
          {
            role: "user",
            content: [
              { type: "text", text: turn("But we need multi-tenancy") },
              { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,AAAA" } },
            ],
          },
        ],
      },
      "Bearer x",
    );
    const content = dataOf(await res.text())
      .map((c) => c.choices?.[0]?.delta?.content ?? "")
      .join("");
    assert.equal(content, `${EXPECTED} [files:1]`);
  });

  it("anthropic (system): the attributed reply; a solo prompt keeps the Phase 5 reply", async () => {
    const body = (system, text) => ({
      model: "claude-haiku-4-5",
      stream: true,
      max_tokens: 100,
      system: [{ type: "text", text: system }],
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    });
    const textOf = async (res) =>
      dataOf(await res.text())
        .filter((d) => d.type === "content_block_delta")
        .map((d) => d.delta.text)
        .join("");
    assert.equal(
      await textOf(
        await post("/v1/messages", body(INSTRUCTIONS, turn("But we need multi-tenancy")), "Bearer x"),
      ),
      EXPECTED,
    );
    assert.equal(
      await textOf(await post("/v1/messages", body("You are chatting with Sam.", "Hello"), "Bearer x")),
      "Hi there! [tools: 0]",
    );
  });

  it("solo prompts keep their Phase 5 replies on responses and chat completions", async () => {
    const solo = await post("/v1/responses", planBody("Propose an architecture"));
    assert.equal(deltasOf(await sse(solo)).join(""), "Echo: Propose an architecture");
    // Roster without a turn context (or the reverse) is not an attributed prompt.
    const half = await post("/v1/responses", {
      model: "gpt-6-astra",
      instructions: INSTRUCTIONS,
      input: [{ role: "user", content: [{ type: "input_text", text: "Propose an architecture" }] }],
      store: false,
      stream: true,
    });
    assert.equal(deltasOf(await sse(half)).join(""), "Echo: Propose an architecture");
    const chat = await post(
      "/v1/chat/completions",
      { model: "mock-1", stream: false, messages: [{ role: "user", content: turn("x") }] },
      "Bearer x",
    );
    assert.equal((await chat.json()).choices[0].message.content, "Hi there! [tools: 0]");
  });
});

// 07.13-04: `[[call <tool> <json>]]` on the Responses API (the Codex browser-mcp recorder's model turn).
describe("POST /v1/responses: [[call]] function tools", () => {
  const BROWSER_TOOLS = [
    { type: "function", name: "mcp__ocw_browser__open", parameters: { type: "object" } },
    { type: "function", name: "mcp__ocw_browser__screenshot", parameters: { type: "object" } },
  ];
  const DIRECTIVES = '[[call open {"url":"http://localhost:1/"}]] [[call screenshot {}]]';
  const callBody = (input, tools = BROWSER_TOOLS) => ({
    model: "fake-model",
    input,
    tools,
    store: false,
    stream: true,
  });
  const userItem = (text) => ({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text }],
  });
  const fnCall = (callId, name, args) => ({
    type: "function_call",
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
  });
  const fnOut = (callId, output) => ({ type: "function_call_output", call_id: callId, output });
  const doneItems = (events) =>
    events.filter((e) => e.data.type === "response.output_item.done").map((e) => e.data.item);

  it("streams a function_call item for the first directive, naming the offered tool that ends with __open", async () => {
    const res = await post("/v1/responses", callBody([userItem(DIRECTIVES)]), "Bearer x");
    assert.equal(res.status, 200);
    const events = await sse(res);
    const types = events.map((e) => e.data.type);
    assert.equal(types[0], "response.created");
    assert.ok(types.includes("response.function_call_arguments.delta"));
    assert.ok(types.includes("response.function_call_arguments.done"));
    assert.equal(types.at(-1), "response.completed");
    const [item] = doneItems(events);
    assert.equal(item.type, "function_call");
    assert.equal(item.name, "mcp__ocw_browser__open");
    assert.deepEqual(JSON.parse(item.arguments), { url: "http://localhost:1/" });
    assert.match(item.call_id, /^call_fake_/);
    const completed = events.at(-1).data.response;
    assert.equal(completed.output[0].call_id, item.call_id);
    assert.equal(deltasOf(events).length, 0, "no text while a tool is being called");
  });

  it("calls the next directive once the first has its function_call_output", async () => {
    const res = await post(
      "/v1/responses",
      callBody([
        userItem(DIRECTIVES),
        fnCall("c1", "mcp__ocw_browser__open", { url: "http://localhost:1/" }),
        fnOut("c1", "Opened localhost:1"),
      ]),
      "Bearer x",
    );
    const [item] = doneItems(await sse(res));
    assert.equal(item.type, "function_call");
    assert.equal(item.name, "mcp__ocw_browser__screenshot");
    assert.deepEqual(JSON.parse(item.arguments), {});
  });

  it("answers with one `Tool <tool> said:` line per directive and counts image parts of tool outputs", async () => {
    const res = await post(
      "/v1/responses",
      callBody([
        userItem(DIRECTIVES),
        fnCall("c1", "mcp__ocw_browser__open", { url: "http://localhost:1/" }),
        fnOut("c1", [{ type: "input_text", text: "Opened localhost:1" }]),
        fnCall("c2", "mcp__ocw_browser__screenshot", {}),
        fnOut("c2", [
          { type: "input_text", text: "Screenshot of localhost:1" },
          { type: "input_image", image_url: "data:image/jpeg;base64,AAAA" },
        ]),
      ]),
      "Bearer x",
    );
    const events = await sse(res);
    assert.equal(
      deltasOf(events).join(""),
      "Tool open said: Opened localhost:1\nTool screenshot said: Screenshot of localhost:1 [tool-images:1]",
    );
    assert.equal(doneItems(events).at(-1).type, "message");
  });

  it("a string output keeps only its first 200 characters; no images means no suffix", async () => {
    const long = "x".repeat(300);
    const res = await post(
      "/v1/responses",
      callBody([
        userItem('[[call open {"url":"http://localhost:1/"}]]'),
        fnCall("c1", "mcp__ocw_browser__open", {}),
        fnOut("c1", long),
      ]),
      "Bearer x",
    );
    assert.equal(deltasOf(await sse(res)).join(""), `Tool open said: ${"x".repeat(200)}`);
  });

  it("a directive for a tool that is not offered answers `Tool <tool> not offered`", async () => {
    const res = await post("/v1/responses", callBody([userItem('[[call click {"ref":"e1"}]]')]), "Bearer x");
    const events = await sse(res);
    assert.equal(deltasOf(events).join(""), "Tool click not offered");
    assert.ok(doneItems(events).every((i) => i.type === "message"));
  });

  it("requests without a [[call]] directive keep the plain echo", async () => {
    const res = await post("/v1/responses", callBody([userItem("Hello there")]), "Bearer x");
    assert.equal(deltasOf(await sse(res)).join(""), "Echo: Hello there");
  });
});

// 07.18.1-02 (D-09): per-bearer upstream behaviours on the OpenAI Responses route, so the model proxy's failover between
// two server-held ChatGPT accounts can be exercised. Applied before any streaming.
describe("per-bearer upstream behaviours (07.18.1-02)", () => {
  const ACCOUNT_A = "fake-plan-account-A";
  const ACCOUNT_B = "fake-plan-account-B";
  const setBehaviour = (spec) =>
    fetch(`${base}/__fake/upstream-behaviour`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(spec),
    });
  const reset = () => fetch(`${base}/__fake/upstream-behaviour`, { method: "DELETE" });
  beforeEach(reset);

  it("limit_429 answers 429 subscription_sharing_usage_limit_exceeded before streaming, for that bearer and `times`", async () => {
    await setBehaviour({ provider: "openai", bearer: ACCOUNT_A, behaviour: "limit_429", times: 1 });
    const limited = await post("/v1/responses", planBody("hi"), `Bearer ${ACCOUNT_A}`);
    assert.equal(limited.status, 429);
    const body = await limited.json();
    assert.equal(body.error.code, "subscription_sharing_usage_limit_exceeded");
    assert.ok(!JSON.stringify(body).includes(ACCOUNT_A), "the bearer is never echoed");
    // The other account streams; A streams again after its one use, with usage on response.completed.
    const other = await sse(await post("/v1/responses", planBody("hi"), `Bearer ${ACCOUNT_B}`));
    assert.equal(other.at(-1).data.type, "response.completed");
    const again = await sse(await post("/v1/responses", planBody("hi"), `Bearer ${ACCOUNT_A}`));
    const completed = again.at(-1).data;
    assert.equal(completed.type, "response.completed");
    assert.ok(completed.response.usage.input_tokens > 0 && completed.response.usage.total_tokens > 0);
  });

  it("an anthropic behaviour never applies to the OpenAI route", async () => {
    await setBehaviour({ provider: "anthropic", bearer: ACCOUNT_A, behaviour: "auth_401" });
    const res = await post("/v1/responses", planBody("hi"), `Bearer ${ACCOUNT_A}`);
    assert.equal(res.status, 200);
    await res.text();
  });

  it("auth_401 answers subscription_sharing_invalid_user; throttle_429 a 429 with retry-after 1", async () => {
    await setBehaviour({ provider: "openai", bearer: ACCOUNT_A, behaviour: "auth_401", times: 1 });
    const denied = await post("/v1/responses", planBody("hi"), `Bearer ${ACCOUNT_A}`);
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.code, "subscription_sharing_invalid_user");
    await setBehaviour({ provider: "openai", bearer: ACCOUNT_A, behaviour: "throttle_429", times: 1 });
    const throttled = await post("/v1/responses", planBody("hi"), `Bearer ${ACCOUNT_A}`);
    assert.equal(throttled.status, 429);
    assert.equal(throttled.headers.get("retry-after"), "1");
    assert.notEqual((await throttled.json()).error.code, "subscription_sharing_usage_limit_exceeded");
  });

  it("slow_stream keeps the stream alive for about 2 s before the content", async () => {
    await setBehaviour({ provider: "openai", bearer: ACCOUNT_A, behaviour: "slow_stream", times: 1 });
    const started = Date.now();
    const res = await post("/v1/responses", planBody("slow"), `Bearer ${ACCOUNT_A}`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(Date.now() - started >= 1_800);
    assert.ok(text.indexOf(": ping") < text.indexOf("response.created"));
    assert.match(text, /response\.completed/u);
  });

  it("hold_open keeps the stream open until the client disconnects; the report then says aborted", async () => {
    await setBehaviour({ provider: "openai", bearer: ACCOUNT_A, behaviour: "hold_open" });
    const controller = new AbortController();
    const res = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ACCOUNT_A}` },
      body: JSON.stringify(planBody("hold")),
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    await reader.read();
    const report = seen.find((r) => r.kind === "responses");
    assert.equal(report.aborted, false);
    controller.abort();
    await reader.cancel().catch(() => {});
    const deadline = Date.now() + 3_000;
    while (!report.aborted && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.equal(report.aborted, true);
  });

  it("the [[plan:usage_limit]] directive still fails after the first deltas", async () => {
    const events = await sse(
      await post("/v1/responses", planBody("go [[plan:usage_limit]]"), `Bearer ${ACCOUNT_A}`),
    );
    assert.ok(deltasOf(events).length > 0);
    assert.equal(events.at(-1).data.response.error.code, "subscription_sharing_usage_limit_exceeded");
  });
});
