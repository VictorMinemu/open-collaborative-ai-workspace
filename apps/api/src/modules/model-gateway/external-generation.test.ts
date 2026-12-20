import { expect, it } from "vitest";
import { checkExternalWire } from "./external-generation";
import { ExternalQuote } from "./external-pricing";

const tariff = {
  revision: 1,
  model: { backend: "mock", provider: "mock", modelId: "mock-1" },
  providerRevision: "fixture-1",
  from: "2020-01-01T00:00:00Z",
  until: "2099-01-01T00:00:00Z",
  maxInput: 8192,
  maxOutput: 512,
  maxReasoning: 0,
  overhead: 2,
  inputPerMillion: 5000,
  outputPerMillion: 15000,
  reasoningPerMillion: 0,
  conversionNumerator: 3,
  conversionDenominator: 2,
  selfHosted: false,
};
const quote = ExternalQuote.parse({ tariff, maximum: 76 });
it("accepts only the serialized single model request and a conservative bound on all input bytes", () => {
  const data = {
    model: "mock-1",
    max_tokens: 512,
    messages: [
      { role: "system", content: "Purpose" },
      { role: "user", content: "Ticket" },
    ],
  };
  const check = (patch: Record<string, unknown>) =>
    checkExternalWire(JSON.stringify({ ...data, ...patch }), quote);
  expect(check({})).toBe(true);
  for (const patch of [
    { model: "another" },
    { tools: [] },
    { max_tokens: 513 },
    { messages: [...data.messages, { role: "user", content: "x".repeat(9000) }] },
    { stream: true },
    { temperature: 1 },
    { reasoning_effort: "high" },
  ])
    expect(check(patch)).toBe(false);
});
