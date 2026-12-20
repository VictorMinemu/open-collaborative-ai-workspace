import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  AgentCardInput,
  AgentCardPatch,
  MiniAppCardView,
  MiniAppDraftCardView,
  PLATFORM_OWNED_CARD_KINDS,
  QuestionCardPayload,
} from "./agent-cards";

const appId = randomUUID(),
  versionId = randomUUID(),
  releaseId = randomUUID();
const draft = { appId, versionId };
const release = { appId, releaseId, state: "current", form: true };

it("accepts only inert, ID-based viewer fields and preserves question identity", () => {
  expect(MiniAppDraftCardView.parse(draft)).toEqual(draft);
  expect(MiniAppCardView.parse(release)).toEqual(release);
  expect(MiniAppCardView.parse({ appId, releaseId, state: "changed" })).toEqual({
    appId,
    releaseId,
    state: "changed",
  });
  for (const extra of [
    { url: "https://example.test/" },
    { html: "<form>" },
    { title: "Private title" },
    { values: { answer: "Entry" } },
    { approvalId: randomUUID() },
  ]) {
    expect(MiniAppDraftCardView.safeParse({ ...draft, ...extra }).success).toBe(false);
    expect(MiniAppCardView.safeParse({ ...release, ...extra }).success).toBe(false);
  }
  expect(MiniAppCardView.safeParse({ ...release, state: "changed" }).success).toBe(false);
  expect(QuestionCardPayload.parse({ questionId: appId })).toEqual({ questionId: appId });
  expect(QuestionCardPayload.safeParse({ questionId: appId, canAnswer: true }).success).toBe(false);
});

it("rejects generic posts and cannot attach a view to a regular card or patch", () => {
  const card = {
    kind: "deployment",
    status: "info",
    title: "Demo",
    summary: "Demo",
    fields: [],
    actions: [],
  };
  for (const kind of ["mini_app_draft", "mini_app"]) {
    expect(PLATFORM_OWNED_CARD_KINDS).toContain(kind);
    expect(AgentCardInput.safeParse({ ...card, kind }).success).toBe(false);
  }
  const fields = { miniApp: release, miniAppDraft: draft };
  expect(AgentCardInput.parse({ ...card, ...fields })).toEqual(card);
  expect(AgentCardPatch.safeParse({ expectedVersion: 1, ...fields }).success).toBe(false);
  expect(AgentCardPatch.parse({ expectedVersion: 1, status: "info", ...fields })).toEqual({
    expectedVersion: 1,
    status: "info",
  });
});
