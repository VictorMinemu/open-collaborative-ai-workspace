import type { ModelProxyProvider } from "@ocw/contracts";

/**
 * Usage extraction from a proxied model answer (07.18.1, D-10; RESEARCH §4 "Usage extraction"). The model proxy tees
 * every upstream answer of a generation route through one of these while the bytes pass to the client unchanged.
 *
 * Never keeps text: the SSE parser looks at an event's `data:` only when the event is usage-bearing (Anthropic
 * `message_start`, `message_delta`, `message_stop`; Responses `response.completed`, `response.failed`,
 * `response.incomplete`) or a limit signal with a listener (Responses `error`), or when it has no `event:` line yet and
 * its JSON `type` must be read. Every other event's
 * data is discarded as it streams, byte by byte, without ever being buffered or decoded. A usage-bearing event is held
 * (as bytes, at most `MAX_SSE_EVENT_BYTES`) only until its blank line, parsed once, and only its numbers and model id
 * are kept; an over-large one is dropped. Nothing here logs or throws on malformed input.
 *
 * Token convention (ADR-0018, the price table): `inputTokens` is the total input, cache reads included and reported apart
 * as `cachedInputTokens` (a subset). Anthropic reports uncached input, cache creation and cache read separately, so its
 * total is their sum; Responses' `input_tokens` already includes `input_tokens_details.cached_tokens`.
 */

/** One generation's usage, numbers and a model id only. */
export type ProxyUsage = {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  /**
   * The provider said the generation finished with exact counts (Anthropic `message_stop`; Responses
   * `response.completed` or `response.incomplete`, e.g. `max_output_tokens`: it ended and reported its usage, review
   * IN-03). False only for a cut or failed stream (the row is then `estimated`).
   */
  complete: boolean;
};

/** The largest single SSE event whose data is held for usage; a larger one is dropped, never buffered. */
export const MAX_SSE_EVENT_BYTES = 1_048_576;
/** The largest non-streaming JSON answer read for usage; a larger one is not counted. */
export const MAX_JSON_USAGE_BYTES = 4 * 1_048_576;
/** An `event:` value is a short name; a longer one is not a usage-bearing type. */
const MAX_EVENT_NAME_BYTES = 128;
/** A field name longer than this is not `event` or `data`. */
const MAX_FIELD_NAME_BYTES = 8;

const USAGE_EVENTS: Readonly<Record<ModelProxyProvider, ReadonlySet<string>>> = {
  anthropic: new Set(["message_start", "message_delta", "message_stop"]),
  openai: new Set(["response.completed", "response.failed", "response.incomplete"]),
};

/**
 * Events that carry a limit signal but no usage (07.18.1 review WR-03): the Responses API reports a mid-stream failure
 * as `event: error` (`{"type":"error","code":...}`). Held and parsed like a usage-bearing event, handed to `onEvent`
 * (the late-limit classifier) only, never counted as usage.
 */
const SIGNAL_EVENTS: Readonly<Record<ModelProxyProvider, ReadonlySet<string>>> = {
  anthropic: new Set(),
  openai: new Set(["error"]),
};

const LF = 0x0a;
const CR = 0x0d;
const COLON = 0x3a;
const SPACE = 0x20;

/** A non-negative safe integer, else null. */
function count(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** A model id as the provider names it (short, no spaces); anything else is not kept. */
function modelId(v: unknown): string | null {
  return typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(v) ? v : null;
}

function record(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The running state of an Anthropic answer: counts only. */
interface AnthropicState {
  model: string | null;
  started: boolean;
  input: number;
  cacheCreation: number;
  cacheRead: number | null;
  output: number;
  stopped: boolean;
}

function anthropicUsage(s: AnthropicState): ProxyUsage | null {
  if (!s.started) return null;
  return {
    model: s.model,
    inputTokens: s.input + s.cacheCreation + (s.cacheRead ?? 0),
    outputTokens: s.output,
    cachedInputTokens: s.cacheRead,
    reasoningTokens: null,
    complete: s.stopped,
  };
}

/** Applies one Anthropic `usage` object (message_start's or message_delta's, both cumulative) to the state. */
function applyAnthropicUsage(s: AnthropicState, usage: Record<string, unknown> | null): void {
  if (!usage) return;
  const input = count(usage.input_tokens);
  const creation = count(usage.cache_creation_input_tokens);
  const read = count(usage.cache_read_input_tokens);
  const output = count(usage.output_tokens);
  if (input !== null) s.input = input;
  if (creation !== null) s.cacheCreation = creation;
  if (read !== null) s.cacheRead = read;
  if (output !== null) s.output = output;
}

/** A Responses `response` object's usage (completed, failed or incomplete), or null when it carries none. */
function responsesUsage(response: Record<string, unknown> | null, complete: boolean): ProxyUsage | null {
  const usage = record(response?.usage);
  if (!usage) return null;
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  if (input === null && output === null) return null;
  return {
    model: modelId(response?.model),
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cachedInputTokens: count(record(usage.input_tokens_details)?.cached_tokens),
    reasoningTokens: count(record(usage.output_tokens_details)?.reasoning_tokens),
    complete,
  };
}

export interface SseUsageParser {
  /** One chunk of the answer, as it passes to the client (never modified, never kept). */
  push(bytes: Uint8Array): void;
  /** The stream ended (or was cut): the usage seen so far, or null when none was reported. */
  end(): ProxyUsage | null;
  /** Bytes the parser holds right now (tests: memory stays bounded). */
  retainedBytes(): number;
}

type LineKind = "pending" | "event" | "data" | "other";

/**
 * An incremental SSE usage parser for one provider's answer. Events are split on blank lines across chunk boundaries,
 * with `\n`, `\r\n` or `\r` line endings.
 */
export function createSseUsageParser(
  provider: ModelProxyProvider,
  /**
   * Each usage-bearing event, and each Responses `error` event (review WR-03), parsed once (07.18.1-16: the limit
   * signals of a stream already partly sent, e.g. a Responses `response.failed` or `error`). Must not keep the object
   * beyond the call; a throw is swallowed.
   */
  onEvent?: (type: string, json: Record<string, unknown>) => void,
): SseUsageParser {
  const usageEvents = USAGE_EVENTS[provider];
  const signals = onEvent ? SIGNAL_EVENTS[provider] : new Set<string>();
  /** The events whose data is held and parsed: usage-bearing ones, and limit signals when someone listens. */
  const wanted: ReadonlySet<string> = new Set([...usageEvents, ...signals]);
  const anthropic: AnthropicState = {
    model: null,
    started: false,
    input: 0,
    cacheCreation: 0,
    cacheRead: null,
    output: 0,
    stopped: false,
  };
  let openai: ProxyUsage | null = null;

  // The current line.
  let kind: LineKind = "pending";
  /** The field name bytes seen so far (pending lines only). */
  let head: number[] = [];
  /** The value's first byte is a single space to strip (the next value byte, possibly in a later chunk). */
  let stripSpace = false;
  let lineEmpty = true;
  let afterCr = false;
  /** The current `event:` value bytes (bounded). */
  let nameBytes: number[] = [];
  let nameTooLong = false;

  // The current event.
  /** The event's name, once its `event:` line ended (null = none yet: the JSON `type` decides). */
  let eventName: string | null = null;
  let dataParts: Uint8Array[] = [];
  let dataLen = 0;
  let hasData = false;
  /** The event is not usage-bearing, or its data is over the cap: its data is discarded. */
  let skip = false;

  const decoder = new TextDecoder();

  const resetEvent = () => {
    eventName = null;
    dataParts = [];
    dataLen = 0;
    hasData = false;
    skip = false;
  };

  const keepData = (bytes: Uint8Array) => {
    if (skip || bytes.length === 0) return;
    if (dataLen + bytes.length > MAX_SSE_EVENT_BYTES) {
      // Over the cap: drop what was held and discard the rest of this event.
      skip = true;
      dataParts = [];
      dataLen = 0;
      return;
    }
    // A copy: the caller's chunk is the client's and is never kept beyond this event.
    dataParts.push(bytes.slice());
    dataLen += bytes.length;
  };

  /** One usage-bearing (or untyped) event's JSON, parsed once; only numbers and the model id stay. */
  const dispatch = () => {
    if (skip || !hasData) return;
    if (eventName !== null && !wanted.has(eventName)) return;
    let json: Record<string, unknown> | null = null;
    try {
      const bytes = new Uint8Array(dataLen);
      let at = 0;
      for (const part of dataParts) {
        bytes.set(part, at);
        at += part.length;
      }
      json = record(JSON.parse(decoder.decode(bytes)));
    } catch {
      return;
    }
    if (!json) return;
    const type = eventName ?? (typeof json.type === "string" ? json.type : "");
    if (!wanted.has(type)) return;
    if (onEvent) {
      try {
        onEvent(type, json);
      } catch {
        // An observer's failure never touches the stream or the usage.
      }
    }
    if (!usageEvents.has(type)) return;
    if (provider === "anthropic") {
      if (type === "message_start") {
        const message = record(json.message);
        anthropic.started = true;
        anthropic.model = modelId(message?.model) ?? anthropic.model;
        applyAnthropicUsage(anthropic, record(message?.usage));
      } else if (type === "message_delta") {
        applyAnthropicUsage(anthropic, record(json.usage));
      } else {
        anthropic.stopped = true;
      }
      return;
    }
    // One terminal event per Responses answer: completed or incomplete (finished, exact counts; review IN-03), or
    // failed (not complete, the usage it carries, if any).
    openai = responsesUsage(
      record(json.response),
      type === "response.completed" || type === "response.incomplete",
    );
  };

  const endEvent = () => {
    dispatch();
    resetEvent();
  };

  /** The field name is known: route what was read past the colon to the value. */
  const decide = (name: string) => {
    kind = name === "event" ? "event" : name === "data" ? "data" : "other";
    if (kind === "data") {
      hasData = true;
      if (dataLen > 0) keepData(Uint8Array.of(LF));
      // An event whose name is known and not usage-bearing: its data is never held.
      if (eventName !== null && !wanted.has(eventName)) skip = true;
    }
    if (kind === "event") {
      nameBytes = [];
      nameTooLong = false;
    }
  };

  const valueBytes = (bytes: Uint8Array) => {
    if (bytes.length === 0) return;
    let v = bytes;
    if (stripSpace) {
      stripSpace = false;
      if (v[0] === SPACE) v = v.subarray(1);
      if (v.length === 0) return;
    }
    if (kind === "data") keepData(v);
    else if (kind === "event" && !nameTooLong) {
      if (nameBytes.length + v.length > MAX_EVENT_NAME_BYTES) {
        nameTooLong = true;
        nameBytes = [];
      } else {
        for (const b of v) nameBytes.push(b);
      }
    }
  };

  /** Part of the current line (no line ending inside). */
  const lineBytes = (seg: Uint8Array) => {
    if (seg.length === 0) return;
    lineEmpty = false;
    if (kind !== "pending") {
      valueBytes(seg);
      return;
    }
    // Still reading the field name: up to the colon, or more than any name we care about.
    const colon = seg.indexOf(COLON);
    const take = colon === -1 ? seg : seg.subarray(0, colon);
    if (head.length + take.length > MAX_FIELD_NAME_BYTES) {
      kind = "other";
      head = [];
      return;
    }
    for (const b of take) head.push(b);
    if (colon === -1) return;
    const name = String.fromCharCode(...head);
    head = [];
    if (name === "") {
      // A comment line (`: ping`).
      kind = "other";
      return;
    }
    decide(name);
    stripSpace = true;
    valueBytes(seg.subarray(colon + 1));
  };

  const endLine = () => {
    if (lineEmpty) {
      endEvent();
    } else {
      if (kind === "pending") {
        // A field with no colon: the whole line is the name and the value is empty.
        const name = String.fromCharCode(...head);
        decide(name);
      }
      if (kind === "event") {
        eventName = nameTooLong ? "" : decoder.decode(Uint8Array.from(nameBytes));
        // A name that is known and not usage-bearing: whatever data came before it is dropped now.
        if (!wanted.has(eventName)) {
          skip = true;
          dataParts = [];
          dataLen = 0;
        }
      }
    }
    kind = "pending";
    head = [];
    stripSpace = false;
    lineEmpty = true;
    nameBytes = [];
    nameTooLong = false;
  };

  return {
    push(bytes) {
      let pos = 0;
      while (pos < bytes.length) {
        if (afterCr) {
          afterCr = false;
          if (bytes[pos] === LF) {
            pos++;
            continue;
          }
        }
        let next = pos;
        while (next < bytes.length && bytes[next] !== LF && bytes[next] !== CR) next++;
        lineBytes(bytes.subarray(pos, next));
        if (next >= bytes.length) break;
        if (bytes[next] === CR) afterCr = true;
        endLine();
        pos = next + 1;
      }
    },
    end() {
      // A last event without its blank line (a cut stream) still counts when it parses.
      if (!lineEmpty || kind !== "pending") endLine();
      if (hasData) endEvent();
      return provider === "anthropic" ? anthropicUsage(anthropic) : openai;
    },
    retainedBytes() {
      return dataLen + head.length + nameBytes.length;
    },
  };
}

/**
 * The usage of a non-streaming JSON answer (Anthropic Messages, Responses), read the same way; null when the body is
 * over `MAX_JSON_USAGE_BYTES`, not JSON, or carries no usage.
 */
export function usageFromJsonBody(provider: ModelProxyProvider, bytes: Uint8Array): ProxyUsage | null {
  if (bytes.length > MAX_JSON_USAGE_BYTES) return null;
  let json: Record<string, unknown> | null;
  try {
    json = record(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
  if (!json) return null;
  if (provider === "openai") {
    const status = json.status;
    return responsesUsage(json, status === undefined || status === "completed" || status === "incomplete");
  }
  const usage = record(json.usage);
  if (!usage) return null;
  const s: AnthropicState = {
    model: modelId(json.model),
    started: true,
    input: 0,
    cacheCreation: 0,
    cacheRead: null,
    output: 0,
    stopped: true,
  };
  applyAnthropicUsage(s, usage);
  if (count(usage.input_tokens) === null && count(usage.output_tokens) === null) return null;
  return anthropicUsage(s);
}
