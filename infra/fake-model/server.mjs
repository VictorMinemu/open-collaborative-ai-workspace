#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createFakeBackground } from "./fake-background.mjs";
// Deterministic fake LLM for e2e/CI (never shipped in the default profile, never metered).
//
// Speaks just enough of two wire protocols for OpenClaw 2026.9.7:
//   OpenAI-compatible:   GET /v1/models, POST /v1/chat/completions (stream + non-stream)
//   Anthropic-compatible: POST /v1/messages (stream + non-stream; one `[[call]]` per streamed turn)
//
// The reply is computed from the STRUCTURED identity OpenClaw puts in the prompt (the
// "Conversation info" JSON block: sender.name / sender.id / group_members), so an e2e assertion
// on the reply text proves attribution travelled API → plugin → OpenClaw → model:
//   "Hi Víctor Ruiz! (participants: Alex, Víctor Ruiz)"
// It also reports how many tools it was offered (and their names), so hardening tests can assert
// "tools=0" or exactly "web_fetch,web_search".
//
// Tool calls (OpenAI-compatible requests): a directive `[[call <tool> <json-args>]]` in the last user
// message makes the model call that tool. Several directives run in order, one tool call per model step;
// a directive whose tool is not offered (exact name, or a name ending in `__<tool>`) is answered as
// `Tool <tool> not offered`. Once every directive has a result the reply is one line per directive,
// `Tool <tool> said: <first 200 chars of the result>`, plus the `[tools: …]` suffix.
//
// Anthropic usage and failure directives (05-08, metering tests), in the last user message:
//   [[cache:N]]   the response reports N cache-read input tokens (`cache_read_input_tokens`) besides input_tokens 100
//   [[http:NNN]]  the request fails with HTTP NNN (an Anthropic `api_error` body) before any streaming
//
// Title requests (05-10, fake-responses.mjs `titleReply`): a system/developer message (chat completions) or `system`
// (Anthropic) asking for a "short title" answers `Title: <first three words of the user text>` ([[title:<text>]] forces it).
// Agent chat titles (07.23-17): when those instructions also ask for an "emoji key", the answer is
// `rocket <first three words>` instead ([[title-emoji:<key>]] in the user text forces the key).
//
// Attributed prompts (06-03, attribution.mjs): a system/developer message (chat completions) or `system` (Anthropic)
// carrying a `<participants>` roster, with a `<turn_context>` in the last user message, answers
// `Hi <names>! (participants: <humans>) Echo: <last message body>` (+ the attachment suffix, no tools suffix).
//
// `[[activity-label]]` requests a fixed, synthetic activity label on the final OpenAI-compatible stream.
// `[[echo-model]]` (07.24-05) in the same message: the reply is exactly `model=<the request body's model>` (at most 200
// characters, no suffix) on chat completions and Anthropic messages, streamed or not, so a turn proves which model
// served it (the real-cell proof of a session's model switched through `sessions.patch`).
//
// `[[pause:N]]` (07.8-08) in the same message delays the turn's FIRST tool call by N seconds (at most 30): a model
// that thinks before acting, so a full-stack proof can change state between a turn's delivery and its call.
//
// `{{ref:<name>}}` (07.8-28) as a string argument of a directive is replaced by the ref of the element named <name>
// (`- [<ref>] <role> "<name>"`, the snapshot line format) in the turn's latest tool result that has one, so a real
// browser's refs can be acted on; without such an element the placeholder stays as it is.
//
// Fake sandboxd (fake-sandboxd.mjs, 07.8-08): with FAKE_SANDBOX_TOKEN set, every sandboxd route under `/__sandboxd`
// (`/__sandboxd/v1/...` behind the bearer, `/__sandboxd/__control/...` without), so the e2e API's OCW_SANDBOX_URL can
// point here (scripts/e2e-isolated.sh default mode).
//
// Fake SearXNG: `GET /search?q=<query>&format=json` returns one deterministic result.
//
// Fake OpenAI Responses API (fake-responses.mjs, Phase 5): `POST /v1/responses` (SSE) and, for `fake-plan-…`
// bearers, the ChatGPT-plan catalog on `GET /v1/models`. Every route also honours `[[slow]]` (40 deltas 100 ms
// apart) and appends ` [images:N]` / ` [files:N]` when the last user message carries images / files (PDFs).
// `createFakeModelServer({ onRequest })` reports `{kind, path, headers, body, rawBodySha256}` for every model request
// (kinds: models, responses, openai, anthropic, anthropic_count_tokens, anthropic_models, transcription, and search for
// the fake SearXNG with its query string in `path`).
//
// Model proxy upstream (07.18.1-02): the model proxy's tests point its fixed Anthropic and OpenAI hosts here.
//   Setup-token rule (as the real API, Pitfall 6): a `Bearer sk-ant-oat…` request to an Anthropic route without
//     `oauth-2025-04-20` among its comma-separated `anthropic-beta` values gets 401 `authentication_error` "OAuth
//     authentication is currently not supported."; `x-api-key` requests are unchanged.
//   `POST /v1/messages/count_tokens` answers `{ input_tokens }`; `GET /v1/models` with an `anthropic-version` header
//     answers Anthropic's list shape (kind `anthropic_models`; a `fake-plan-…` bearer still gets the plan catalog).
//   `/v1/messages`, `/v1/messages/count_tokens` and `/v1/responses` report `rawBodySha256`, the SHA-256 of the exact
//     bytes received (every other report carries `rawBodySha256: null`), so a test proves a body was forwarded
//     byte-identical; they and the plan catalog (`GET /v1/models` with a `fake-plan-…` bearer) report `query`.
//   Control route `POST /__fake/upstream-behaviour` `{ provider: "anthropic" | "openai", bearer, behaviour, times? }`
//     (204; 400 for an unknown provider or behaviour) and `DELETE /__fake/upstream-behaviour` (clear all). The
//     behaviour applies to the next `times` requests of that bearer (absent = until cleared), before any streaming:
//       ok            clears the bearer's entry
//       limit_429     a plan limit: Anthropic 429 `rate_limit_error` + `anthropic-ratelimit-unified-status: rejected`,
//                     `-reset` (epoch s), `-representative-claim: five_hour`, `retry-after: 30`; OpenAI 429
//                     `subscription_sharing_usage_limit_exceeded`
//       throttle_429  a transient 429 (`retry-after: 1`, never `unified-status: rejected`)
//       auth_401      Anthropic `authentication_error`; OpenAI `subscription_sharing_invalid_user`. A dead credential
//                     is dead on `GET /v1/models` too (07.18.1 review WR-05: the proxy's confirmation probe), so that
//                     route uses up one of its `times`; every other behaviour leaves `GET /v1/models` alone
//       slow_stream   keep-alives (`event: ping`; OpenAI `: ping` comments) every 100 ms for 2 s before the content
//       hold_open     keep-alives every 100 ms until the client disconnects; that request's report then has
//                     `aborted: true` (it is `false` while held)
//     The registry keys on the SHA-256 of the bearer; the fake never logs, stores or echoes a bearer.
//
// Beacon tracer (07.25-19, test-only; loopback in the harness): any method on `/__beacon/<name>` (name
//   `[a-z0-9-]{1,40}`, else 400; query ignored) counts one hit and answers 204 with `access-control-allow-origin: *`
//   and `cache-control: no-store`; `GET /__beacon?name=<name>` answers `{ name, hits }` (400 without a valid name);
//   `DELETE /__beacon` resets every count (204). A hostile fixture's probes aim here, so a spec proves a probe that
//   should be blocked made zero requests.
//
// Fake MCP server (fake-mcp.mjs): `/mcp` (streamable HTTP) and `/sse` + `/sse/messages` (HTTP+SSE), tools
// `echo` (read-only) and `write_note` (destructive).
//
// Keyed MCP (07.41-23, test-only): `/keyed/mcp` is the fake MCP behind one key the spec sets, sent either as
//   `X-Api-Key: <key>` (the registry's `io.github.fake/keyed` record) or `Authorization: Bearer <key>` (a catalog
//   per-member key server). Until a key is set every request answers 401. `POST /keyed/__control {key: string | null}`
//   sets the accepted key (null forgets it and resets the counts); `GET /keyed/__control` answers
//   `{keySet, accepted, rejected}`. The key is never logged, stored beyond memory or echoed.
//
// Fake ClawHub (fake-clawhub.mjs): the marketplace's read-only `/api/v1/*` routes from fixtures/clawhub.
//
// Fake Sign in with ChatGPT (fake-siwc.mjs, 05-05): OIDC discovery, authorize, token, JWKS and revoke under `/siwc`.
//
// Fake OAuth-protected MCP server (fake-mcp-oauth.mjs, 07.4-04): protected resource metadata
// (`/.well-known/oauth-protected-resource/mcp-oauth/mcp`), AS metadata (`/.well-known/oauth-authorization-server/
// mcp-oauth`), authorize / token / revoke / register and the bearer-protected MCP endpoint under `/mcp-oauth`, plus the
// keychain test targets under `/kc`. Pre-registered public client `ocw-e2e` (redirect URIs: FAKE_MCP_OAUTH_REDIRECTS)
// and a confidential client-credentials client beside it (07.14, see createFakeModelServer).
//
// Fake transcription engine (fake-transcription.mjs, 07.13.1.1.5 D-10): `POST /v1/audio/transcriptions` (multipart,
// bearer required) answers deterministic Spanish (`language` es or absent) or English (`en`) text as `json`,
// `verbose_json` (one full OpenAI segment) or `text`. ASCII directives anywhere in the file bytes: `FAKE:STATUS=<nnn>`,
// `FAKE:SILENCE`, `FAKE:DUR=<seconds>`, `FAKE:SLOW=<seconds>`. Reported as kind `transcription` (fields, file name,
// type and size; never the audio).
//
// Fake FX sources (fake-fx.mjs, 07.19-09 D-07): `GET /fx/airwallex/liveRate?sellCcy&buyCcy` (Airwallex's live-rate
// JSON), `GET /fx/ecb/eurofxref-daily.xml` (the ECB daily file) and `/fx/__control` (set the rates, fail a source).
//
// Fake Git forge (fake-forge.mjs, 07.27-08 D-29, D-50, test-only): the skills import's archive downloads,
// `GET|HEAD /{o}/{r}/archive/{ref}.zip` (Gitea shape; HEAD = 302 to the fixed commit, no body),
// `GET /{o}/{r}/-/archive/{ref}/{r}-{ref}.zip` (GitLab shape) and the hostile archives `GET /hostile/{bomb|traversal|
// symlink}`; 404 for an unknown repository. Tried last, just before the 404 fallback.
//
// Fake ERP MCP server (fake-erp-mcp.mjs, 07.6-04): streamable HTTP at `/erp-mcp` behind its own bearer
// (OCW_FAKE_ERP_TOKEN, default `e2e-erp-token`), tools get_record / update_record (expectedUpdatedAt) / add_note /
// list_records and the test hook __mutate (a sales order changed "elsewhere").
//
// Env: PORT (default 18999), FAKE_MODEL_HOST (default 0.0.0.0), FAKE_MODEL_CAPTURE_DIR (optional: write each request body as JSON),
// FAKE_MCP_TOKEN (optional: the fake MCP routes then require `Authorization: Bearer <token>`),
// FAKE_CLAWHUB_ARTIFACT_DIR (optional: npm-pack tarballs the fake ClawHub serves, digests computed from them).
// FAKE_SANDBOX_TOKEN (optional: mounts the fake sandboxd at `/__sandboxd` behind this bearer, at least 32 characters),
// FAKE_MCP_OAUTH_REDIRECTS (optional, comma list: the `ocw-e2e` client's redirect URIs; default
// http://127.0.0.1:4290/api/v1/connectors/oauth/callback), FAKE_KC_TOKEN (optional: the bearer `/kc/whoami` accepts).
// OCW_FAKE_ERP_TOKEN (optional: the bearer `/erp-mcp` requires; default `e2e-erp-token`).
// FAKE_MODEL_DEBUG=1 (optional, off by default: log a short preview of each tool-offering request's messages,
// to diagnose directive parsing inside a real cell; run-container-smoke.sh passes it through).
import { createGrowthProbe, fakeGrowthReply, growthPurpose } from "./fake-memory-growth.mjs";

// Images built before 03.1-09 only ship server.mjs (the container smoke bind-mounts this file alone): the
// model routes keep working there, only the fake MCP routes are missing.
let createFakeMcp = null;
try {
  ({ createFakeMcp } = await import("./fake-mcp.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-mcp.mjs not found, MCP routes disabled");
}
// Same for the fake ClawHub (03.1-11).
let createFakeClawhub = null;
try {
  ({ createFakeClawhub } = await import("./fake-clawhub.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-clawhub.mjs not found, ClawHub routes disabled");
}
// And the fake Sign in with ChatGPT server (05-05).
let createFakeSiwc = null;
try {
  ({ createFakeSiwc } = await import("./fake-siwc.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-siwc.mjs not found, /siwc routes disabled");
}
// And the fake OAuth-protected MCP server + authorization server (07.4-04).
let createFakeMcpOAuth = null;
try {
  ({ createFakeMcpOAuth } = await import("./fake-mcp-oauth.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-mcp-oauth.mjs not found, /mcp-oauth and /kc routes disabled");
}
// And the fake ERP MCP server (07.6-04).
let createFakeErpMcp = null;
try {
  ({ createFakeErpMcp } = await import("./fake-erp-mcp.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-erp-mcp.mjs not found, /erp-mcp disabled");
}
// And the fake sandboxd (07.8-05), mounted at `/__sandboxd` when FAKE_SANDBOX_TOKEN is set (07.8-08).
let createFakeSandboxd = null;
try {
  ({ createFakeSandboxd } = await import("./fake-sandboxd.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-sandboxd.mjs not found, /__sandboxd disabled");
}
// And the fake transcription engine (07.13.1.1.5).
let createMeetingFixtures = null;
try {
  ({ createMeetingFixtures } = await import("./fake-meetings.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
}
let createFakeTranscription = null;
try {
  ({ createFakeTranscription } = await import("./fake-transcription.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-transcription.mjs not found, /v1/audio/transcriptions disabled");
}
// And the fake FX sources (07.19-09).
let createFakeFx = null;
try {
  ({ createFakeFx } = await import("./fake-fx.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-fx.mjs not found, /fx routes disabled");
}
// And the fake official MCP registry (07.26-08).
let createFakeMcpRegistry = null;
try {
  ({ createFakeMcpRegistry } = await import("./fake-mcp-registry.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-mcp-registry.mjs not found, /registry routes disabled");
}
let createFakeRestApi = null;
try {
  ({ createFakeRestApi } = await import("./fake-rest-api.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-rest-api.mjs not found, /rest routes disabled");
}
// And the lists of models each provider has, future ones included (ADR-0187).
let createFakeModelLists = null;
try {
  ({ createFakeModelLists } = await import("./fake-models.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-models.mjs not found, future models disabled");
}
let createFakeComposio = null;
try {
  ({ createFakeComposio } = await import("./fake-composio.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-composio.mjs not found, /composio routes disabled");
}
// And the fake Git forge of the skills import (07.27-08).
let createFakeForge = null;
try {
  ({ createFakeForge } = await import("./fake-forge.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-forge.mjs not found, forge archive routes disabled");
}
// Some smoke tests still bind-mount just server.mjs.
let handleFakeWeb = null;
try {
  ({ handleFakeWeb } = await import("./fake-web.mjs"));
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-web.mjs not found, web research fixtures disabled");
}
// And the fake Responses API (Phase 5).
let fakeResponses = null;
try {
  fakeResponses = await import("./fake-responses.mjs");
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: fake-responses.mjs not found, /v1/responses disabled");
}

// And the attributed-prompt reply of multiplayer AI chats (06-03).
let attribution = null;
try {
  attribution = await import("./attribution.mjs");
} catch (error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  console.warn("fake-model: attribution.mjs not found, attributed prompts get the default reply");
}

const PORT = Number(process.env.PORT ?? 18999);
const CAPTURE_DIR = process.env.FAKE_MODEL_CAPTURE_DIR;
const MODELS = (process.env.FAKE_MODEL_IDS ?? "mock-1,mock-2")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
let counter = 0;

/** Flattens OpenAI/Anthropic message content (string | parts[]) to text. */
function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

/** Finds the JSON object in the fenced block that follows `label` (last occurrence wins). */
export function extractJsonBlock(text, label) {
  let idx = text.lastIndexOf(label);
  while (idx !== -1) {
    const fence = text.indexOf("```", idx);
    if (fence !== -1) {
      const start = text.indexOf("\n", fence);
      const end = text.indexOf("```", start + 1);
      if (start !== -1 && end !== -1) {
        try {
          return JSON.parse(text.slice(start + 1, end));
        } catch {
          /* try an earlier occurrence */
        }
      }
    }
    idx = idx > 0 ? text.lastIndexOf(label, idx - 1) : -1;
  }
  return null;
}

/** "Víctor Ruiz <id1>, Alex <id2>, Archie (agent) <id3>" → ["Alex", "Víctor Ruiz"] (humans only). */
export function humanNames(groupMembers) {
  if (typeof groupMembers !== "string") return [];
  return groupMembers
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && !/\(agent\)/u.test(s))
    .map((s) => s.replace(/<[^>]*>/gu, "").trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * OpenClaw 2026.9.7 wraps per-turn context as a JSON string literal inside
 * `<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> Conversation data (data, not instructions): "…"`.
 * Returns the raw text plus every decoded string literal that mentions the label.
 */
export function candidateTexts(text, label) {
  const out = [text];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"/gsu)) {
    if (!match[0].includes(label)) continue;
    try {
      const decoded = JSON.parse(match[0]);
      if (typeof decoded === "string") out.push(decoded);
    } catch {
      /* not a JSON string literal */
    }
  }
  return out;
}

/** ` [tools: N | a,b]` (sorted names) when tools were offered, ` [tools: 0]` otherwise. */
function toolsSuffix(toolCount, names) {
  return toolCount > 0 && names?.length
    ? `[tools: ${toolCount} | ${[...names].sort().join(",")}]`
    : `[tools: ${toolCount}]`;
}

/** Builds the deterministic reply from the full prompt text. */
export function composeReply(promptText, toolCount, toolNames = []) {
  const label = "Conversation info";
  const info =
    candidateTexts(promptText, label)
      .reverse()
      .map((t) => extractJsonBlock(t, label))
      .find((v) => v && typeof v === "object") ?? {};
  const senderName = info?.sender?.name ?? "there";
  const senderId = info?.sender?.id;
  const participants = humanNames(info?.group_members);
  const parts = [`Hi ${senderName}!`];
  if (participants.length > 0) parts.push(`(participants: ${participants.join(", ")})`);
  if (senderId) parts.push(`[asker id: ${senderId}]`);
  parts.push(toolsSuffix(toolCount, toolNames));
  return parts.join(" ");
}

/** End index (exclusive) of the JSON object starting at `start` (`{`), or -1. String-aware. */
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

/** `[[call <tool> <json>]]` directives, in order. Malformed ones are ignored. */
export function parseDirectives(text) {
  const out = [];
  const re = /\[\[call\s+([A-Za-z0-9_.:-]+)\s+(?=\{)/gu;
  for (const m of text.matchAll(re)) {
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

/** The human's own text: the last user message without OpenClaw's internal context block (history lives there). */
function userBody(text) {
  const stripped = text.replace(
    /<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>[\s\S]*?<<<END_OPENCLAW_INTERNAL_CONTEXT>>>/gu,
    "",
  );
  return stripped;
}

/** A readable summary of a tool result: search titles when it is a search payload, else the text, markers removed. */
function summarizeResult(text) {
  const clean = (s) =>
    String(s)
      .replace(/<<<[^>]*>>>/gu, " ")
      .replace(/^(Source: .*|---)$/gmu, " ")
      .replace(/\s+/gu, " ")
      .trim();
  // The JSON payload itself, or one embedded in a text wrapper (first `{` … last `}`).
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  for (const candidate of [text, start !== -1 && end > start ? text.slice(start, end + 1) : null]) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      const results = parsed?.results ?? parsed?.details?.results;
      if (Array.isArray(results) && results.length > 0) {
        return clean(results.map((r) => r?.title ?? r?.url ?? "").join("; ")).slice(0, 200);
      }
    } catch {
      /* not JSON */
    }
  }
  return clean(text).slice(0, 200);
}

function offeredToolNames(body) {
  if (!Array.isArray(body.tools)) return [];
  return body.tools
    .map((t) => t?.function?.name ?? t?.name)
    .filter((n) => typeof n === "string" && n.length > 0);
}

/**
 * Next step of a directive-driven turn: `{ call: {name, args} }` when a tool must be called now, `{ reply }`
 * when every directive has an outcome, or null when the last user message has no directive.
 */
const PAUSE_RE = /\[\[pause:(\d{1,3})\]\]/u;

/** A user message that is only OpenClaw's internal context block (no text of the human once it is stripped). */
const isContextOnly = (m) => m.role === "user" && !userBody(contentText(m.content)).trim();

/**
 * Index of the turn's human message: the newest user message (from `lastUserIdx`) that still has text once the
 * context block is stripped (OpenClaw appends its context as later, context-only user messages, also after tool
 * results). A newer human message always wins, so an earlier turn's directives are never re-read. -1 when there is no
 * user message.
 */
function turnBodyIndex(messages, lastUserIdx = messages.findLastIndex((m) => m.role === "user")) {
  let bodyIdx = lastUserIdx;
  while (bodyIdx > 0 && isContextOnly(messages[bodyIdx])) {
    const prev = messages.slice(0, bodyIdx).findLastIndex((m) => m.role === "user");
    if (prev === -1) break;
    bodyIdx = prev;
  }
  return bodyIdx;
}

export function planToolStep(messages, offered) {
  const lastUserIdx = messages.findLastIndex((m) => m.role === "user");
  if (lastUserIdx === -1) return null;
  // OpenClaw sends the human's text and its internal context block as consecutive user messages (the context
  // last). Use the newest user message that still has text once the context block is stripped, but never step
  // back over an assistant/tool message: that would re-run directives from an earlier turn.
  // The turn's human message is the newest user message with text once the context block is stripped; any later
  // user messages are context-only (OpenClaw appends its context after tool results too). Directives only ever
  // come from that one message, so an earlier turn's directives are never re-run.
  const bodyIdx = turnBodyIndex(messages, lastUserIdx);
  const directives = parseDirectives(userBody(contentText(messages[bodyIdx].content)));
  if (process.env.FAKE_MODEL_DEBUG === "1" && offered?.length) {
    // Diagnose directive parsing inside a real cell: what does the last user turn look like after OpenClaw?
    const raw = contentText(messages[lastUserIdx].content);
    console.log(
      `[fake-model debug] messages=${JSON.stringify(messages.map((m) => [m.role, contentText(m.content).slice(0, 160)]))}`,
    );
    console.log(
      `[fake-model debug] tools offered=${offered.join(",")} directives=${directives.length} lastUser(${raw.length}) head=${JSON.stringify(raw.slice(0, 900))} tail=${JSON.stringify(raw.slice(-300))}`,
    );
  }
  if (directives.length === 0) return null;
  const pause = PAUSE_RE.exec(userBody(contentText(messages[bodyIdx].content)));
  const pauseMs = pause ? Math.min(30, Number(pause[1])) * 1000 : 0;
  const after = messages.slice(bodyIdx + 1).filter((m) => !isContextOnly(m));
  const calls = after.flatMap((m) =>
    m.role === "assistant" && Array.isArray(m.tool_calls) ? m.tool_calls : [],
  );
  const results = new Map(
    after.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, contentText(m.content)]),
  );
  const lines = [];
  let k = 0;
  for (const d of directives) {
    const name = offered.find((n) => n === d.tool) ?? offered.find((n) => n.endsWith(`__${d.tool}`));
    if (!name) {
      lines.push(`Tool ${d.tool} not offered`);
      continue;
    }
    const done = calls[k];
    if (!done) {
      const latest = [...after]
        .reverse()
        .filter((m) => m.role === "tool")
        .map((m) => contentText(m.content));
      return {
        call: { name, args: withRefs(d.args, latest) },
        ...(k === 0 && pauseMs > 0 ? { pauseMs } : {}),
      };
    }
    k++;
    lines.push(`Tool ${d.tool} said: ${summarizeResult(results.get(done.id) ?? "")}`);
  }
  return { reply: `${lines.join("\n")} ${toolsSuffix(offered.length, offered)}` };
}

/** `{{ref:<name>}}` string arguments → the ref of that element in the newest tool result naming it (07.8-28). */
function withRefs(args, toolResultsNewestFirst) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    const m = typeof v === "string" ? /^\{\{ref:(.{1,200})\}\}$/u.exec(v) : null;
    if (!m) {
      out[k] = v;
      continue;
    }
    const line = new RegExp(
      `- \\[([^\\]\\s]{1,64})\\] \\S+ ${JSON.stringify(m[1]).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
      "u",
    );
    let ref = null;
    for (const text of toolResultsNewestFirst) {
      const found = line.exec(text);
      if (found) {
        ref = found[1];
        break;
      }
    }
    out[k] = ref ?? v;
  }
  return out;
}

/** Fake SearXNG `/search?format=json`: one deterministic result per query. */
function fakeSearch(res, url) {
  const q = (url.searchParams.get("q") ?? "").trim();
  const slug =
    q
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-|-$/gu, "") || "empty";
  sendJson(res, 200, {
    query: q,
    number_of_results: 1,
    results: [
      {
        url: `https://example.com/ocw-fake/${slug}`,
        title: `Fake result for ${q}`,
        content: `Deterministic fake search result for ${q}.`,
        engine: "fake",
      },
    ],
    answers: [],
    suggestions: [],
    unresponsive_engines: [],
  });
}

function promptFromOpenAI(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  return {
    all: messages.map((m) => contentText(m.content)).join("\n\n"),
    lastUser: contentText(lastUser?.content),
  };
}

function promptFromAnthropic(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const system = contentText(body.system);
  return {
    all: [system, ...messages.map((m) => contentText(m.content))].join("\n\n"),
    lastUser: contentText(lastUser?.content),
  };
}

function capture(kind, body) {
  if (!CAPTURE_DIR) return;
  // Keep private evidence in the in-process observer only.
  const purpose =
    kind === "anthropic"
      ? growthPurpose([contentText(body.system)])
      : kind === "openai" && Array.isArray(body.messages)
        ? growthPurpose(
            body.messages
              .filter((m) => m.role === "system" || m.role === "developer")
              .map((m) => contentText(m.content)),
          )
        : null;
  const record = purpose && purpose !== "start_check" ? { purpose, requests: 1 } : body;
  mkdirSync(CAPTURE_DIR, { recursive: true });
  writeFileSync(
    path.join(CAPTURE_DIR, `${Date.now()}-${++counter}-${kind}.json`),
    JSON.stringify(record, null, 2),
  );
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

/** The exact request bytes (07.18.1-02: Anthropic routes hash them before parsing). */
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const parseJson = (raw) => (raw.length ? JSON.parse(raw.toString("utf8")) : {});

function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
}

const OAUTH_BETA = "oauth-2025-04-20";

/** True when a `Bearer sk-ant-oat…` (setup-token) request lacks the OAuth beta: Anthropic answers 401 (Pitfall 6). */
function setupTokenWithoutBeta(headers) {
  if (!/^sk-ant-oat/u.test(bearerFrom(headers) ?? "")) return false;
  const beta = headers["anthropic-beta"];
  const values = (Array.isArray(beta) ? beta.join(",") : (beta ?? "")).split(",").map((v) => v.trim());
  return !values.includes(OAUTH_BETA);
}

/** The bearer of an Authorization header, or null (fake-responses.mjs `bearerOf`, kept here for old images). */
function bearerFrom(headers) {
  const m = /^Bearer\s+(\S+)$/u.exec(String(headers?.authorization ?? "").trim());
  return m ? m[1] : null;
}

const anthropicError = (type, message) => ({ type: "error", error: { type, message } });

/** Anthropic's answer for a per-bearer failure behaviour (07.18.1-02), or null for the streaming/ok ones. */
function anthropicBehaviourError(behaviour) {
  if (behaviour === "limit_429") {
    return [
      429,
      anthropicError(
        "rate_limit_error",
        "This request would exceed your account's rate limit. Please try again later.",
      ),
      {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3_600),
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "retry-after": "30",
      },
    ];
  }
  if (behaviour === "throttle_429") {
    return [
      429,
      anthropicError("rate_limit_error", "Too many requests, please retry shortly."),
      { "retry-after": "1" },
    ];
  }
  if (behaviour === "auth_401") {
    return [401, anthropicError("authentication_error", "Invalid authentication credentials"), {}];
  }
  return null;
}

/** Anthropic's `GET /v1/models` list shape. */
function anthropicModels() {
  const data = [
    { id: "claude-opus-fake-1", display_name: "Claude Opus (fake)" },
    { id: "claude-sonnet-fake-1", display_name: "Claude Sonnet (fake)" },
  ].map((m) => ({ ...m, type: "model", created_at: "2026-01-01T00:00:00Z" }));
  return { data, has_more: false, first_id: data[0].id, last_id: data.at(-1).id };
}

/** The title reply when the instructions ask for a short title (05-10), else null. */
function titleOf(instructionTexts, lastUserText, tools) {
  if (!fakeResponses?.isTitleRequest(instructionTexts, tools)) return null;
  return fakeResponses.titleReply(lastUserText, instructionTexts);
}

/** The attributed reply of a multiplayer AI chat prompt (06-03, P-06), else null. */
function attributedOf(instructionTexts, lastUserText) {
  return attribution?.attributedReply({ instructions: instructionTexts, lastUserText }) ?? null;
}

/** Splits the reply into a few deltas so streaming code paths are exercised. */
function deltas(text) {
  const words = text.split(/(\s+)/u);
  const out = [];
  for (let i = 0; i < words.length; i += 4) out.push(words.slice(i, i + 4).join(""));
  return out;
}

const SLOW_RE = /\[\[slow\]\]/u;
/** `[[hold:N]]`: N seconds (at most 120) of silence before the first word, as a model that thinks for long. */
const HOLD_RE = /\[\[hold:(\d{1,3})\]\]/u;
const CACHE_RE = /\[\[cache:(\d{1,9})\]\]/u;
const HTTP_RE = /\[\[http:([45]\d\d)\]\]/u;
const ECHO_MODEL_RE = /\[\[echo-model\]\]/u;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `[[echo-model]]`: the model the request named (07.24-05). */
function echoModelReply(body) {
  return `model=${String(body.model ?? "").slice(0, 200)}`;
}

/** `[[slow]]`: the reply (with " 1"), then " 2" … " 40", 100 ms apart (same contract as fake-responses.mjs). */
function slowPieces(reply) {
  return Array.from({ length: 40 }, (_, i) => (i === 0 ? `${reply} 1` : ` ${i + 1}`));
}

/** Image parts of a message's content (OpenAI `image_url`, Anthropic `image`). */
function imageCount(message) {
  return Array.isArray(message?.content)
    ? message.content.filter((p) => p?.type === "image_url" || p?.type === "image").length
    : 0;
}

/** File parts of a message's content (OpenAI chat `file`, Anthropic `document`), e.g. PDFs (05-12). */
function fileCount(message) {
  return Array.isArray(message?.content)
    ? message.content.filter((p) => p?.type === "file" || p?.type === "document").length
    : 0;
}

/** The last user message's slow flag and ` [images:N]` / ` [files:N]` suffix. */
export function turnFlags(messages) {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const images = imageCount(lastUser);
  const files = fileCount(lastUser);
  // OpenClaw appends its context block as a later user message: the directives are in the human's message (07.23-36).
  const bodyIdx = turnBodyIndex(messages);
  const text = contentText((bodyIdx === -1 ? lastUser : messages[bodyIdx])?.content);
  return {
    slow: SLOW_RE.test(text),
    holdMs: Math.min(120, Number(HOLD_RE.exec(text)?.[1] ?? 0)) * 1000,
    cacheRead: Number(CACHE_RE.exec(text)?.[1] ?? 0),
    httpStatus: Number(HTTP_RE.exec(text)?.[1] ?? 0),
    echoModel: ECHO_MODEL_RE.test(text),
    activityLabel: text.includes("[[activity-label]]"),
    suffix: `${images > 0 ? ` [images:${images}]` : ""}${files > 0 ? ` [files:${files}]` : ""}`,
  };
}

/** Local-only sentinel. Distinct input and output let a leak test identify each sink
 * independently without ever capturing the private provider request to disk. */
export function privateProbe(text) {
  const id =
    /^\[\[private:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\]\](?: \[\[http:500\]\])?$/u.exec(
      text,
    )?.[1];
  if (!id) return null;
  return {
    reply: `response-${createHash("sha256").update(`reply:${id}`).digest("hex")}`,
    failure: text.endsWith("[[http:500]]") ? text : null,
  };
}

async function openAIChat(res, body, meeting, growthProbe, override) {
  const probe = privateProbe(promptFromOpenAI(body).lastUser);
  if (probe?.failure) return sendJson(res, 500, { error: { type: "api_error", message: probe.failure } });
  if (
    !probe &&
    !meeting &&
    !promptFromOpenAI(body).all.includes(
      "Answer using only the supplied text. You cannot access other sources or perform outside actions.",
    )
  )
    capture("openai", body);
  const offered = offeredToolNames(body);
  const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const step = override ?? planToolStep(messages, offered);
  if (step?.call) {
    if (step.pauseMs) await new Promise((resolve) => setTimeout(resolve, step.pauseMs));
    return openAIToolCall(res, body, step.call);
  }
  const flags = turnFlags(messages);
  const instructionTexts = messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => contentText(m.content));
  const lastUser = promptFromOpenAI(body).lastUser;
  const purpose = growthPurpose(instructionTexts);
  await growthProbe?.observe(purpose, lastUser);
  const growth = await fakeGrowthReply(purpose, lastUser, res);
  if (res.destroyed) return;
  const title = titleOf(instructionTexts, lastUser, body.tools);
  const attributed = title || step?.reply ? null : attributedOf(instructionTexts, lastUser);
  const reply =
    meeting ??
    probe?.reply ??
    growth ??
    title ??
    (flags.echoModel
      ? echoModelReply(body)
      : `${step?.reply ?? attributed ?? composeReply(promptFromOpenAI(body).all, toolCount, offered)}${flags.suffix}`);
  const id = `chatcmpl-fake-${counter}`;
  const model = body.model ?? MODELS[0];
  const created = Math.floor(Date.now() / 1000);
  const usage = { prompt_tokens: 100, completion_tokens: reply.length, total_tokens: 100 + reply.length };
  if (!body.stream) {
    sendJson(res, 200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
      usage,
    });
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const chunk = (delta, finish = null, extra = {}) =>
    res.write(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`,
    );
  chunk({ role: "assistant", content: "" });
  if (!title && flags.activityLabel) chunk({ reasoning_content: "Checking available project locations." });
  if (title && flags.slow) await sleep(4_000);
  if (!title && flags.holdMs) await sleep(flags.holdMs);
  const slowNow = flags.slow && !title;
  for (const piece of slowNow ? slowPieces(reply) : deltas(reply)) {
    chunk({ content: piece });
    if (slowNow) await sleep(100);
  }
  chunk({}, "stop");
  res.write(
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

/** One OpenAI `tool_calls` entry (stream or not). */
function openAIToolCall(res, body, call) {
  const id = `chatcmpl-fake-${counter}`;
  const callId = `call_fake_${counter}_${Math.random().toString(36).slice(2, 8)}`;
  const model = body.model ?? MODELS[0];
  const created = Math.floor(Date.now() / 1000);
  const args = JSON.stringify(call.args);
  const usage = { prompt_tokens: 100, completion_tokens: args.length, total_tokens: 100 + args.length };
  const toolCall = { id: callId, type: "function", function: { name: call.name, arguments: args } };
  if (!body.stream) {
    sendJson(res, 200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: null, tool_calls: [toolCall] },
          finish_reason: "tool_calls",
        },
      ],
      usage,
    });
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const chunk = (delta, finish = null) =>
    res.write(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
    );
  chunk({
    role: "assistant",
    content: null,
    tool_calls: [{ index: 0, id: callId, type: "function", function: { name: call.name, arguments: "" } }],
  });
  chunk({ tool_calls: [{ index: 0, function: { arguments: args } }] });
  chunk({}, "tool_calls");
  res.write(
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

/** The first `[[call <tool> <json>]]` of the turn's user messages, when that tool is offered. A tool's result ends it. */
function anthropicToolCall(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const turn = messages.slice(messages.findLastIndex((m) => m.role === "assistant") + 1);
  const results = turn.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p?.type === "tool_result"),
  );
  if (results) return null;
  const [call] = parseDirectives(turn.map((m) => userBody(contentText(m.content))).join("\n"));
  return call && offeredToolNames(body).includes(call.tool) ? call : null;
}

function anthropicToolUse(res, body, call) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const ev = (event, data) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  const usage = { input_tokens: 100, output_tokens: 0 };
  // An id of its own: Claude Code joins two answers with one id, and then no later `[[call]]` of the session is seen.
  const message = { id: `msg_fake_tool_${counter}`, type: "message", role: "assistant", model: body.model };
  ev("message_start", {
    message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage },
  });
  ev("content_block_start", {
    index: 0,
    content_block: { type: "tool_use", id: `toolu_fake_${counter}`, name: call.tool, input: {} },
  });
  ev("content_block_delta", {
    index: 0,
    delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args) },
  });
  ev("content_block_stop", { index: 0 });
  ev("message_delta", {
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 10 },
  });
  ev("message_stop", {});
  res.end();
}

/**
 * `opts.pingMs`: `event: ping` keep-alives every 100 ms for that long before the content (`slow_stream`); Infinity
 * holds the request open until the client goes away (`hold_open`) and calls `opts.onAborted()` then.
 */
async function anthropicMessages(res, body, opts = {}) {
  capture("anthropic", body);
  if (opts.pingMs) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const ping = () => `event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`;
    const finished = await (fakeResponses?.pingFor(res, ping, opts.pingMs) ?? Promise.resolve(true));
    if (!finished) {
      opts.onAborted?.();
      return;
    }
  }
  const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
  const flags = turnFlags(Array.isArray(body.messages) ? body.messages : []);
  if (flags.httpStatus) {
    sendJson(res, flags.httpStatus, {
      type: "error",
      error: { type: "api_error", message: `fake failure ${flags.httpStatus}` },
    });
    return;
  }
  const lastUser = promptFromAnthropic(body).lastUser;
  const call = anthropicToolCall(body);
  if (call && body.stream && !res.headersSent) return anthropicToolUse(res, body, call);
  const purpose = growthPurpose([contentText(body.system)]);
  const growth = await fakeGrowthReply(purpose, lastUser, res);
  if (res.destroyed) return;
  const title = titleOf([contentText(body.system)], lastUser, body.tools);
  const attributed = title ? null : attributedOf([contentText(body.system)], lastUser);
  const reply =
    growth ??
    title ??
    (flags.echoModel
      ? echoModelReply(body)
      : `${attributed ?? composeReply(promptFromAnthropic(body).all, toolCount, offeredToolNames(body))}${flags.suffix}`);
  const id = `msg_fake_${counter}`;
  const model = body.model ?? MODELS[0];
  const cache = flags.cacheRead ? { cache_read_input_tokens: flags.cacheRead } : {};
  const usage = { input_tokens: 100, output_tokens: reply.length, ...cache };
  if (!body.stream && !res.headersSent) {
    sendJson(res, 200, {
      id,
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: reply }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage,
    });
    return;
  }
  if (!res.headersSent)
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const ev = (event, data) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  ev("message_start", {
    message: {
      id,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 0, ...cache },
    },
  });
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  if (title && flags.slow) await sleep(4_000);
  const slowNow = flags.slow && !title;
  for (const piece of slowNow ? slowPieces(reply) : deltas(reply)) {
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: piece } });
    if (slowNow) await sleep(100);
  }
  ev("content_block_stop", { index: 0 });
  ev("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: reply.length },
  });
  ev("message_stop", {});
  res.end();
}

const SANDBOXD_PREFIX = "/__sandboxd";
const BEACON_PATH = "/__beacon";
const BEACON_NAME = /^[a-z0-9-]{1,40}$/u;

/**
 * The beacon tracer (07.25-19): any method on `/__beacon/<name>` counts a hit, `GET /__beacon?name=` reads it,
 * `DELETE /__beacon` resets every count. A request body is drained, never read.
 */
function handleBeacon(beacons, req, res, url) {
  req.resume();
  const refuse = (message) => sendJson(res, 400, { error: { message: `fake-model: ${message}` } });
  if (url.pathname === BEACON_PATH) {
    if (req.method === "DELETE") {
      beacons.clear();
      res.writeHead(204);
      return void res.end();
    }
    if (req.method !== "GET") return refuse("beacon: GET ?name= or DELETE");
    const name = url.searchParams.get("name") ?? "";
    if (!BEACON_NAME.test(name)) return refuse("beacon: name must match [a-z0-9-]{1,40}");
    return sendJson(res, 200, { name, hits: beacons.get(name) ?? 0 }, { "cache-control": "no-store" });
  }
  const name = url.pathname.slice(BEACON_PATH.length + 1);
  if (!BEACON_NAME.test(name)) return refuse("beacon: name must match [a-z0-9-]{1,40}");
  beacons.set(name, (beacons.get(name) ?? 0) + 1);
  res.writeHead(204, { "access-control-allow-origin": "*", "cache-control": "no-store" });
  return void res.end();
}

/**
 * `opts.sandboxToken` overrides `FAKE_SANDBOX_TOKEN` (empty = no `/__sandboxd`);
 * `opts.mcpToken` overrides `FAKE_MCP_TOKEN` (empty = no token); `opts.erpToken` overrides `OCW_FAKE_ERP_TOKEN`
 * (empty = the default `e2e-erp-token`; the ERP always needs a bearer); `opts.clawhubArtifactDir` overrides
 * `FAKE_CLAWHUB_ARTIFACT_DIR`; `opts.onRequest({kind, path, headers, body})` sees every model request;
 * `opts.registryFakeMcpUrl` overrides the fake MCP registry's `io.github.ocw-e2e/fake-mcp` remote (default
 * `http://fake-mcp:<PORT>/mcp`, this server's own port reached as the declared e2e test host, 07.26-08).
 */
const messaging =
  process.env.OCW_E2E_MESSAGING === "1" && process.env.FAKE_MODEL_HOST === "127.0.0.1"
    ? (await import("./fake-messaging.mjs")).handleFakeMessaging(process.env.OCW_E2E_MESSAGING_KEY)
    : null;
export function createFakeModelServer(opts = {}) {
  /** Reports one model request and returns the reported object (a held request flips its `aborted` later). */
  const report = (kind, req, path, body, extra = {}) => {
    const entry = { kind, path, headers: { ...req.headers }, body, rawBodySha256: null, ...extra };
    try {
      opts.onRequest?.(entry);
    } catch {
      /* a test hook never breaks the fake */
    }
    return entry;
  };
  // Per-bearer upstream behaviours (07.18.1-02), one registry per fake.
  const behaviours = fakeResponses?.createUpstreamBehaviours() ?? null;
  /** The Anthropic routes' common start: hash the raw body, report, apply the setup-token rule and the behaviour. */
  const anthropicRequest = async (kind, req, res, url) => {
    const raw = await readRawBody(req);
    const entry = report(kind, req, url.pathname, parseJson(raw), {
      rawBodySha256: createHash("sha256").update(raw).digest("hex"),
      query: url.search,
    });
    if (setupTokenWithoutBeta(req.headers)) {
      sendJson(
        res,
        401,
        anthropicError("authentication_error", "OAuth authentication is currently not supported."),
      );
      return null;
    }
    const behaviour = behaviours?.takeBehaviour("anthropic", req.headers) ?? "ok";
    const failure = anthropicBehaviourError(behaviour);
    if (failure) {
      sendJson(res, failure[0], failure[1], failure[2]);
      return null;
    }
    if (behaviour === "hold_open") entry.aborted = false;
    return { entry, behaviour };
  };
  const mcp =
    createFakeMcp?.({
      token: opts.mcpToken ?? process.env.FAKE_MCP_TOKEN ?? "",
      // With FAKE_MODEL_CAPTURE_DIR, every fake MCP tool call is captured too (`*-mcp-call.json`): the real-cell
      // smoke proves the server received exactly the approved arguments (07.5-15).
      onToolCall: (call) => capture("mcp-call", call),
    }) ?? null;
  // Independent MCP sessions per fixed demo account. No caller-supplied credentials enter a tool result.
  const inventory = new Map(
    ["a", "b"].map((name) => {
      const stats = { calls: 0 };
      return [name, { stats, handle: createFakeMcp?.({ inventory: stats }) }];
    }),
  );
  const publication = createFakeMcp?.({ publication: true, token: "faw-demo-2701" });
  // 07.41-23: the keyed MCP (see the header): one in-memory key, counts only.
  const keyed = createFakeMcp?.() ?? null;
  const keyedState = { key: null, accepted: 0, rejected: 0 };
  const keyedCounts = () => ({
    keySet: keyedState.key !== null,
    accepted: keyedState.accepted,
    rejected: keyedState.rejected,
  });
  const ledgers = new Map(
    ["2701", "8844"].map((invoiceAccount) => {
      const token = "faw-demo-" + invoiceAccount;
      return ["Bearer " + token, createFakeMcp?.({ token, invoiceAccount })];
    }),
  );
  const clawhub = createFakeClawhub?.({ artifactDir: opts.clawhubArtifactDir }) ?? null;
  const siwc = createFakeSiwc?.() ?? null;
  const redirects = (
    process.env.FAKE_MCP_OAUTH_REDIRECTS || "http://127.0.0.1:4290/api/v1/connectors/oauth/callback"
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const mcpOAuth =
    createFakeMcpOAuth?.({
      preRegistered: [
        { client_id: "ocw-e2e", redirect_uris: redirects },
        // 07.14 client credentials (e2e)
        { client_id: "ocw-e2e-cc", client_secret: "e2e-cc-secret-canary", redirect_uris: [] },
      ],
      ...(process.env.FAKE_KC_TOKEN ? { kcToken: process.env.FAKE_KC_TOKEN } : {}),
    }) ?? null;
  const erp = createFakeErpMcp?.({ token: opts.erpToken ?? process.env.OCW_FAKE_ERP_TOKEN ?? "" }) ?? null;
  const sandboxToken = opts.sandboxToken ?? process.env.FAKE_SANDBOX_TOKEN ?? "";
  const sandboxd =
    sandboxToken && createFakeSandboxd
      ? createFakeSandboxd({ token: sandboxToken, namespace: "ocw-e2e-fake" })
      : null;
  // Beacon hit counts by name (07.25-19), one registry per fake.
  const beacons = new Map();
  const probe = opts.growthProbe === true ? createGrowthProbe() : null;
  const background = createFakeBackground({ readBody, sendJson });
  const meetings = createMeetingFixtures?.();
  const transcription = createFakeTranscription?.({ report, meetingAudio: meetings?.audio }) ?? null;
  const fx = createFakeFx?.() ?? null;
  const registry =
    createFakeMcpRegistry?.({ fakeMcpUrl: opts.registryFakeMcpUrl ?? `http://fake-mcp:${PORT}/mcp` }) ?? null;
  const forge = createFakeForge?.() ?? null;
  const modelLists = createFakeModelLists?.();
  const composio = createFakeComposio?.({ publicBase: `http://fake-mcp:${PORT}` });
  const rest = createFakeRestApi?.();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (probe && url.pathname === "/__fake/growth" && req.method === "GET")
        return sendJson(res, 200, probe.trace, { "cache-control": "no-store" });
      if (probe && url.pathname === "/__fake/growth/release" && req.method === "POST") {
        req.resume();
        probe.release();
        res.writeHead(204);
        return void res.end();
      }
      if (rest?.handle(req, res, url)) return;
      if (await background.handleFakeBackground(req, res, url)) return;
      if (messaging && (await messaging(req, res))) return;
      if (meetings && (await meetings.handleFakeMeetings(req, res, url))) return;
      if (sandboxd && (url.pathname === SANDBOXD_PREFIX || url.pathname.startsWith(`${SANDBOXD_PREFIX}/`))) {
        // The fake sees its own paths (`/v1/...`, `/__control/...`) with the query string kept.
        req.url = `${url.pathname.slice(SANDBOXD_PREFIX.length) || "/"}${url.search}`;
        return void (await sandboxd.handle(req, res));
      }
      if (url.pathname === BEACON_PATH || url.pathname.startsWith(`${BEACON_PATH}/`))
        return handleBeacon(beacons, req, res, url);
      if (mcpOAuth?.handle(req, res, url)) return;
      if (erp?.handle(req, res, url)) return;
      const path = /^\/inventory\/([ab])\/(mcp|stats)$/.exec(url.pathname);
      if (path) {
        const instance = inventory.get(path[1]);
        if (!instance?.handle || req.headers.authorization || url.search) {
          res.writeHead(400);
          res.end();
          return;
        }
        if (path[2] === "stats") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(instance.stats));
          return;
        }
        instance.handle(req, res, new URL("/mcp", url));
        return;
      }
      if (keyed && url.pathname === "/keyed/__control") {
        if (req.method === "GET") return sendJson(res, 200, keyedCounts(), { "cache-control": "no-store" });
        if (req.method !== "POST")
          return sendJson(res, 405, { error: { message: "fake-model: GET or POST" } });
        const body = await readBody(req).catch(() => null);
        const key = body && typeof body === "object" ? body.key : undefined;
        if (key === null) {
          keyedState.key = null;
          keyedState.accepted = 0;
          keyedState.rejected = 0;
        } else if (typeof key === "string" && key.length > 0 && key.length <= 4096 && !/[\r\n]/u.test(key)) {
          keyedState.key = key;
        } else {
          return sendJson(res, 400, {
            error: { message: "fake-model: keyed control needs {key: string | null}" },
          });
        }
        return sendJson(res, 200, keyedCounts(), { "cache-control": "no-store" });
      }
      if (keyed && url.pathname === "/keyed/mcp") {
        const auth = req.headers.authorization ?? "";
        const sent = req.headers["x-api-key"] ?? (auth.startsWith("Bearer ") ? auth.slice(7) : "");
        if (keyedState.key === null || sent !== keyedState.key) {
          keyedState.rejected += 1;
          req.resume();
          return sendJson(
            res,
            401,
            { error: "unauthorized" },
            { "www-authenticate": 'Bearer realm="ocw-fake-keyed"' },
          );
        }
        keyedState.accepted += 1;
        // The fake MCP checks no token of its own here; the key was checked above and is not passed on.
        delete req.headers.authorization;
        delete req.headers["x-api-key"];
        keyed(req, res, new URL("/mcp", url));
        return;
      }
      if (publication && url.pathname === "/publication/mcp") {
        publication(req, res, new URL("/mcp", url));
        return;
      }
      if (url.pathname === "/ledger/mcp") {
        const ledger = ledgers.get(req.headers.authorization);
        if (!ledger) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        ledger(req, res, new URL("/mcp", url));
        return;
      }
      if (mcp?.(req, res, url)) return;
      if (clawhub?.(req, res, url)) return;
      if (siwc?.(req, res, url)) return;
      if (fx?.(req, res, url)) return;
      if (registry?.(req, res, url)) return;
      if (composio?.(req, res, url)) return;
      if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/healthz"))
        return sendJson(res, 200, { ok: true });
      if (url.pathname === "/__fake/upstream-behaviour" && behaviours) {
        if (req.method === "DELETE") {
          behaviours.clear();
          res.writeHead(204);
          return void res.end();
        }
        if (req.method === "POST") {
          const problem = behaviours.set(await readBody(req));
          if (problem) return sendJson(res, 400, { error: { message: `fake-model: ${problem}` } });
          res.writeHead(204);
          return void res.end();
        }
      }
      if (await modelLists?.(req, res, url)) {
        if (req.method === "GET") report("models", req, url.pathname, null, { query: url.search });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        const anthropicModelsRequest = Boolean(req.headers["anthropic-version"]);
        const dead =
          behaviours?.takeBehaviour(anthropicModelsRequest ? "anthropic" : "openai", req.headers, [
            "auth_401",
          ]) === "auth_401";
        if (dead) {
          report(anthropicModelsRequest ? "anthropic_models" : "models", req, url.pathname, null, {
            query: url.search,
          });
          return anthropicModelsRequest
            ? sendJson(res, 401, anthropicError("authentication_error", "Invalid authentication credentials"))
            : sendJson(res, 401, {
                error: {
                  code: "subscription_sharing_invalid_user",
                  type: "invalid_request_error",
                  param: null,
                  message: "The ChatGPT sign-in is no longer valid",
                },
              });
        }
        if (fakeResponses?.isPlanBearer(req.headers)) {
          report("models", req, url.pathname, null, { query: url.search });
          return sendJson(res, 200, fakeResponses.planCatalog());
        }
        if (req.headers["anthropic-version"]) {
          report("anthropic_models", req, url.pathname, null, { query: url.search });
          if (setupTokenWithoutBeta(req.headers)) {
            return sendJson(
              res,
              401,
              anthropicError("authentication_error", "OAuth authentication is currently not supported."),
            );
          }
          return sendJson(res, 200, anthropicModels());
        }
        report("models", req, url.pathname, null);
        return sendJson(res, 200, {
          object: "list",
          data: MODELS.map((id) => ({ id, object: "model", created: 0, owned_by: "ocw-fake" })),
        });
      }
      if (req.method === "GET" && url.pathname === "/search") {
        report("search", req, `${url.pathname}${url.search}`, null);
        // Keep the old SearXNG echo for existing model tests. The web research adapter uses /src/searxng.
        if (!handleFakeWeb || !/zq(?:blocked|engines|empty)/iu.test(url.searchParams.get("q") ?? ""))
          return fakeSearch(res, url);
      }
      if (handleFakeWeb && (await handleFakeWeb(req, res, url))) return;
      if (req.method === "POST" && url.pathname === "/v1/responses" && fakeResponses) {
        const raw = await readRawBody(req);
        const body = parseJson(raw);
        capture("responses", body);
        const entry = report("responses", req, url.pathname, body, {
          rawBodySha256: createHash("sha256").update(raw).digest("hex"),
          query: url.search,
        });
        return await fakeResponses.handleResponses(req, res, body, {
          behaviours,
          onAborted: () => {
            entry.aborted = true;
          },
          onHold: () => {
            entry.aborted = false;
          },
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = await readBody(req);
        const meeting = meetings?.inference(body);
        if (!meeting) report("openai", req, url.pathname, body);
        const decision = meeting
          ? true
          : await background.beforeCompletion(res, body, promptFromOpenAI(body).lastUser);
        if (!decision) return;
        return await openAIChat(res, body, meeting, probe, decision === true ? undefined : decision);
      }
      if (req.method === "POST" && url.pathname === "/v1/messages") {
        const started = await anthropicRequest("anthropic", req, res, url);
        if (!started) return;
        const { entry, behaviour } = started;
        const pingMs =
          behaviour === "hold_open"
            ? Number.POSITIVE_INFINITY
            : behaviour === "slow_stream"
              ? (fakeResponses?.SLOW_STREAM_MS ?? 2_000)
              : 0;
        return await anthropicMessages(res, entry.body, {
          pingMs,
          onAborted: () => {
            entry.aborted = true;
          },
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
        const started = await anthropicRequest("anthropic_count_tokens", req, res, url);
        if (!started) return;
        const length = JSON.stringify(started.entry.body ?? {}).length;
        return sendJson(res, 200, { input_tokens: Math.max(1, Math.ceil(length / 4)) });
      }
      if (transcription && (await transcription(req, res, url))) return;
      // The forge's paths (`/{o}/{r}/archive/…`, `/{o}/{r}/-/archive/…`, `/hostile/…`) match no route above.
      if (forge?.(req, res, url)) return;
      sendJson(res, 404, { error: { message: `fake-model: no route ${req.method} ${url.pathname}` } });
    } catch (error) {
      // A streaming handler fails after its headers went out: just end the stream.
      if (res.headersSent) return void res.end();
      sendJson(res, 400, {
        error: { message: `fake-model: ${error instanceof Error ? error.message : String(error)}` },
      });
    }
  });
  // Model clients pool connections for a long time; Node's 5 s default would close sockets the
  // client still considers alive (UND_ERR_SOCKET on the next turn).
  if (probe) server.once("close", probe.release);
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 121_000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createFakeModelServer({
    growthProbe:
      process.env.FAKE_MODEL_HOST === "127.0.0.1" &&
      process.env.OCW_TEST_ROUTES === "on" &&
      process.env.OCW_MODEL_PROVIDER === "mock",
  });
  // FAKE_MODEL_HOST=127.0.0.1 keeps a host-run fake (scripts/e2e-isolated.sh, CI e2e) on loopback.
  const host = process.env.FAKE_MODEL_HOST || "0.0.0.0";
  server.listen(PORT, host, () =>
    console.log(`fake-model listening on ${host}:${PORT} (models: ${MODELS.join(", ")})`),
  );
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
