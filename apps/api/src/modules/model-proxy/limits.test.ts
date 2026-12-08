import { describe, expect, it } from "vitest";
import { cappedRetryAfter, classifyStreamEvent, classifyUpstream, MAX_RETRY_AFTER_SECONDS } from "./limits";

/**
 * Phase 07.18.1-16 (D-09; RESEARCH §4 "Cooldown signals", Pitfalls 6, 7): the pure verdicts of the model proxy. Only a
 * plan limit cools an account and only a dead credential retires one; every other refusal passes through untouched.
 */

const RESET = "1765400000";
const RESET_AT = new Date(Number(RESET) * 1000);

const rejected = (claim: string, extra: Record<string, string> = {}) => ({
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-representative-claim": claim,
  ...extra,
});

const anthropicError = (type: string) => ({ type: "error", error: { type, message: "m" } });
const openaiError = (code: string) => ({ error: { code, message: "m", type: "invalid_request_error" } });

describe("classifyUpstream: Anthropic", () => {
  it("a rejected 7-day window is a limit with the unified reset", () => {
    expect(
      classifyUpstream(
        "anthropic",
        429,
        rejected("seven_day", { "anthropic-ratelimit-unified-reset": RESET }),
        anthropicError("rate_limit_error"),
      ),
    ).toEqual({ kind: "limited", reason: "seven_day", resetsAt: RESET_AT });
  });

  it("a rejected 5-hour window reads its own reset when the unified one is absent; a Headers object works too", () => {
    const headers = new Headers({
      ...rejected("five_hour"),
      "anthropic-ratelimit-unified-5h-reset": RESET,
      "anthropic-ratelimit-unified-7d-reset": "1765900000",
    });
    expect(classifyUpstream("anthropic", 429, headers)).toEqual({
      kind: "limited",
      reason: "five_hour",
      resetsAt: RESET_AT,
    });
  });

  it("a per-model weekly window is weekly_model; no reset at all is null (5 minutes)", () => {
    expect(classifyUpstream("anthropic", 429, rejected("seven_day_opus"))).toEqual({
      kind: "limited",
      reason: "weekly_model",
      resetsAt: null,
    });
  });

  it("an overage or included-allowance refusal is transient (never cools)", () => {
    expect(classifyUpstream("anthropic", 429, rejected("overage")).kind).toBe("transient");
    expect(classifyUpstream("anthropic", 429, rejected("seven_day_overage_included")).kind).toBe("transient");
  });

  it("a 429 without unified-status rejected is a transient throttle (Pitfall 7)", () => {
    expect(
      classifyUpstream("anthropic", 429, { "retry-after": "1" }, anthropicError("rate_limit_error")),
    ).toEqual({ kind: "transient" });
    expect(
      classifyUpstream("anthropic", 429, { "anthropic-ratelimit-unified-status": "allowed_warning" }).kind,
    ).toBe("transient");
  });

  it("a 401 authentication_error is a dead credential; another 401 body is not", () => {
    expect(classifyUpstream("anthropic", 401, {}, anthropicError("authentication_error"))).toEqual({
      kind: "auth_failed",
    });
    expect(classifyUpstream("anthropic", 401, {}, null).kind).toBe("transient");
    expect(classifyUpstream("anthropic", 401, {}, anthropicError("permission_error")).kind).toBe("transient");
  });

  it("a 2xx is ok; an overload (529) and a server error are transient", () => {
    expect(classifyUpstream("anthropic", 200, {})).toEqual({ kind: "ok" });
    expect(classifyUpstream("anthropic", 204, {})).toEqual({ kind: "ok" });
    expect(classifyUpstream("anthropic", 529, {}, anthropicError("overloaded_error")).kind).toBe("transient");
    expect(classifyUpstream("anthropic", 500, {}, null).kind).toBe("transient");
  });
});

describe("classifyUpstream: OpenAI", () => {
  it("subscription_sharing_usage_limit_exceeded is a usage limit with no reset", () => {
    expect(
      classifyUpstream("openai", 429, {}, { error: { code: "subscription_sharing_usage_limit_exceeded" } }),
    ).toEqual({ kind: "limited", reason: "usage_limit", resetsAt: null });
  });

  it("an invalid user (401) and a not-eligible user (403) are dead credentials", () => {
    expect(classifyUpstream("openai", 401, {}, openaiError("subscription_sharing_invalid_user"))).toEqual({
      kind: "auth_failed",
    });
    expect(
      classifyUpstream("openai", 403, {}, openaiError("subscription_sharing_user_not_eligible")),
    ).toEqual({
      kind: "auth_failed",
    });
  });

  it("an unsupported capability (400), a throttle, an outage (503) and an unknown 401 pass through", () => {
    expect(
      classifyUpstream("openai", 400, {}, openaiError("subscription_sharing_unsupported_capability")),
    ).toEqual({ kind: "transient" });
    expect(
      classifyUpstream("openai", 429, { "retry-after": "1" }, openaiError("rate_limit_exceeded")).kind,
    ).toBe("transient");
    expect(
      classifyUpstream("openai", 503, {}, openaiError("subscription_sharing_usage_unavailable")).kind,
    ).toBe("transient");
    expect(classifyUpstream("openai", 401, {}, openaiError("invalid_api_key")).kind).toBe("transient");
    expect(classifyUpstream("openai", 200, {})).toEqual({ kind: "ok" });
  });
});

describe("classifyStreamEvent (after the first byte, never retried)", () => {
  it("a Responses response.failed with the usage limit code is a limit", () => {
    expect(
      classifyStreamEvent("openai", {
        type: "response.failed",
        response: { error: { code: "subscription_sharing_usage_limit_exceeded" } },
      }),
    ).toEqual({ kind: "limited", reason: "usage_limit", resetsAt: null });
  });

  it("a response.failed for a dead sign-in is auth_failed; another failure is transient; completion is ok", () => {
    expect(
      classifyStreamEvent("openai", {
        type: "response.failed",
        response: { error: { code: "subscription_sharing_invalid_user" } },
      }).kind,
    ).toBe("auth_failed");
    expect(
      classifyStreamEvent("openai", {
        type: "response.failed",
        response: { error: { code: "server_error" } },
      }).kind,
    ).toBe("transient");
    expect(classifyStreamEvent("openai", { type: "response.completed", response: {} }).kind).toBe("ok");
    expect(classifyStreamEvent("openai", null).kind).toBe("ok");
  });

  it("any Anthropic error event is transient", () => {
    expect(
      classifyStreamEvent("anthropic", { type: "error", error: { type: "overloaded_error", message: "m" } }),
    ).toEqual({ kind: "transient" });
    expect(classifyStreamEvent("anthropic", { type: "message_stop" }).kind).toBe("ok");
  });
});

describe("cappedRetryAfter", () => {
  it("caps seconds and HTTP dates at 60 seconds; drops anything unreadable", () => {
    expect(MAX_RETRY_AFTER_SECONDS).toBe(60);
    expect(cappedRetryAfter("1")).toBe("1");
    expect(cappedRetryAfter("3600")).toBe("60");
    const now = new Date("2026-12-08T10:00:00Z");
    expect(cappedRetryAfter("Tue, 08 Dec 2026 11:00:00 GMT", now)).toBe("60");
    expect(cappedRetryAfter("Tue, 08 Dec 2026 10:00:30 GMT", now)).toBe("30");
    expect(cappedRetryAfter("soon")).toBeNull();
    expect(cappedRetryAfter(null)).toBeNull();
  });
});
