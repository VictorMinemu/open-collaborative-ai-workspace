import { randomUUID } from "node:crypto";
import { WHATSAPP_SENTENCES, WhatsAppDraftResponse } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { DRAFT_SENTENCES, SENDING_SENTENCES } from "./personal-whatsapp";

/**
 * ADR-0189, finding 8: a plugin from before it parses the draft answer with its own contract, where every sentence is at
 * most 300 characters. Each sentence this API can put in that answer has to fit, or that plugin reads a refusal.
 */
describe("every draft sentence fits a plugin from before ADR-0189", () => {
  it("each card sentence, with the reply note, is at most 300 characters and parses", () => {
    expect(DRAFT_SENTENCES.length).toBeGreaterThan(0);
    for (const sentence of DRAFT_SENTENCES) {
      expect(sentence.length, sentence).toBeLessThanOrEqual(300);
      const answer = { ok: true, status: "card_posted", messageId: randomUUID(), sentence };
      expect(WhatsAppDraftResponse.safeParse(answer).success, sentence).toBe(true);
    }
  });

  it("each refusal sentence is at most 300 characters", () => {
    for (const [code, sentence] of Object.entries(WHATSAPP_SENTENCES))
      expect(sentence.length, code).toBeLessThanOrEqual(300);
  });

  it("each sentence of a send on words (ADR-0202) is at most 300 characters and parses", () => {
    expect(SENDING_SENTENCES.length).toBeGreaterThan(0);
    for (const sentence of SENDING_SENTENCES) {
      expect(sentence.length, sentence).toBeLessThanOrEqual(300);
      const answer = { ok: true, status: "sending", messageId: randomUUID(), sentence };
      expect(WhatsAppDraftResponse.safeParse(answer).success, sentence).toBe(true);
    }
  });
});
