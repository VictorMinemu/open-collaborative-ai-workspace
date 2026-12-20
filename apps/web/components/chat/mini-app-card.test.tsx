import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MiniAppCardRow } from "./mini-app-card";

it("keeps the title and explanation outside one deliberate action", () => {
  for (const [kind, title, action] of [
    ["mini_app", "Mini app", "Open app"],
    ["mini_app_draft", "App draft", "Review draft"],
  ] as const) {
    const html = renderToStaticMarkup(<MiniAppCardRow kind={kind} state="idle" onOpen={() => {}} />);
    expect(html).toContain(title);
    expect(html).toContain(action);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain("min-h-11");
    expect(html).not.toMatch(/iframe|href=|form action|srcdoc|password|\/api/);
    const denied = renderToStaticMarkup(<MiniAppCardRow kind={kind} state="unavailable" onOpen={() => {}} />);
    expect(denied).toContain("This app is unavailable.");
    expect(denied).not.toMatch(/iframe|href=|form action|\/api/);
  }
});
it("requires another deliberate action for a newer release, with no preview on the history row", () => {
  const html = renderToStaticMarkup(<MiniAppCardRow kind="mini_app" state="changed" onOpen={() => {}} />);
  expect(html).toContain("A new version is available.");
  expect(html).toContain("Review version");
  expect(html).not.toMatch(/href=|iframe|Open app/);
});
