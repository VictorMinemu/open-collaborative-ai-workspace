import { CalendarDays } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AgentPagePane } from "./agent-page-pane";
import { agentLayout, createListReturn } from "./list-return";

it("keeps one selected pane on phones and the readable split from 768", () => {
  for (const width of [320, 390, 639, 640, 767, 768, 1023, 1024, 1279, 1280, 1440]) {
    const desktop = width >= 768;
    expect(agentLayout(desktop, false)).toEqual({ list: true, detail: desktop });
    expect(agentLayout(desktop, true)).toEqual({ list: desktop, detail: true });
  }
});
it("returns to a row by stable identity, discards other owners and never persists a private title", () => {
  const memory = createListReturn();
  const item = { target: "chat:00000000-0000-4000-8000-000000000002", scrollTop: 233, offset: 65 };
  const scope = "workspace/user/agent";
  memory.remember(scope, item);
  expect(memory.take(scope)).toEqual(item);
  expect(memory.take(scope)).toBeNull();
  memory.remember(scope, item);
  expect(memory.take(scope + "2")).toBeNull();
  expect(memory.take(scope)).toBeNull();
  for (const target of [
    "Private label",
    "../agent",
    "https://invalid.test",
    "chat:user",
    "agent-entry-usage?text",
  ]) {
    memory.remember(scope, { ...item, target });
    expect(memory.take(scope)).toBeNull();
  }
  memory.remember(scope, { ...item, target: "agent-entry-meetings" });
  expect(memory.take(scope)?.target).toBe("agent-entry-meetings");
  memory.remember(scope, item);
  memory.clear();
  expect(memory.take(scope)).toBeNull();
});
it("keeps the active page heading and safe Back control reachable at enlarged text", () => {
  const html = renderToStaticMarkup(
    <AgentPagePane page="meetings" icon={CalendarDays} title="Meetings" backHref="/agent" status="">
      <p>Upcoming meetings</p>
    </AgentPagePane>,
  );
  expect(html).toContain('data-testid="agent-page-back"');
  expect(html).toContain("size-11");
  expect(html).toContain("safe-area-inset-top");
  expect(html).toContain("safe-area-inset-bottom");
  expect(html).toContain("min-h-14");
  expect(html).toMatch(/<h1[^>]*tabindex="-1"/iu);
});

it("keeps a pending return through a cancelled layout pass without restoring it on another login or over a new action", () => {
  const memory = createListReturn();
  const here = "org/user/sam";
  const target = { target: "agent-entry-scheduled", scrollTop: 74, offset: 44 };
  memory.remember(here, target);
  expect(memory.peek(here)).toEqual(target);
  expect(memory.peek(here)).toEqual(target);
  const stale = memory.peek(here);
  memory.remember(here, { ...target, target: "agent-entry-approvals" });
  expect(memory.take(here, stale)).toBeNull();
  expect(memory.peek(here)?.target).toBe("agent-entry-approvals");
  expect(memory.peek("org/other/sam")).toBeNull();
  expect(memory.peek(here)).toBeNull();
});
