import { describe, expect, it } from "vitest";
import { AgentCardInput, AgentCardKind, QuestionCardPayload } from "./agent-cards";

const QUESTION = "8f14e45f-ceea-4e67-a0b2-1c2d3e4f5a6b";

/** A card an agent may post; only `kind` varies between the cases below. */
const input = {
  kind: "report",
  title: "Weekly report",
  fields: [],
  status: "info",
  actions: [],
  summary: "The weekly report.",
};

describe("the question card (07.24 D-10)", () => {
  it("is the last card kind, after the platform-owned hr card", () => {
    expect(AgentCardKind.options.at(-1)).toBe("question");
    expect(AgentCardKind.options.indexOf("question")).toBe(AgentCardKind.options.indexOf("hr") + 1);
  });

  it("is platform-owned: the agent card input refuses it like browser, task and hr", () => {
    expect(AgentCardInput.safeParse(input).success).toBe(true);
    for (const kind of ["question", "browser", "task", "hr"]) {
      expect(AgentCardInput.safeParse({ ...input, kind }).success, kind).toBe(false);
    }
  });

  it("stores only the question's id as its payload", () => {
    expect(QuestionCardPayload.parse({ questionId: QUESTION })).toEqual({ questionId: QUESTION });
    expect(QuestionCardPayload.safeParse({ questionId: QUESTION, question: "Which one?" }).success).toBe(
      false,
    );
    expect(QuestionCardPayload.safeParse({ questionId: "not-an-id" }).success).toBe(false);
    expect(QuestionCardPayload.safeParse({}).success).toBe(false);
  });
});
