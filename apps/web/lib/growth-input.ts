import type {
  LearningFeedbackKind,
  LearningInput,
  Message,
  SessionSkillsView,
  WorkLearningInput,
} from "@ocw/contracts";

export type DraftOrigin = "new" | "typed" | "excluded";
export interface FeedbackChoice {
  id: string;
  title: string;
  version: string;
}
export type FeedbackSelection = FeedbackChoice & { kind: LearningFeedbackKind };

/** This hint is intentionally one-way until submit. Keep no keys, timing, text, clipboard or device data. */
export function classifyInput(
  previous: DraftOrigin,
  event: Pick<InputEvent, "inputType" | "isTrusted" | "isComposing">,
  keyboard: boolean,
  composition: boolean,
): DraftOrigin {
  if (previous === "excluded" || !event.isTrusted) return "excluded";
  if (composition && event.isComposing && event.inputType === "insertCompositionText") return "typed";
  if (!keyboard || event.isComposing) return "excluded";
  switch (event.inputType) {
    case "insertText":
    case "insertLineBreak":
    case "insertParagraph":
    case "deleteContentBackward":
    case "deleteContentForward":
    case "deleteWordBackward":
    case "deleteWordForward":
      return "typed";
    default:
      return "excluded";
  }
}
type Source = Pick<
  Message,
  | "id"
  | "authorId"
  | "authorKind"
  | "status"
  | "editedAt"
  | "deletedAt"
  | "conversationId"
  | "invokedSkill"
  | "feedbackForSkill"
  | "hasQuote"
  | "contextRefs"
>;
export function feedbackChoices(
  rows: readonly Source[],
  sender: string,
  conversationId: string,
): FeedbackChoice[] {
  return rows
    .slice(-100)
    .reverse()
    .flatMap((row) => {
      const skill = row.invokedSkill;
      if (
        !sender ||
        row.authorKind !== "user" ||
        row.authorId !== sender ||
        row.status !== "sent" ||
        row.editedAt ||
        row.deletedAt ||
        row.conversationId !== conversationId ||
        row.hasQuote ||
        row.contextRefs?.length ||
        !row.feedbackForSkill ||
        !skill?.readable ||
        !skill.title ||
        !skill.version ||
        !skill.skillId ||
        skill.state !== "used"
      )
        return [];
      return [{ id: row.id, title: skill.title, version: skill.version }];
    })
    .slice(0, 10);
}
export function workChoices(view?: SessionSkillsView): FeedbackChoice[] {
  if (view?.state !== "loaded") return [];
  return view.skills.flatMap((s) =>
    s.id && s.feedbackVersionId ? [{ id: s.feedbackVersionId, title: s.title, version: s.version }] : [],
  );
}
export function stillAvailable(selected: FeedbackSelection, choices: readonly FeedbackChoice[]) {
  return choices.some((c) => c.id === selected.id && c.version === selected.version);
}
export function chatInput(
  origin: DraftOrigin,
  selected: FeedbackSelection | null,
  choices: readonly FeedbackChoice[],
): LearningInput {
  if (origin !== "typed" || (selected && !stillAvailable(selected, choices))) return { kind: "excluded" };
  return selected
    ? { kind: "typed", feedback: { kind: selected.kind, invocationMessageId: selected.id } }
    : { kind: "typed" };
}
export function workInput(
  origin: DraftOrigin,
  selected: FeedbackSelection | null,
  choices: readonly FeedbackChoice[],
): WorkLearningInput {
  if (origin !== "typed" || (selected && !stillAvailable(selected, choices))) return { kind: "excluded" };
  return selected
    ? { kind: "typed", feedback: { kind: selected.kind, skillVersionId: selected.id } }
    : { kind: "typed" };
}
