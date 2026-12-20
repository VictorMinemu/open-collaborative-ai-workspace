import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { ContextRefChip } from "./context-ref-chip";
import { ContextTray } from "./context-tray";

const context = { label: "#general", ref: { kind: "channel" as const, conversationId: "c" } };
const props = { suggestion: context, attach: () => {}, remove: () => {} };
it("keeps inaccessible draft references removable without their previous names or suggestions", () => {
  const denied = render(
    <ContextTray
      {...props}
      unavailable
      attached={[context, { ...context, label: "#saved", ref: { ...context.ref, conversationId: "s" } }]}
      attachFile={() => {}}
    />,
  );
  expect(denied).not.toMatch(/general|saved|ask-context-suggestion/);
  expect(denied).toContain("Remove unavailable context 1");
  expect(denied).toContain("Remove unavailable context 2");
});

it("offers a context only when adding it is possible and never attaches by default", () => {
  const first = render(<ContextTray {...props} attached={[]} />);
  expect(first).toContain("Ask about #general");
  expect(first).not.toContain('data-testid="context-chip"');
  const selected = render(<ContextTray {...props} attached={[context]} />);
  expect(selected).toContain("Remove #general");
  expect(selected).not.toContain(">#general</span>");
  expect(selected).not.toContain("Ask about");
  const full = render(
    <ContextTray
      {...props}
      attached={[1, 2, 3].map((n) => ({ ...context, ref: { ...context.ref, conversationId: String(n) } }))}
    />,
  );
  expect(full).not.toContain("ask-context-suggestion");
  expect(full.match(/data-testid="context-chip"/gu)).toHaveLength(3);
});
it("renders the reader's current label without ever linking an unreadable chip", () => {
  const item = { kind: "channel" as const, ordinal: 1, readable: true, label: "#general", href: "/chat/c" };
  const chip = render(<ContextRefChip item={item} />);
  expect(chip).toContain("About #general");
  expect(chip).toContain('href="/chat/c"');
  const hidden = render(<ContextRefChip item={{ ...item, readable: false }} />);
  expect(hidden).not.toContain("href");
  expect(hidden).not.toContain("general");
  expect(hidden).toContain('data-readable="false"');
  expect(hidden).toContain("whitespace-normal");
  expect(hidden).not.toContain("truncate");
  expect(hidden).toContain("min-h-7");
});
