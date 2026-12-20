import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ChatSecretWarning } from "./chat-secret-warning";

it("offers a single accessible warning with no input or send override", () => {
  const html = renderToStaticMarkup(<ChatSecretWarning onEdit={() => {}} onRemove={() => {}} />);
  expect(html).toContain('role="alert"');
  for (const label of [
    "This message may contain a secret",
    "Edit message",
    "Remove detected text",
    "Open Keychain",
  ])
    expect(html).toContain(label);
  expect(html).toContain('href="/settings/keychain"');
  expect(html.match(/type="button"/g)).toHaveLength(2);
  expect(html).not.toMatch(/submit|clipboard|prefill|send anyway/i);
});

it("keeps all three warning actions usable on touch screens", () => {
  const html = renderToStaticMarkup(<ChatSecretWarning onEdit={() => {}} onRemove={() => {}} />);
  expect(html.match(/max-sm:min-h-11/g)).toHaveLength(3);
});
