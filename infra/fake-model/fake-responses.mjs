// Fake OpenAI Responses API for the ChatGPT-plan AI chat backend (Phase 5, never metered, never real).
//
//   POST /v1/responses  (stream:true)  SSE in the shape @ai-sdk/openai 4.0.80 parses:
//     response.created → response.output_item.added → response.content_part.added →
//     response.output_text.delta × n → response.output_text.done → response.content_part.done →
//     response.output_item.done → response.completed (usage)
//   The reply is `Echo: <last user text without [[directives]]>` plus ` [images:N]` / ` [files:N]`.
//
// Directives in the last user message:
//   [[slow]]                     the echo, then counting " 1" … " 40": 40 deltas 100 ms apart (stop tests)
//   [[slow:<N>]]                 the same 40 deltas paced over about N seconds (1–60; multiplayer queue specs)
//   [[plan:usage_limit]]         3 deltas, then response.failed `subscription_sharing_usage_limit_exceeded`
//   [[plan:usage_limit_event]]   3 deltas, then an in-stream `event: error` `subscription_sharing_usage_limit_exceeded`
//                                (07.18.1 review WR-03: the Responses API's mid-stream error event, no usage)
//   [[plan:not_eligible]]        403 `subscription_sharing_user_not_eligible` before streaming
//   [[plan:invalid_user]]        401 `subscription_sharing_invalid_user`
//   [[plan:unavailable]]         503 `subscription_sharing_usage_unavailable`
//   [[plan:unsupported:<param>]] 400 `subscription_sharing_unsupported_capability` with `error.param`
//   [[web <query>]]              hosted web search (05-11), only when the request offers a `web_search` tool: a
//                                `web_search_call` item (action.search, the result URL as its source), then the
//                                message as the second output item, its text ending with an inline citation
//                                ` ([example.com](https://example.com/ocw-fake/<slug>))` that a
//                                `response.output_text.annotation.added` url_citation covers (title
//                                `Fake result for <query>`, as the fake SearXNG names it). Without the tool the
//                                directive is stripped like any other (a plain echo).
//
// Title requests (05-10): when the instructions (`instructions`, a developer/system item) ask for a "short title"
// and the request offers no tool, the reply is `Title: <first three words of the user text>` (the text inside `<request>…</request>` when present,
// directives stripped); `[[title:<text>]]` in the user text forces the reply to exactly <text>. With `[[slow]]` the
// title arrives after the same 4 s, unchanged. server.mjs applies
// the same rule to chat completions (system/developer message) and Anthropic (`system`).
//
// Attributed prompts (06-03, attribution.mjs): when the instructions carry a `<participants>` roster and the last user
// text a `<turn_context>`, the echo becomes `Hi <names>! (participants: <humans>) Echo: <last message body>`, with the
// same directives, pacing, citation and attachment suffix.
//
// Function tools (07.13-04, the Codex browser-mcp recorder): `[[call <tool> <json-args>]]` in the last user message
// makes the model call that tool, with the same matching rule server.mjs uses for chat completions: the offered
// function tool whose name equals <tool> or ends with `__<tool>` (Codex offers MCP tools as `mcp__<server>__<tool>`).
// Several directives run in order, one `function_call` output item per response; the follow-up request carries the
// `function_call` and `function_call_output` items after that user message, and the next directive is called. Once
// every directive has an outcome the reply is one line per directive, `Tool <tool> said: <first 200 chars of the
// result's text>` (or `Tool <tool> not offered`), plus ` [tool-images:N]` when the tool outputs (and any user item
// after the directive message) carried N `input_image` parts. A mixed `[[web …]] [[call web_read …]]` turn
// emits the hosted search before the first function call, then cites it in the final reply.
//
// Plan bearers (`fake-plan-…`) get the ChatGPT-plan preview rules: `store` must be false, `stream` true, no
// `system` input item and none of PLAN_FORBIDDEN_KEYS, else 400 `fake_preview_violation` naming the key.
//
// Per-bearer upstream behaviours (07.18.1-02, D-09): `createUpstreamBehaviours()` is the registry server.mjs keeps per
// fake and drives from `POST|DELETE /__fake/upstream-behaviour`; `handleResponses` applies the `openai` entry of the
// request's bearer (`ctx.behaviours`) before anything streams, and server.mjs applies the `anthropic` one. The registry
// keys on the SHA-256 of the bearer and never keeps or echoes the bearer itself.

import { createHash } from "node:crypto";
import { attributedReply } from "./attribution.mjs";
import { fakeGrowthReply, growthPurpose } from "./fake-memory-growth.mjs";

/** Upstream behaviours a test can set per bearer (07.18.1-02). `ok` clears the bearer's entry. */
export const UPSTREAM_BEHAVIOURS = [
  "ok",
  "limit_429",
  "throttle_429",
  "auth_401",
  "slow_stream",
  "hold_open",
];
export const UPSTREAM_PROVIDERS = ["anthropic", "openai"];
/** `slow_stream`: keep-alives every PING_INTERVAL_MS for SLOW_STREAM_MS before the content; `hold_open` pings forever. */
export const PING_INTERVAL_MS = 100;
export const SLOW_STREAM_MS = 2_000;

/** The bearer of an Authorization header (`Bearer <token>`), or null. */
export function bearerOf(headers) {
  const auth = headers?.authorization;
  if (typeof auth !== "string") return null;
  const m = /^Bearer\s+(\S+)$/u.exec(auth.trim());
  return m ? m[1] : null;
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/**
 * Per-bearer behaviour registry: `set({ provider, bearer, behaviour, times? })` (returns an error message or null;
 * `times` absent = until reset), `clear()`, and `takeBehaviour(provider, headers, only?)`, which returns the behaviour
 * for the request's bearer (`ok` when none) and uses up one of its `times`; with `only`, a behaviour not listed there is
 * neither returned nor used up (`ok`).
 */
export function createUpstreamBehaviours() {
  const entries = new Map();
  return {
    set(spec) {
      const { provider, behaviour, times } = spec ?? {};
      const bearer = typeof spec?.bearer === "string" ? spec.bearer.replace(/^Bearer\s+/u, "").trim() : "";
      if (!UPSTREAM_PROVIDERS.includes(provider)) return "provider must be anthropic or openai";
      if (!bearer) return "bearer is required";
      if (!UPSTREAM_BEHAVIOURS.includes(behaviour)) return "unknown behaviour";
      if (times !== undefined && !(Number.isInteger(times) && times > 0))
        return "times must be a positive integer";
      const key = `${provider}:${sha256(bearer)}`;
      if (behaviour === "ok") entries.delete(key);
      else entries.set(key, { behaviour, remaining: times ?? Number.POSITIVE_INFINITY });
      return null;
    },
    clear() {
      entries.clear();
    },
    takeBehaviour(provider, headers, only) {
      const bearer = bearerOf(headers);
      if (!bearer) return "ok";
      const key = `${provider}:${sha256(bearer)}`;
      const entry = entries.get(key);
      if (!entry) return "ok";
      if (only && !only.includes(entry.behaviour)) return "ok";
      entry.remaining -= 1;
      if (entry.remaining <= 0) entries.delete(key);
      return entry.behaviour;
    },
  };
}

/**
 * Writes SSE keep-alives every PING_INTERVAL_MS (`write()` returns the chunk) for `ms` (Infinity = until the client
 * goes away). Resolves true when the time ran out, false when the client disconnected first.
 */
export function pingFor(res, write, ms) {
  return new Promise((resolve) => {
    const started = Date.now();
    let timer = null;
    const onClose = () => {
      clearInterval(timer);
      resolve(false);
    };
    res.once("close", onClose);
    timer = setInterval(() => {
      if (Date.now() - started >= ms) {
        clearInterval(timer);
        res.off("close", onClose);
        resolve(true);
        return;
      }
      res.write(write());
    }, PING_INTERVAL_MS);
    res.write(write());
  });
}

/** Request fields the ChatGPT plan preview route rejects (developers.openai.com/siwc, preview limitations). */
export const PLAN_FORBIDDEN_KEYS = [
  "max_output_tokens",
  "temperature",
  "top_p",
  "metadata",
  "user",
  "truncation",
  "previous_response_id",
  "prompt_cache_retention",
  "safety_identifier",
  "background",
  "conversation",
  "max_tool_calls",
];

export const SLOW_DELTAS = 40;
export const SLOW_INTERVAL_MS = 100;

/** The `GET /v1/models` catalog a ChatGPT-plan token sees (Astra lists no modalities: the API's allowlist applies). */
export function planCatalog() {
  return {
    // The documented SIWC shape: a top-level `models` array, not the OpenAI `data` list.
    models: [
      { slug: "gpt-6-astra", display_name: "GPT-6 Astra", visibility: "list" },
      // Luna lists its input modalities (05-12): images, no files, so the API offers it no PDFs.
      {
        slug: "gpt-5.6-luna",
        display_name: "GPT-5.6 Luna",
        visibility: "list",
        input_modalities: ["text", "image"],
      },
      { slug: "gpt-internal", visibility: "hide" },
    ],
  };
}

/** True when the Authorization header carries a fake ChatGPT-plan token. */
export function isPlanBearer(headers) {
  const auth = headers?.authorization;
  return typeof auth === "string" && /^Bearer\s+fake-plan-/u.test(auth);
}

const DIRECTIVE_RE = /\[\[[^\]]*\]\]/gu;

/** `[[name]]` / `[[plan:x]]` directives of a text, without brackets. */
export function directivesOf(text) {
  return [...text.matchAll(DIRECTIVE_RE)].map((m) => m[0].slice(2, -2).trim());
}

/** Text of one Responses input item (string content or input_text/output_text parts). */
function itemText(item) {
  if (typeof item?.content === "string") return item.content;
  if (!Array.isArray(item?.content)) return "";
  return item.content
    .map((p) => (p?.type === "input_text" || p?.type === "output_text" ? (p.text ?? "") : ""))
    .join("\n");
}

function lastUserItem(input) {
  if (!Array.isArray(input)) return null;
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i]?.role === "user") return input[i];
  }
  return null;
}

const SAMPLE_READ_QUESTION = "Which of the four public sources could you read?";
const TITLE_REQUEST_RE = /\bshort title\b/iu;
const FORCED_TITLE_RE = /\[\[title:([^\]]*)\]\]/u;
const REQUEST_BLOCK_RE = /<request>\s*([\s\S]*?)\s*<\/request>/u;

/**
 * True when any of these instruction texts asks for a short title (the API's title prompt, 05-10). Never with `tools`:
 * naming a chat is one plain completion, and an agent's own instructions speak of the short titles of its panels.
 */
export function isTitleRequest(instructionTexts, tools) {
  if (Array.isArray(tools) && tools.length > 0) return false;
  return instructionTexts.some((t) => typeof t === "string" && TITLE_REQUEST_RE.test(t));
}

/** An agent chat title request (07.23-17, D-04): the instructions also ask for an emoji key from a closed list. */
const AGENT_CHAT_TITLE_RE = /\bemoji key\b/iu;
const FORCED_EMOJI_RE = /\[\[title-emoji:([a-z_]+)\]\]/u;

/**
 * The reply to a title request: `[[title:<text>]]` verbatim, else `Title: <first three words>` (AI chats). When the
 * instructions ask for an emoji key (agent chats, 07.23-17) the reply is `<key> <first three words>` instead: `rocket`,
 * or the key a `[[title-emoji:<key>]]` directive in the user text forces.
 */
export function titleReply(userText, instructionTexts = []) {
  const forced = FORCED_TITLE_RE.exec(userText);
  if (forced) return (forced[1] ?? "").trim();
  const inner = REQUEST_BLOCK_RE.exec(userText)?.[1] ?? userText;
  const words = withoutDirectives(inner).split(" ").filter(Boolean).slice(0, 3);
  const agentChat = instructionTexts.some((t) => typeof t === "string" && AGENT_CHAT_TITLE_RE.test(t));
  if (agentChat) return `${FORCED_EMOJI_RE.exec(userText)?.[1] ?? "rocket"} ${words.join(" ")}`;
  if (inner.trim() === SAMPLE_READ_QUESTION) return "Title: Public source review";
  return `Title: ${words.join(" ")}`;
}

/** Instruction texts of a Responses body: `instructions` and every developer/system item. */
function responsesInstructions(body) {
  const items = Array.isArray(body.input) ? body.input : [];
  return [
    typeof body.instructions === "string" ? body.instructions : "",
    ...items.filter((i) => i?.role === "developer" || i?.role === "system").map(itemText),
  ];
}

/** Counts `type` parts of an item's content. */
function partCount(item, type) {
  return Array.isArray(item?.content) ? item.content.filter((p) => p?.type === type).length : 0;
}

/** ` [images:N]` / ` [files:N]` suffix (empty when none). */
export function attachmentSuffix(images, files = 0) {
  return `${images > 0 ? ` [images:${images}]` : ""}${files > 0 ? ` [files:${files}]` : ""}`;
}

/** Strips directives and collapses whitespace. */
export function withoutDirectives(text) {
  return text.replace(DIRECTIVE_RE, " ").replace(/\s+/gu, " ").trim();
}

/** The 40 slow deltas: the reply (with " 1"), then " 2" … " 40". */
export function slowPieces(reply) {
  return Array.from({ length: SLOW_DELTAS }, (_, i) => (i === 0 ? `${reply} 1` : ` ${i + 1}`));
}

/** Splits a reply into word-group deltas (normal speed); always at least three for a reply of 3+ characters. */
function pieces(text) {
  const words = text.split(/(\s+)/u);
  const out = [];
  for (let i = 0; i < words.length; i += 2) out.push(words.slice(i, i + 2).join(""));
  const groups = out.filter((p) => p.length > 0);
  if (groups.length >= 3 || text.length < 3) return groups;
  const third = Math.ceil(text.length / 3);
  return [text.slice(0, third), text.slice(third, 2 * third), text.slice(2 * third)].filter(Boolean);
}

/** The deterministic result URL of a fake search (same slug rule as the fake SearXNG in server.mjs). */
export function fakeResultUrl(query) {
  const slug =
    query
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-|-$/gu, "") || "empty";
  return `https://example.com/ocw-fake/${slug}`;
}

/** True when a Responses body offers the hosted `web_search` tool (or its preview name). */
function offersWebSearch(body) {
  return (
    Array.isArray(body.tools) &&
    body.tools.some((t) => t?.type === "web_search" || t?.type === "web_search_preview")
  );
}

/** End index (exclusive) of the JSON object starting at `start` (`{`), or -1. String-aware (as server.mjs). */
function jsonObjectEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/** `[[call <tool> <json>]]` directives, in order (server.mjs `parseDirectives`'s rule). Malformed ones are ignored. */
export function callDirectives(text) {
  const out = [];
  for (const m of text.matchAll(/\[\[call\s+([A-Za-z0-9_.:-]+)\s+(?=\{)/gu)) {
    const start = m.index + m[0].length;
    const end = jsonObjectEnd(text, start);
    if (end === -1 || !text.startsWith("]]", end)) continue;
    try {
      const args = JSON.parse(text.slice(start, end));
      if (args && typeof args === "object" && !Array.isArray(args)) out.push({ tool: m[1], args });
    } catch {
      /* not a directive */
    }
  }
  return out;
}

/**
 * The function tools a Responses body offers: `{ full, name, namespace? }`. A tool inside a `namespace` tool (Codex
 * 0.172 offers each MCP server as `{ type: "namespace", name: "mcp__<server>", tools: [...] }`) is called with its
 * own `name` and the `namespace` field; its full name is `<namespace>__<name>`.
 */
function offeredFunctions(body) {
  const out = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (t?.type === "function" && typeof t.name === "string") out.push({ full: t.name, name: t.name });
    else if (t?.type === "namespace" && typeof t.name === "string" && Array.isArray(t.tools)) {
      for (const f of t.tools) {
        if (f?.type === "function" && typeof f.name === "string")
          out.push({ full: `${t.name}__${f.name}`, name: f.name, namespace: t.name });
      }
    }
  }
  return out;
}

/** Text and `input_image` count of a `function_call_output` output (string or content parts). */
function toolOutputOf(output) {
  if (typeof output === "string") return { text: output, images: 0 };
  if (!Array.isArray(output)) return { text: "", images: 0 };
  return {
    text: output
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n"),
    images: output.filter((p) => p?.type === "input_image").length,
  };
}

/**
 * Next step of a `[[call]]` turn on the Responses API: `{ call: {name, args} }` when a tool must be called now,
 * `{ reply }` when every directive has an outcome, or null when the turn's user message has no `[[call]]`.
 */
export function planResponsesToolStep(body) {
  const input = Array.isArray(body.input) ? body.input : [];
  let idx = input.findLastIndex((i) => i?.role === "user");
  if (idx === -1) return null;
  // A user item right after a tool output (a runtime that sends tool images as a user message) is not a new turn:
  // the directives come from the user message before it.
  while (callDirectives(itemText(input[idx])).length === 0) {
    const prev = input.slice(0, idx).findLastIndex((i) => i?.role === "user");
    const before = input[idx - 1];
    if (prev === -1 || !(before?.type === "function_call_output" || before?.role === "user")) break;
    idx = prev;
  }
  const directives = callDirectives(itemText(input[idx]));
  if (directives.length === 0) return null;
  const offered = offeredFunctions(body);
  const after = input.slice(idx + 1);
  const calls = after.filter((i) => i?.type === "function_call");
  const outputs = new Map(
    after.filter((i) => i?.type === "function_call_output").map((i) => [i.call_id, toolOutputOf(i.output)]),
  );
  const images =
    [...outputs.values()].reduce((n, o) => n + o.images, 0) +
    after.filter((i) => i?.role === "user").reduce((n, i) => n + partCount(i, "input_image"), 0);
  const lines = [];
  let k = 0;
  for (const d of directives) {
    const tool =
      offered.find((f) => f.full === d.tool) ?? offered.find((f) => f.full.endsWith(`__${d.tool}`));
    if (!tool) {
      lines.push(`Tool ${d.tool} not offered`);
      continue;
    }
    const done = calls[k];
    if (!done) {
      const call = { name: tool.name, args: d.args };
      return { call: tool.namespace ? { ...call, namespace: tool.namespace } : call };
    }
    k++;
    const text = (outputs.get(done.call_id)?.text ?? "").replace(/\s+/gu, " ").trim();
    lines.push(`Tool ${d.tool} said: ${text.slice(0, 200)}`);
  }
  return { reply: `${lines.join("\n")}${images > 0 ? ` [tool-images:${images}]` : ""}` };
}

function describeSampleRead(items, fallback) {
  // A page may contribute several passages, each with its own source header.
  const sources = new Map();
  for (const item of items) {
    if (item?.type !== "function_call_output") continue;
    const headers = toolOutputOf(item.output).text.matchAll(/^\[(S\d+)\] 127\.0\.0\.1 ([a-z_]+)\b/gmu);
    for (const [, id, outcome] of headers) {
      if (sources.has(id) && sources.get(id) !== outcome) return fallback;
      sources.set(id, outcome);
    }
  }
  const outcomes = [...sources.values()];
  if (outcomes.length !== 4) return fallback;
  const count = (key) => outcomes.filter((k) => k === key).length;
  const live = count("read"),
    archived = count("archived"),
    blocked = count("blocked"),
    browser = count("needs_browser");
  if (live + archived + blocked + browser !== 4) return fallback;
  return `I could read ${live} live ${live === 1 ? "page" : "pages"} and ${archived} archived ${archived === 1 ? "copy" : "copies"}. The other results include ${blocked} blocked ${blocked === 1 ? "page" : "pages"}. ${browser} ${browser === 1 ? "requires" : "require"} a browser.`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

/** The first plan-preview rule the body breaks, or null. */
function previewViolation(body) {
  if (body.store !== false) return "store";
  if (body.stream !== true) return "stream";
  for (const key of PLAN_FORBIDDEN_KEYS) if (body[key] !== undefined) return key;
  if (Array.isArray(body.input) && body.input.some((item) => item?.role === "system")) {
    return "input[].role=system";
  }
  return null;
}

const PLAN_ERRORS = {
  not_eligible: [
    403,
    "subscription_sharing_user_not_eligible",
    "This account is not eligible for ChatGPT plan usage",
  ],
  invalid_user: [401, "subscription_sharing_invalid_user", "The ChatGPT sign-in is no longer valid"],
  unavailable: [
    503,
    "subscription_sharing_usage_unavailable",
    "ChatGPT plan usage is temporarily unavailable",
  ],
};

/** OpenAI answers for the per-bearer failures (07.18.1-02), sent before any streaming. */
const OPENAI_BEHAVIOUR_ERRORS = {
  limit_429: [
    429,
    {},
    "subscription_sharing_usage_limit_exceeded",
    "You have reached your ChatGPT plan usage limit",
  ],
  throttle_429: [
    429,
    { "retry-after": "1" },
    "rate_limit_exceeded",
    "Rate limit reached, please retry shortly",
  ],
  auth_401: [401, {}, "subscription_sharing_invalid_user", "The ChatGPT sign-in is no longer valid"],
};

let responseCounter = 0;

/**
 * Sends the SSE headers; with `slow` (the `slow_stream` behaviour) keep-alive comments follow for SLOW_STREAM_MS
 * before any event. Resolves false when the client went away meanwhile.
 */
async function openStream(res, slow) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  return slow ? pingFor(res, () => ": ping\n\n", SLOW_STREAM_MS) : true;
}

/**
 * Handles `POST /v1/responses`. `body` is the parsed JSON request; `ctx.headers` defaults to `req.headers`;
 * `ctx.behaviours` is the per-bearer registry (07.18.1-02); `ctx.onHold()` runs when a `hold_open` request starts being
 * held and `ctx.onAborted()` when its client disconnects.
 */
export async function handleResponses(req, res, body, ctx = {}) {
  const headers = ctx.headers ?? req.headers;
  const behaviour = ctx.behaviours?.takeBehaviour("openai", headers) ?? "ok";
  const failure = OPENAI_BEHAVIOUR_ERRORS[behaviour];
  if (failure) {
    const [status, extraHeaders, code, message] = failure;
    res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
    return res.end(JSON.stringify({ error: { code, type: "invalid_request_error", param: null, message } }));
  }
  if (behaviour === "hold_open") {
    ctx.onHold?.();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    await pingFor(res, () => ": ping\n\n", Number.POSITIVE_INFINITY);
    ctx.onAborted?.();
    return;
  }
  const slowStream = behaviour === "slow_stream";
  const plan = isPlanBearer(headers);
  if (plan) {
    const key = previewViolation(body);
    if (key) {
      return sendJson(res, 400, {
        error: {
          code: "fake_preview_violation",
          type: "invalid_request_error",
          param: key,
          message: `fake-model: the ChatGPT plan route rejects ${key}`,
        },
      });
    }
  }

  const user = lastUserItem(body.input);
  const userText = itemText(user);
  const directives = directivesOf(userText);
  const has = (d) => directives.includes(d);

  for (const [name, [status, code, message]] of Object.entries(PLAN_ERRORS)) {
    if (has(`plan:${name}`))
      return sendJson(res, status, { error: { code, type: "invalid_request_error", param: null, message } });
  }
  const unsupported = directives.find((d) => d.startsWith("plan:unsupported:"));
  if (unsupported) {
    return sendJson(res, 400, {
      error: {
        code: "subscription_sharing_unsupported_capability",
        type: "invalid_request_error",
        param: unsupported.slice("plan:unsupported:".length),
        message: "This capability is not supported with ChatGPT plan usage",
      },
    });
  }

  // ADR-0115: a memory growth review on the subscription pool gets the same deterministic answers as the mock.
  const growth = await fakeGrowthReply(
    growthPurpose(responsesInstructions(body).filter(Boolean)),
    userText,
    res,
  );
  if (growth === "") return;
  const title = isTitleRequest(responsesInstructions(body), body.tools);
  // The offline sample has the same two-call trace as explicit directives. Keep the human's message readable.
  // Resolve only our own local fixture pages, independent of the Host header or any model-provided URL.
  const compare = !title && userText.trim() === SAMPLE_READ_QUESTION && req.socket.localPort;
  const sample = compare
    ? [
        ["clara-campoamor.html", "blocked-403"],
        ["challenge.html", "js-only.html"],
      ]
        .map(
          (pages) =>
            `[[call web_read ${JSON.stringify({ targets: pages.map((page) => `http://127.0.0.1:${req.socket.localPort}/web/pages/${page}`) })}]]`,
        )
        .join(" ")
    : null;
  const toolStep =
    title || growth
      ? null
      : planResponsesToolStep(
          sample
            ? { ...body, input: body.input.map((i) => (i === user ? { ...i, content: sample } : i)) }
            : body,
        );
  const webQuery = title
    ? null
    : compare
      ? "public sources"
      : directives
          .find((d) => /^web\s/u.test(d))
          ?.slice(4)
          .trim() || null;
  const search = webQuery && offersWebSearch(body) ? { query: webQuery, url: fakeResultUrl(webQuery) } : null;
  // A continuation carries the prior function call. Never charge a second hosted search for the same turn.
  const firstStep =
    !toolStep || !body.input.slice(body.input.lastIndexOf(user) + 1).some((i) => i?.type === "function_call");
  const hosted = firstStep ? search : null;
  if (toolStep?.call) {
    if (!(await openStream(res, slowStream))) return;
    return functionCallResponse(res, body, toolStep.call, hosted);
  }
  const attributed = title
    ? null
    : attributedReply({ instructions: responsesInstructions(body), lastUserText: userText });
  const echo = `${attributed ?? `Echo: ${withoutDirectives(userText)}`}${attachmentSuffix(
    partCount(user, "input_image"),
    partCount(user, "input_file"),
  )}`;
  const citation = search ? ` ([example.com](${search.url}))` : "";
  const reply = growth
    ? growth
    : toolStep
      ? (compare
          ? describeSampleRead(body.input.slice(body.input.lastIndexOf(user) + 1), toolStep.reply)
          : toolStep.reply) + citation
      : title
        ? titleReply(userText, responsesInstructions(body))
        : `${echo}${citation}`;
  // `[[slow:N]]`: the same slow stream, paced over about N seconds.
  const slowSecs = Number(directives.map((d) => /^slow:(\d{1,2})$/u.exec(d)?.[1]).find(Boolean) ?? 0);
  const slowInterval =
    slowSecs >= 1 ? Math.round((Math.min(slowSecs, 60) * 1000) / SLOW_DELTAS) : SLOW_INTERVAL_MS;
  // A slow title is the same title after the same 4 s (no counting appended to it).
  const slow = (has("slow") || slowSecs >= 1) && !title;
  if (has("slow") && title) await sleep(SLOW_DELTAS * SLOW_INTERVAL_MS);
  const usageLimit = has("plan:usage_limit");
  const usageLimitEvent = has("plan:usage_limit_event");
  const all = slow ? slowPieces(reply) : pieces(reply);
  const deltas = usageLimit || usageLimitEvent ? all.slice(0, 3) : all;

  const n = ++responseCounter;
  const id = `resp_fake_${n}`;
  const itemId = `msg_fake_${n}`;
  /** The message's output index: after the search call when there is one. */
  const msgIndex = hosted ? 1 : 0;
  const model = body.model ?? "gpt-6-astra";
  const createdAt = Math.floor(Date.now() / 1000);
  let seq = 0;
  if (!(await openStream(res, slowStream))) return;
  const ev = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  const response = (status, extra = {}) => ({
    id,
    object: "response",
    created_at: createdAt,
    model,
    status,
    service_tier: null,
    ...extra,
  });

  ev("response.created", { response: response("in_progress") });
  const searchItem = emitHostedSearch(ev, hosted, n);
  ev("response.output_item.added", {
    output_index: msgIndex,
    item: { type: "message", id: itemId, role: "assistant", status: "in_progress", content: [] },
  });
  ev("response.content_part.added", {
    item_id: itemId,
    output_index: msgIndex,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [] },
  });
  let closed = false;
  res.on("close", () => {
    closed = true;
  });
  for (const delta of deltas) {
    if (closed) return;
    ev("response.output_text.delta", { item_id: itemId, output_index: msgIndex, content_index: 0, delta });
    if (slow) await sleep(slowInterval);
  }
  const text = deltas.join("");
  const usage = {
    input_tokens: 100 + Math.ceil(JSON.stringify(body.input ?? []).length / 4),
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: Math.max(1, Math.ceil(text.length / 4)),
    output_tokens_details: { reasoning_tokens: 0 },
  };
  usage.total_tokens = usage.input_tokens + usage.output_tokens;
  if (usageLimitEvent) {
    ev("error", {
      code: "subscription_sharing_usage_limit_exceeded",
      message: "You have reached your ChatGPT plan usage limit",
      param: null,
    });
    return res.end();
  }
  if (usageLimit) {
    ev("response.failed", {
      response: response("failed", {
        error: {
          code: "subscription_sharing_usage_limit_exceeded",
          message: "You have reached your ChatGPT plan usage limit",
        },
        usage,
      }),
    });
    return res.end();
  }
  const annotations = [];
  if (search && text.includes(citation)) {
    const start = text.lastIndexOf(citation) + 1;
    const annotation = {
      type: "url_citation",
      start_index: start,
      end_index: start + citation.length - 1,
      url: search.url,
      title: `Fake result for ${search.query}`,
    };
    annotations.push(annotation);
    ev("response.output_text.annotation.added", {
      item_id: itemId,
      output_index: msgIndex,
      content_index: 0,
      annotation_index: 0,
      annotation,
    });
  }
  ev("response.output_text.done", { item_id: itemId, output_index: msgIndex, content_index: 0, text });
  ev("response.content_part.done", {
    item_id: itemId,
    output_index: msgIndex,
    content_index: 0,
    part: { type: "output_text", text, annotations },
  });
  const item = {
    type: "message",
    id: itemId,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations }],
  };
  ev("response.output_item.done", { output_index: msgIndex, item });
  const output = searchItem ? [searchItem, item] : [item];
  ev("response.completed", { response: response("completed", { output, usage }) });
  res.end();
}

function emitHostedSearch(ev, search, n) {
  if (!search) return null;
  const id = `ws_fake_${n}`;
  const item = {
    type: "web_search_call",
    id,
    status: "completed",
    action: { type: "search", query: search.query, sources: [{ type: "url", url: search.url }] },
  };
  ev("response.output_item.added", {
    output_index: 0,
    item: { type: "web_search_call", id, status: "in_progress" },
  });
  ev("response.output_item.done", { output_index: 0, item });
  return item;
}

/** One `function_call` output item (07.13-04): added, the arguments as one delta, done, completed. */
function functionCallResponse(res, body, call, hosted) {
  const n = ++responseCounter;
  const id = `resp_fake_${n}`;
  const itemId = `fc_fake_${n}`;
  const callId = `call_fake_${n}_${Math.random().toString(36).slice(2, 8)}`;
  const args = JSON.stringify(call.args);
  const createdAt = Math.floor(Date.now() / 1000);
  const model = body.model ?? "gpt-6-astra";
  let seq = 0;
  if (!res.headersSent)
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const ev = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  const response = (status, extra = {}) => ({
    id,
    object: "response",
    created_at: createdAt,
    model,
    status,
    service_tier: null,
    ...extra,
  });
  const item = (status, argText) => ({
    type: "function_call",
    id: itemId,
    call_id: callId,
    name: call.name,
    ...(call.namespace ? { namespace: call.namespace } : {}),
    arguments: argText,
    status,
  });
  ev("response.created", { response: response("in_progress") });
  const searchItem = emitHostedSearch(ev, hosted, n);
  const output_index = searchItem ? 1 : 0;
  ev("response.output_item.added", { output_index, item: item("in_progress", "") });
  ev("response.function_call_arguments.delta", { item_id: itemId, output_index, delta: args });
  ev("response.function_call_arguments.done", { item_id: itemId, output_index, arguments: args });
  const done = item("completed", args);
  ev("response.output_item.done", { output_index, item: done });
  const usage = {
    input_tokens: 100 + Math.ceil(JSON.stringify(body.input ?? []).length / 4),
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: Math.max(1, Math.ceil(args.length / 4)),
    output_tokens_details: { reasoning_tokens: 0 },
  };
  usage.total_tokens = usage.input_tokens + usage.output_tokens;
  ev("response.completed", {
    response: response("completed", { output: searchItem ? [searchItem, done] : [done], usage }),
  });
  res.end();
}
