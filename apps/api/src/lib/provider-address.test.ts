import { describe, expect, it } from "vitest";
import { ANTHROPIC_UPSTREAM, anthropicUpstream, sameServer } from "./provider-address";

describe("sameServer (ADR-0195)", () => {
  it.each([
    ["https://a.example/v1", "https://a.example/v1/"],
    ["https://a.example/v1", "https://A.example:443/other"],
    ["http://localhost:8000/v1", "http://localhost:8000"],
  ])("%s and %s are one server", (a, b) => expect(sameServer(a, b)).toBe(true));

  it.each([
    ["https://a.example", "https://b.example"],
    ["https://a.example", "https://a.example.b.example"],
    ["https://a.example", "https://a.example@b.example"],
    ["https://a.example", "http://a.example"],
    ["https://a.example", "https://a.example:8443"],
    ["https://a.example", null],
    ["not an address", "not an address"],
  ])("%s and %s are not", (a, b) => expect(sameServer(a, b)).toBe(false));
});

it("the pool's accounts go to Anthropic, or to the operator's test override", () => {
  expect(anthropicUpstream({ OCW_MODEL_PROXY_ANTHROPIC_BASE_URL: null })).toBe(ANTHROPIC_UPSTREAM);
  expect(anthropicUpstream({ OCW_MODEL_PROXY_ANTHROPIC_BASE_URL: "http://fake:1/" })).toBe("http://fake:1");
});
