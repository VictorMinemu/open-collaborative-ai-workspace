import { expect, it } from "vitest";
import { chatInput, classifyInput, feedbackChoices, workChoices, workInput } from "./growth-input";

const typed = { isTrusted: true, inputType: "insertText", isComposing: false };
const choice = { id: crypto.randomUUID(), title: "Brief", version: "1.2.0" };
const selected = { ...choice, kind: "correction" as const };
it("only accepts trusted keyboard changes or an actual composition", () => {
  expect(classifyInput("new", typed, true, false)).toBe("typed");
  expect(classifyInput("new", typed, false, false)).toBe("excluded");
  expect(classifyInput("new", { ...typed, isTrusted: false }, true, false)).toBe("excluded");
  expect(
    classifyInput("new", { ...typed, inputType: "insertCompositionText", isComposing: true }, false, true),
  ).toBe("typed");
  expect(
    classifyInput("new", { ...typed, inputType: "insertCompositionText", isComposing: true }, false, false),
  ).toBe("excluded");
  for (const inputType of ["deleteContentBackward", "insertLineBreak", "deleteContentForward"])
    expect(classifyInput("typed", { ...typed, inputType }, true, false)).toBe("typed");
});
it("keeps inserted, replaced and ambiguous text excluded through retries, undo and later edits", () => {
  for (const inputType of [
    "insertFromPaste",
    "insertFromDrop",
    "insertReplacementText",
    "insertFromDictation",
    "historyUndo",
    "historyRedo",
    "insertFromYank",
    "",
  ]) {
    const state = classifyInput("typed", { ...typed, inputType }, true, false);
    expect(state).toBe("excluded");
    expect(classifyInput(state, typed, true, false)).toBe("excluded");
    expect(chatInput(state, selected, [choice])).toEqual({ kind: "excluded" });
    expect(workInput(state, selected, [choice])).toEqual({ kind: "excluded" });
  }
});
it("only sends a matching live reference, with the ordinary typed marker, never display data", () => {
  expect(chatInput("new", selected, [choice])).toEqual({ kind: "excluded" });
  expect(chatInput("typed", selected, [choice])).toEqual({
    kind: "typed",
    feedback: { kind: "correction", invocationMessageId: choice.id },
  });
  expect(workInput("typed", { ...selected, kind: "instruction" }, [choice])).toEqual({
    kind: "typed",
    feedback: { kind: "instruction", skillVersionId: choice.id },
  });
  expect(workInput("typed", null, [choice])).toEqual({ kind: "typed" });
  for (const options of [[], [{ ...choice, version: "2.0.0" }]])
    expect(chatInput("typed", selected, options)).toEqual({ kind: "excluded" });
});
it("only offers a sender's delivered, readable, verified invocations in this conversation", () => {
  const invokedSkill = {
    skillId: "skill",
    version: choice.version,
    title: choice.title,
    name: "brief",
    state: "used" as const,
    readable: true,
  };
  const message = {
    authorKind: "user" as const,
    authorId: "me",
    id: choice.id,
    conversationId: "conv",
    status: "sent" as const,
    editedAt: null,
    invokedSkill,
    feedbackForSkill: true as const,
  };
  const rows = [
    message,
    { ...message, authorId: "peer" },
    { ...message, status: "streaming" as const },
    { ...message, conversationId: "other" },
    { ...message, deletedAt: "today" },
    { ...message, editedAt: "today" },
    {
      ...message,
      contextRefs: [{ kind: "channel" as const, ordinal: 1, label: null, readable: false, href: null }],
    },
    { ...message, hasQuote: true as const },
    { ...message, feedbackForSkill: undefined },
    { ...message, invokedSkill: { ...invokedSkill, readable: false } },
  ];
  expect(feedbackChoices(rows, "me", "conv")).toEqual([choice]);
  expect(feedbackChoices(rows, "admin", "conv")).toEqual([]);
});
it("never offers planned or hidden bundle versions", () => {
  const skill = {
    id: "skill",
    feedbackVersionId: choice.id,
    version: choice.version,
    title: choice.title,
    scope: "personal" as const,
    required: false,
  };
  const view = {
    skills: [skill, { ...skill, feedbackVersionId: undefined }],
    state: "loaded" as const,
    shared: false,
    deviceOwner: true,
    hidden: 1,
  };
  expect(workChoices(view)).toEqual([choice]);
  expect(workChoices({ ...view, state: "pending" })).toEqual([]);
  expect(workChoices(undefined)).toEqual([]);
});
