import {
  applyWidgetUpdate,
  type Message,
  readWidget,
  type WidgetPanel,
  type WidgetUpdate,
} from "@ocw/contracts";

// An update can only refer to a continuous chain of paired, unmodified private turns.
export function resolveAnswer(history: readonly Message[], answer: Message, viewer: string) {
  const patches: WidgetUpdate[] = [];
  let current = answer;
  for (let i = history.length - 1; i >= 0; i -= 2) {
    const question = history[i];
    if (
      question?.authorKind !== "user" ||
      question.authorId !== viewer ||
      current.authorKind !== "agent" ||
      current.authorId !== answer.authorId ||
      (current.origin && current.origin.kind !== "mention") ||
      question.seq >= current.seq ||
      [question, current].some(
        (m) =>
          m.conversationId !== answer.conversationId ||
          m.organizationId !== answer.organizationId ||
          m.deletedAt ||
          m.editedAt ||
          m.threadId ||
          m.hasQuote ||
          m.quote ||
          m.attachments?.length ||
          m.card ||
          !["sent", "completed"].includes(m.status),
      )
    )
      return null;
    const widget = readWidget(current.body);
    if (!widget) return null;
    if (widget.source === "update") {
      const previous = history[i - 1];
      if (!previous || previous.seq >= question.seq || patches.length >= 8) return null;
      patches.unshift(widget);
      current = previous;
      continue;
    }
    if (!patches.length) return { widget, prompt: question.body, key: current.id };
    let panel: WidgetPanel;
    if (widget.source === "panel") panel = widget;
    else if (widget.source === "message")
      panel = {
        source: "panel",
        title: widget.title,
        series: [{ id: "data", label: widget.title, points: widget.points }],
        blocks: [{ type: "chart", id: "plot", series: "data", kind: widget.view }],
      };
    else if (widget.source === "requests")
      panel = {
        source: "panel",
        title: widget.person ?? "Tandem",
        person: widget.person,
        days: widget.days,
        blocks: widget.views.map((view) => ({ type: "work", id: view, view })),
      };
    else return null;
    for (const patch of patches) {
      const next = applyWidgetUpdate(panel, patch);
      if (!next) return null;
      panel = next;
    }
    return { widget: panel, prompt: question.body, key: current.id };
  }
  return null;
}
