import { describe, expect, it } from "vitest";
import { ApiRequestError } from "@/lib/api";
import { sendRefusal } from "./use-direct-chat-send";

/**
 * Phase 35 D-02 (POS-02): what a private chat does when the API refuses a message, as one pure rule the chat and the
 * onboarding stage share. A refused quoted reply restores the quote; a full queue, an unreadable source or a missing
 * file restores the draft; anything else marks the row failed for a retry.
 */

const err = (status: number, code: string) => new ApiRequestError(status, code, code);

describe("sendRefusal", () => {
  it("restores the quote on a 4xx other than 429, with the queue and source flags", () => {
    expect(sendRefusal(err(409, "queue_full"), { hasQuote: true })).toEqual({
      kind: "restore-quote",
      full: true,
      unreadable: false,
    });
    expect(sendRefusal(err(403, "context_unreadable"), { hasQuote: true })).toEqual({
      kind: "restore-quote",
      full: false,
      unreadable: true,
    });
    expect(sendRefusal(err(404, "file_not_found"), { hasQuote: true })).toEqual({
      kind: "restore-quote",
      full: false,
      unreadable: true,
    });
    expect(sendRefusal(err(404, "not_found"), { hasQuote: true })).toEqual({
      kind: "restore-quote",
      full: false,
      unreadable: false,
    });
  });

  it("restores the draft without a quote on a full queue, an unreadable source or a missing file", () => {
    expect(sendRefusal(err(409, "queue_full"), { hasQuote: false })).toEqual({
      kind: "restore-draft",
      full: true,
      unreadable: false,
      refresh: false,
    });
    expect(sendRefusal(err(403, "context_unreadable"), { hasQuote: false })).toEqual({
      kind: "restore-draft",
      full: false,
      unreadable: true,
      refresh: true,
    });
    expect(sendRefusal(err(404, "file_not_found"), { hasQuote: false })).toEqual({
      kind: "restore-draft",
      full: false,
      unreadable: true,
      refresh: false,
    });
  });

  it("marks the row failed on a 429, a 500, a network error, another 4xx without a quote or a non-API error", () => {
    expect(sendRefusal(err(429, "rate_limited"), { hasQuote: false })).toEqual({ kind: "failed" });
    expect(sendRefusal(err(429, "rate_limited"), { hasQuote: true })).toEqual({ kind: "failed" });
    expect(sendRefusal(err(500, "internal"), { hasQuote: true })).toEqual({ kind: "failed" });
    expect(sendRefusal(err(0, "network_error"), { hasQuote: true })).toEqual({ kind: "failed" });
    expect(sendRefusal(err(400, "invalid_body"), { hasQuote: false })).toEqual({ kind: "failed" });
    expect(sendRefusal(new Error("boom"), { hasQuote: true })).toEqual({ kind: "failed" });
    expect(sendRefusal(undefined, { hasQuote: false })).toEqual({ kind: "failed" });
  });

  it("keeps today's order: a refusal code restores the draft whatever its status once the quote rule passes", () => {
    expect(sendRefusal(err(429, "queue_full"), { hasQuote: true })).toEqual({
      kind: "restore-draft",
      full: true,
      unreadable: false,
      refresh: false,
    });
  });
});
