import { describe, expect, it } from "vitest";
import {
  AgentChannelAsk,
  AgentChannelAskResponse,
  ASK_LIMITS,
  ASK_SENTENCES,
  AskRefusal,
  QuestionAnswer,
  QuestionAnswerRequest,
  QuestionAnswerResponse,
  QuestionState,
  QuestionUpdatedEvent,
  QuestionView,
} from "./questions";

const ID = "6f1c3b8e-2d4a-4b7c-9e1f-0a2b3c4d5e6f";
const ID2 = "0190f8a4-1b2c-7d3e-8f40-5a6b7c8d9e0f";

const ask = (over: Record<string, unknown> = {}) => ({
  eventId: ID,
  agentId: ID2,
  question: "Which supplier should I contact first?",
  options: ["Acme", "Globex", "Initech"],
  ...over,
});

const view = (over: Record<string, unknown> = {}) => ({
  id: ID,
  agentId: ID2,
  askedUserId: ID,
  question: "Which supplier should I contact first?",
  options: ["Acme", "Globex"],
  allowOther: true,
  state: "pending",
  answer: null,
  answeredBy: null,
  answeredAt: null,
  expiresAt: "2026-12-17T09:00:00.000Z",
  canAnswer: true,
  ...over,
});

describe("ocw_ask body (D-10)", () => {
  it("sets the limits exactly", () => {
    expect(ASK_LIMITS).toEqual({
      optionsMin: 2,
      optionsMax: 6,
      questionMax: 500,
      optionMax: 60,
      otherMax: 2000,
      openPerConversation: 5,
      expiryDays: 7,
    });
    expect(QuestionState.options).toEqual(["pending", "answered", "expired"]);
  });

  it("options must be 2–6 unique trimmed labels", () => {
    expect(AgentChannelAsk.safeParse(ask({ options: ["Only one"] })).success).toBe(false);
    expect(AgentChannelAsk.safeParse(ask({ options: ["1", "2", "3", "4", "5", "6", "7"] })).success).toBe(
      false,
    );
    expect(AgentChannelAsk.safeParse(ask({ options: ["1", "2", "3", "4", "5", "6"] })).success).toBe(true);
    expect(AgentChannelAsk.safeParse(ask({ options: ["Yes", " yes "] })).success).toBe(false);
    expect(AgentChannelAsk.safeParse(ask({ options: ["Yes", "   "] })).success).toBe(false);
    expect(AgentChannelAsk.safeParse(ask({ options: ["Yes", "o".repeat(61)] })).success).toBe(false);
    expect(AgentChannelAsk.safeParse(ask({ options: ["Yes", "o".repeat(60)] })).success).toBe(true);
    const parsed = AgentChannelAsk.parse(ask({ options: ["  Acme ", "Globex  "], allowOther: true }));
    expect(parsed.options).toEqual(["Acme", "Globex"]);
    expect(parsed.allowOther).toBe(true);
  });

  it("refuses an empty question, a question over 500 and extra keys; trims the question", () => {
    expect(AgentChannelAsk.safeParse(ask({ question: "  " })).success).toBe(false);
    expect(AgentChannelAsk.safeParse(ask({ question: "q".repeat(500) })).success).toBe(true);
    expect(AgentChannelAsk.safeParse(ask({ question: "q".repeat(501) })).success).toBe(false);
    expect(AgentChannelAsk.parse(ask({ question: "  Which one?  " })).question).toBe("Which one?");
    // The asked person is the turn's human, decided by the server; the model never names one.
    expect(AgentChannelAsk.safeParse(ask({ askedUserId: ID })).success).toBe(false);
  });

  it("answers the question and card ids or one fixed sentence per refusal", () => {
    expect(AgentChannelAskResponse.safeParse({ ok: true, questionId: ID, cardMessageId: ID2 }).success).toBe(
      true,
    );
    expect(
      AgentChannelAskResponse.safeParse({
        ok: false,
        code: "question_cap",
        sentence: ASK_SENTENCES.question_cap,
      }).success,
    ).toBe(true);
    expect(AgentChannelAskResponse.safeParse({ ok: false, code: "notice_cap", sentence: "x" }).success).toBe(
      false,
    );
    expect(Object.keys(ASK_SENTENCES).sort()).toEqual([...AskRefusal.options].sort());
    for (const sentence of Object.values(ASK_SENTENCES)) {
      expect(sentence.length).toBeGreaterThan(0);
      expect(sentence.length).toBeLessThanOrEqual(300);
      expect(sentence).not.toMatch(/[{}]/);
    }
    expect(ASK_SENTENCES.question_cap).toContain(String(ASK_LIMITS.openPerConversation));
  });
});

describe("answering (D-11, D-12)", () => {
  it("an answer carries exactly one of option or other", () => {
    expect(QuestionAnswerRequest.safeParse({ option: 1 }).success).toBe(true);
    expect(QuestionAnswerRequest.safeParse({ option: 0 }).success).toBe(true);
    expect(QuestionAnswerRequest.safeParse({ option: 5 }).success).toBe(true);
    expect(QuestionAnswerRequest.safeParse({ other: "x" }).success).toBe(true);
    expect(QuestionAnswerRequest.safeParse({}).success).toBe(false);
    expect(QuestionAnswerRequest.safeParse({ option: 1, other: "x" }).success).toBe(false);
    expect(QuestionAnswerRequest.safeParse({ option: 6 }).success).toBe(false);
    expect(QuestionAnswerRequest.safeParse({ option: -1 }).success).toBe(false);
    expect(QuestionAnswerRequest.safeParse({ option: 1.5 }).success).toBe(false);
    expect(QuestionAnswerRequest.safeParse({ other: "   " }).success).toBe(false);
  });

  it("other over 2000 refused", () => {
    expect(QuestionAnswerRequest.safeParse({ other: "o".repeat(2000) }).success).toBe(true);
    expect(QuestionAnswerRequest.safeParse({ other: "o".repeat(2001) }).success).toBe(false);
  });

  it("an answer is an option with its label, or Other (both null) with the answer message", () => {
    expect(QuestionAnswer.safeParse({ option: 1, label: "Globex", messageId: ID }).success).toBe(true);
    expect(QuestionAnswer.safeParse({ option: null, label: null, messageId: ID }).success).toBe(true);
    expect(QuestionAnswer.safeParse({ option: 1, label: null, messageId: ID }).success).toBe(false);
    expect(QuestionAnswer.safeParse({ option: null, label: "Globex", messageId: ID }).success).toBe(false);
    expect(QuestionAnswer.safeParse({ option: null, label: null, messageId: ID, text: "x" }).success).toBe(
      false,
    );
  });

  it("a view's answer matches its state and its options", () => {
    expect(QuestionView.safeParse(view()).success).toBe(true);
    const answered = {
      state: "answered",
      answer: { option: 1, label: "Globex", messageId: ID2 },
      answeredBy: ID,
      answeredAt: "2026-12-10T09:05:00.000Z",
      canAnswer: false,
    };
    expect(QuestionView.safeParse(view(answered)).success).toBe(true);
    expect(QuestionView.safeParse(view({ ...answered, state: "pending" })).success).toBe(false);
    expect(QuestionView.safeParse(view({ state: "answered" })).success).toBe(false);
    expect(
      QuestionView.safeParse(view({ ...answered, answer: { option: 2, label: "Initech", messageId: ID2 } }))
        .success,
    ).toBe(false);
    expect(QuestionView.safeParse(view({ state: "expired", canAnswer: false })).success).toBe(true);
    expect(QuestionView.safeParse(view({ extra: true })).success).toBe(false);
    expect(QuestionAnswerResponse.safeParse({ question: view(answered), messageId: ID2 }).success).toBe(true);
  });

  it("question.updated carries ids and state only", () => {
    expect(QuestionUpdatedEvent.safeParse({ questionId: ID, state: "answered" }).success).toBe(true);
    expect(
      QuestionUpdatedEvent.safeParse({ questionId: ID, state: "answered", text: "Globex" }).success,
    ).toBe(false);
  });
});
