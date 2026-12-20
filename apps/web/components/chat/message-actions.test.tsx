import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { hasMessageActions, MessageActions } from "./message-actions";

it("provides a keyboard trigger even when copy is the only action", () => {
  const actions = { onCopyMarkdown: () => {}, onCopyText: () => {} };
  expect(hasMessageActions(actions)).toBe(true);
  expect(renderToStaticMarkup(<MessageActions actions={actions} />)).toContain('aria-label="More actions"');
});
