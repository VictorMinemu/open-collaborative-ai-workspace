import { describe, expect, it } from "vitest";
import { AgentCard, AgentCardInput } from "./agent-cards";
import type { SkillDraftCardView } from "./skill-store";

/**
 * Phase 07.27 (D-11; UI-SPEC R11): the `skill_draft` card's per-viewer view rides on `AgentCard.skillDraft`, composed by
 * the API for the one person the draft was made for; an agent's postable card never carries it.
 */

const ID = "8f14e45f-ceea-4e67-a0b2-1c2d3e4f5a6b";
const AT = "2026-12-12T10:00:00.000Z";

const view = {
  draftId: ID,
  mode: "new",
  state: "pending",
  title: "Supplier emails",
  name: "supplier-emails",
  description: "How we write to suppliers.",
  body: "# Supplier emails\n\nBe brief.\n",
  files: [{ path: "SKILL.md", bytes: 120 }],
  current: null,
  next: "1.0.0",
  changelog: null,
  changedFiles: null,
  findings: [],
  outsideContent: false,
  expiresAt: AT,
  skillId: null,
  mayDecide: true,
} satisfies SkillDraftCardView;

const card = {
  kind: "skill_draft",
  title: "New skill: Supplier emails",
  fields: [],
  status: "pending",
  actions: [],
  version: 1,
  decision: null,
  updatedAt: AT,
  platformOwned: true,
};

describe("AgentCard.skillDraft (07.27 D-11)", () => {
  it("accepts a valid skill draft view and null", () => {
    expect(AgentCard.parse({ ...card, skillDraft: view }).skillDraft).toEqual(view);
    expect(AgentCard.parse({ ...card, skillDraft: null }).skillDraft).toBeNull();
    expect(AgentCard.parse(card)).not.toHaveProperty("skillDraft");
  });

  it("refuses a view with an extra key (a strict view: nothing an agent could smuggle)", () => {
    expect(AgentCard.safeParse({ ...card, skillDraft: { ...view, secret: "x" } }).success).toBe(false);
    expect(
      AgentCard.safeParse({ ...card, skillDraft: { ...view, blocked: { code: "secret", text: "sk-..." } } })
        .success,
    ).toBe(false);
  });

  it("a blocked view names the code, the file and the line only", () => {
    const blocked = { ...view, state: "blocked", blocked: { code: "secret", path: "SKILL.md", line: 9 } };
    expect(AgentCard.parse({ ...card, skillDraft: blocked }).skillDraft?.blocked).toEqual({
      code: "secret",
      path: "SKILL.md",
      line: 9,
    });
  });

  it("AgentCardInput strips it, so only the API composes it", () => {
    const posted = AgentCardInput.parse({
      kind: "report",
      title: "Weekly report",
      fields: [],
      status: "info",
      actions: [],
      summary: "The weekly report.",
      skillDraft: view,
    });
    expect(posted).not.toHaveProperty("skillDraft");
  });
});
