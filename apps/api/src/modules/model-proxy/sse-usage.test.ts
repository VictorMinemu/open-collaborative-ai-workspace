import { describe, expect, it } from "vitest";
import { classifyStreamEvent } from "./limits";
import {
  createSseUsageParser,
  MAX_JSON_USAGE_BYTES,
  MAX_SSE_EVENT_BYTES,
  type ProxyUsage,
  usageFromJsonBody,
} from "./sse-usage";

/** Phase 07.18.1-13 (D-10): usage extraction from proxied answers, numbers only, bounded memory. */

const enc = new TextEncoder();
const MiB = 1_048_576;

const ev = (event: string | null, data: Record<string, unknown>, nl = "\n") =>
  `${event === null ? "" : `event: ${event}${nl}`}data: ${JSON.stringify({ type: event ?? data.type, ...data })}${nl}${nl}`;

/** An Anthropic Messages stream as the API sends it (ping, text deltas, two cumulative message_delta). */
function anthropicStream(nl = "\n"): string {
  return [
    ev(
      "message_start",
      {
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [],
          usage: {
            input_tokens: 12,
            cache_creation_input_tokens: 5,
            cache_read_input_tokens: 3,
            output_tokens: 1,
          },
        },
      },
      nl,
    ),
    ev("ping", {}, nl),
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }, nl),
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "secret output" } }, nl),
    ev("message_delta", { delta: { stop_reason: null }, usage: { output_tokens: 4 } }, nl),
    ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: " more" } }, nl),
    ev("content_block_stop", { index: 0 }, nl),
    ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }, nl),
    ev("message_stop", {}, nl),
  ].join("");
}

const ANTHROPIC_USAGE: ProxyUsage = {
  model: "claude-opus-5-5",
  // Total input (ADR-0018): 12 uncached + 5 cache creation + 3 cache read.
  inputTokens: 20,
  outputTokens: 7,
  cachedInputTokens: 3,
  reasoningTokens: null,
  complete: true,
};

const responsesUsage = {
  input_tokens: 40,
  input_tokens_details: { cached_tokens: 32 },
  output_tokens: 9,
  output_tokens_details: { reasoning_tokens: 6 },
  total_tokens: 49,
};

function responsesStream(
  terminal: "response.completed" | "response.failed",
  usage: unknown = responsesUsage,
) {
  const response = (status: string, extra: Record<string, unknown> = {}) => ({
    id: "resp_1",
    object: "response",
    model: "gpt-6-astra",
    status,
    ...extra,
  });
  return [
    ev("response.created", { response: response("in_progress") }),
    ev("response.output_text.delta", { delta: "secret output" }),
    ev(terminal, {
      response: response(terminal === "response.completed" ? "completed" : "failed", {
        output: [{ type: "message", content: [{ type: "output_text", text: "secret output" }] }],
        ...(usage === null ? {} : { usage }),
        ...(terminal === "response.failed" ? { error: { code: "rate_limit_exceeded" } } : {}),
      }),
    }),
  ].join("");
}

function parse(provider: "anthropic" | "openai", chunks: (string | Uint8Array)[]): ProxyUsage | null {
  const p = createSseUsageParser(provider);
  for (const c of chunks) p.push(typeof c === "string" ? enc.encode(c) : c);
  return p.end();
}

/** The bytes split at every boundary into chunks of `size`. */
function split(text: string, size: number): Uint8Array[] {
  const bytes = enc.encode(text);
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size));
  return out;
}

describe("createSseUsageParser: Anthropic Messages", () => {
  it("reads message_start's input and cache counts and the last cumulative message_delta output", () => {
    expect(parse("anthropic", [anthropicStream()])).toEqual(ANTHROPIC_USAGE);
    expect(MAX_SSE_EVENT_BYTES).toBe(MiB);
  });

  it("a stream split at every byte boundary yields the same usage as one chunk", () => {
    const text = anthropicStream();
    for (const size of [1, 2, 3, 7, 64]) {
      expect(parse("anthropic", split(text, size)), `chunks of ${size}`).toEqual(ANTHROPIC_USAGE);
    }
  });

  it("\\r\\n line endings (also split between \\r and \\n) and bare \\r work", () => {
    expect(parse("anthropic", [anthropicStream("\r\n")])).toEqual(ANTHROPIC_USAGE);
    expect(parse("anthropic", split(anthropicStream("\r\n"), 1))).toEqual(ANTHROPIC_USAGE);
    expect(parse("anthropic", [anthropicStream("\r")])).toEqual(ANTHROPIC_USAGE);
  });

  it("an event without an `event:` line is typed by its JSON `type`", () => {
    const text = anthropicStream()
      .split("\n")
      .filter((l) => !l.startsWith("event: "))
      .join("\n");
    expect(parse("anthropic", [text])).toEqual(ANTHROPIC_USAGE);
  });

  it("ping and content_block_delta data are never held: a 2 MiB delta line is skipped with bounded memory", () => {
    const p = createSseUsageParser("anthropic");
    const [start] = anthropicStream().split("event: ping");
    p.push(enc.encode(start!));
    p.push(enc.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"'));
    const block = enc.encode("x".repeat(64 * 1024));
    for (let i = 0; i < 32; i++) {
      p.push(block);
      // Nothing of the delta is retained while it streams (only bytes of a usage event could be).
      expect(p.retainedBytes()).toBeLessThan(64);
    }
    p.push(enc.encode('"}}\n\n'));
    p.push(enc.encode(ev("message_delta", { usage: { output_tokens: 7 } }) + ev("message_stop", {})));
    expect(p.end()).toEqual(ANTHROPIC_USAGE);
  });

  it("a 2 MiB message_start is dropped (usage null), never buffered past the cap", () => {
    const p = createSseUsageParser("anthropic");
    p.push(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"model":"m","pad":"'));
    const block = enc.encode("y".repeat(64 * 1024));
    for (let i = 0; i < 32; i++) {
      p.push(block);
      expect(p.retainedBytes()).toBeLessThanOrEqual(MAX_SSE_EVENT_BYTES);
    }
    p.push(enc.encode('","usage":{"input_tokens":5,"output_tokens":1}}}\n\n'));
    expect(p.retainedBytes()).toBe(0);
    expect(p.end()).toBeNull();
  });

  it("a stream cut after message_start counts message_start's numbers, not complete", () => {
    const text = anthropicStream();
    const cut = text.slice(0, text.indexOf("event: content_block_delta") + 30);
    expect(parse("anthropic", [cut])).toEqual({
      ...ANTHROPIC_USAGE,
      outputTokens: 1,
      complete: false,
    });
  });

  it("no message_start → null; a non-numeric count or an odd model id is not kept", () => {
    expect(parse("anthropic", [ev("ping", {}), ev("message_stop", {})])).toBeNull();
    expect(
      parse("anthropic", [
        ev("message_start", {
          message: { model: "has spaces <b>", usage: { input_tokens: "12", output_tokens: -1 } },
        }),
        ev("message_stop", {}),
      ]),
    ).toEqual({
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: null,
      reasoningTokens: null,
      complete: true,
    });
  });

  it("malformed JSON and comment lines are ignored", () => {
    const text = `: keep-alive\n\nevent: message_start\ndata: {not json\n\n${anthropicStream()}`;
    expect(parse("anthropic", [text])).toEqual(ANTHROPIC_USAGE);
  });
});

describe("createSseUsageParser: OpenAI Responses", () => {
  it("response.completed: input (cached included), cached, output and reasoning tokens", () => {
    const expected: ProxyUsage = {
      model: "gpt-6-astra",
      inputTokens: 40,
      outputTokens: 9,
      cachedInputTokens: 32,
      reasoningTokens: 6,
      complete: true,
    };
    expect(parse("openai", [responsesStream("response.completed")])).toEqual(expected);
    expect(parse("openai", split(responsesStream("response.completed"), 5))).toEqual(expected);
  });

  it("response.failed → not complete with the usage it carries, or null when it carries none", () => {
    expect(parse("openai", [responsesStream("response.failed")])).toMatchObject({
      inputTokens: 40,
      outputTokens: 9,
      complete: false,
    });
    expect(parse("openai", [responsesStream("response.failed", null)])).toBeNull();
  });

  it("review IN-03: response.incomplete (e.g. max_output_tokens) finished with exact usage: complete, not estimated", () => {
    const stream = [
      ev("response.created", { response: { id: "resp_1", status: "in_progress" } }),
      ev("response.incomplete", {
        response: {
          id: "resp_1",
          model: "gpt-6-astra",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          usage: responsesUsage,
        },
      }),
    ].join("");
    expect(parse("openai", [stream])).toMatchObject({ inputTokens: 40, outputTokens: 9, complete: true });
    const body = enc.encode(
      JSON.stringify({ id: "resp_1", model: "gpt-6-astra", status: "incomplete", usage: responsesUsage }),
    );
    expect(usageFromJsonBody("openai", body)?.complete).toBe(true);
  });

  it("a stream cut before its terminal event counts nothing", () => {
    const text = responsesStream("response.completed");
    expect(parse("openai", [text.slice(0, text.indexOf("event: response.completed"))])).toBeNull();
  });

  it("review WR-03: an in-stream `error` event reaches onEvent (the limit classifier) and never counts as usage", () => {
    const seen: Array<[string, Record<string, unknown>]> = [];
    const p = createSseUsageParser("openai", (type, json) => void seen.push([type, json]));
    const limit = {
      code: "subscription_sharing_usage_limit_exceeded",
      message: "You have reached your ChatGPT plan usage limit",
      param: null,
    };
    p.push(enc.encode(ev("response.created", { response: { id: "resp_1", status: "in_progress" } })));
    p.push(enc.encode(ev("response.output_text.delta", { delta: "secret output" })));
    // Split across chunks, and once more without an `event:` line (typed by its JSON `type`).
    for (const c of split(ev("error", limit), 7)) p.push(c);
    p.push(enc.encode(`data: ${JSON.stringify({ type: "error", ...limit })}\n\n`));
    expect(p.end()).toBeNull();
    expect(seen.map(([type]) => type)).toEqual(["error", "error"]);
    for (const [, json] of seen) {
      expect(classifyStreamEvent("openai", json)).toEqual({
        kind: "limited",
        reason: "usage_limit",
        resetsAt: null,
      });
    }
    expect(JSON.stringify(seen)).not.toContain("secret output");
  });

  it("an over-large output_text delta is skipped without holding it", () => {
    const p = createSseUsageParser("openai");
    p.push(enc.encode('event: response.output_text.delta\ndata: {"delta":"'));
    p.push(enc.encode("z".repeat(2 * MiB)));
    expect(p.retainedBytes()).toBeLessThan(64);
    p.push(enc.encode('"}\n\n'));
    p.push(enc.encode(responsesStream("response.completed")));
    expect(p.end()?.inputTokens).toBe(40);
  });
});

describe("usageFromJsonBody", () => {
  it("a non-streaming Messages answer", () => {
    const body = enc.encode(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "secret output" }],
        usage: { input_tokens: 12, cache_read_input_tokens: 3, output_tokens: 7 },
      }),
    );
    expect(usageFromJsonBody("anthropic", body)).toEqual({
      model: "claude-opus-5-5",
      inputTokens: 15,
      outputTokens: 7,
      cachedInputTokens: 3,
      reasoningTokens: null,
      complete: true,
    });
  });

  it("a non-streaming Responses answer", () => {
    const body = enc.encode(
      JSON.stringify({ id: "resp_1", model: "gpt-6-astra", status: "completed", usage: responsesUsage }),
    );
    expect(usageFromJsonBody("openai", body)).toEqual({
      model: "gpt-6-astra",
      inputTokens: 40,
      outputTokens: 9,
      cachedInputTokens: 32,
      reasoningTokens: 6,
      complete: true,
    });
  });

  it("a body over the cap, not JSON, or without usage → null", () => {
    expect(MAX_JSON_USAGE_BYTES).toBe(4 * MiB);
    const big = enc.encode(
      JSON.stringify({ model: "m", pad: "p".repeat(MAX_JSON_USAGE_BYTES), usage: { input_tokens: 1 } }),
    );
    expect(usageFromJsonBody("anthropic", big)).toBeNull();
    expect(usageFromJsonBody("anthropic", enc.encode("{nope"))).toBeNull();
    expect(usageFromJsonBody("openai", enc.encode(JSON.stringify({ model: "m" })))).toBeNull();
  });
});
