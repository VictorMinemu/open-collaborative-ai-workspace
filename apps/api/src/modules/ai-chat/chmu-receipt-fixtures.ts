import { PRICE_TABLE_VERSION } from "@ocw/contracts";

/** Independent numeric oracle for the local model dialect. The synthetic
 * stream reports character counts. The paid union includes cache reads and
 * reasoning, which are subsets, never additional input or output. */
const free = {
  backend: "mock",
  cost_micros_usd: "0",
  price_ref: `${PRICE_TABLE_VERSION}:mock/mock-1`,
  model_id: "mock-1",
};
export const botSamples = [
  { inputTokens: 120, outputTokens: 20, cachedInputTokens: 11, reasoningTokens: 3 },
  { inputTokens: 180, outputTokens: 27, cachedInputTokens: 9, reasoningTokens: 4 },
] as const;
export const expectedCalls: Record<string, Record<string, number | string | null>> = {
  "chat.1": { ...free, kind: "chat", input_tokens: 100, output_tokens: 12, cached: 0, reasoning: 0 },
  "title.1": { ...free, kind: "title", input_tokens: 100, output_tokens: 9, cached: 0, reasoning: 0 },
  "agent_turn.1": {
    ...free,
    kind: "agent_turn",
    input_tokens: 120,
    output_tokens: 20,
    cached: 11,
    reasoning: 3,
  },
  "agent_turn.2": {
    ...free,
    kind: "invocation",
    input_tokens: 180,
    output_tokens: 27,
    cached: 9,
    reasoning: 4,
  },
  "work_zone.1": {
    backend: "pool_claude",
    model_id: "claude-opus-5-5",
    price_ref: null,
    cost_micros_usd: null,
    kind: "work_zone",
    input_tokens: 103,
    output_tokens: 20,
    cached: 3,
    reasoning: 0,
  },
  "private.1": { ...free, kind: "invocation", input_tokens: 100, output_tokens: 73, cached: 0, reasoning: 0 },
  "meeting_minutes.1": {
    ...free,
    kind: "invocation",
    input_tokens: 100,
    output_tokens: 350,
    cached: 0,
    reasoning: 0,
  },
};
export const expectedPolicy = {
  generations: 3,
  input_tokens: "700",
  output_tokens: "491",
  cost_micros_usd: "0",
};
export const expectedPersonal = {
  calls: "7",
  otherRecords: "0",
  inputTokens: "803",
  outputTokens: "511",
  cachedInputTokens: "23",
  reasoningTokens: "7",
  costMicrosUsd: "0",
  estimatedMicrosUsd: null,
  audioMs: "2000",
};
