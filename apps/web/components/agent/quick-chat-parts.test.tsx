import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { QuickAgentOptions, QuickChatHeader, QuickChatStateView } from "./quick-chat-parts";

const agent = { id: "id", name: "Nova", avatarUrl: "🌱", status: "ready" as const };
const agents = [agent, { ...agent, id: "disabled", name: "Old", status: "disabled" as const }];
const input = { agents, agent, onPick: () => {}, onNew: () => {} };
it("only exposes the new chat and open controls after an exchange and Hide only on desktop", () => {
  const compact = render(<QuickChatHeader {...input} chat={null} />);
  expect(compact).toContain("Nova");
  expect(compact).not.toContain("quick-chat-hide");
  expect(compact).not.toContain("quick-chat-open-in-app");
  expect(compact).not.toContain("quick-chat-new");
  const expanded = render(<QuickChatHeader {...input} chat={{ id: "chat", title: "Plans" }} />);
  expect(expanded).toContain('href="/agent/c/chat"');
  expect(expanded).toContain("quick-chat-new");
  const desktop = render(
    <QuickChatHeader {...input} chat={{ id: "chat", title: "Plans" }} onHide={() => {}} onOpen={() => {}} />,
  );
  expect(desktop).toContain("quick-chat-hide");
  expect(desktop).not.toContain("href=");
  expect(desktop).toContain("quick-chat-open-in-app");
});
it("only enables agents the viewer can use", () => {
  const picker = render(<QuickAgentOptions {...input} />);
  expect(picker).toContain("Turned off");
  expect(picker).toContain('aria-disabled="true"');
  expect(picker).toContain('aria-selected="true"');
});
it("provides a way back to the workspace without accepting a target from the renderer", () => {
  for (const [state, copy] of [
    ["empty", "You have no personal agent yet"],
    ["signed-out", "Sign in again in the app to use quick chat."],
    ["off", "The Agent section is turned off for you."],
  ] as const) {
    const html = render(<QuickChatStateView state={state} />);
    expect(html).toContain(copy);
    expect(html).toContain('href="/agent"');
  }
  const html = render(<QuickChatStateView state="error" retry={() => {}} />);
  expect(html).toContain("Try again");
  expect(html).not.toContain("href=");
});
