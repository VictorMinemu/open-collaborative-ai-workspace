import type { WorkSession } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

let sessions: Partial<WorkSession>[] = [];
vi.mock("@/lib/workzone-queries", async (actual) => ({
  ...(await actual<typeof import("@/lib/workzone-queries")>()),
  useWorkSessions: () => ({ data: sessions }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/work-zone",
}));
const renderToStaticMarkup = (node: ReactElement) =>
  render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);

const { PromptSource, SessionFamily, SourcedBody } = await import("./child-sessions");

const parent = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "Lead the release",
  runtime: "claude-code",
  status: "idle",
  createdAt: "2026-12-28T10:00:00.000Z",
  updatedAt: "2026-12-28T10:00:00.000Z",
  pendingApprovals: 0,
  queuedCount: 0,
} as unknown as WorkSession;
const child = {
  ...parent,
  id: "22222222-2222-4222-8222-222222222222",
  title: "Review the parser",
  runtime: "codex",
  status: "running",
  parentSessionId: parent.id,
} as WorkSession;

beforeEach(() => {
  sessions = [parent, child];
});

describe("SessionFamily (ADR-0158)", () => {
  it("lists a session's children with their state, each a link", () => {
    const html = renderToStaticMarkup(<SessionFamily session={parent} />);
    expect(html).toContain('aria-label="Child sessions"');
    expect(html).toContain(`href="/work-zone/${child.id}"`);
    expect(html).toContain("Review the parser");
    expect(html).toContain("Working");
  });

  it("links a child to its parent, also when the viewer's list does not have it", () => {
    expect(renderToStaticMarkup(<SessionFamily session={child} />)).toContain("Lead the release");
    sessions = [child];
    const html = renderToStaticMarkup(<SessionFamily session={child} />);
    expect(html).toContain(`href="/work-zone/${parent.id}"`);
    expect(html).toContain("Parent session");
  });

  it("draws nothing for a session with no family", () => {
    sessions = [parent];
    expect(renderToStaticMarkup(<SessionFamily session={parent} />)).toBe("");
  });

  it("says a stopped child stopped", () => {
    sessions = [parent, { ...child, status: "archived" }];
    expect(renderToStaticMarkup(<SessionFamily session={parent} />)).toContain("Stopped");
  });
});

describe("settling a child from its parent's list (ADR-0201)", () => {
  const done = { ...child, status: "idle", canRename: true } as WorkSession;
  const settled = { ...done, title: "Old review", settledAt: "2026-12-28T11:00:00.000Z" } as WorkSession;

  it("gives a child the same actions as its sidebar row, always shown on touch", () => {
    sessions = [parent, done];
    const html = renderToStaticMarkup(<SessionFamily session={parent} />);
    expect(html).toContain('aria-label="Session actions for Review the parser"');
    expect(html).toContain("pointer-coarse:size-11");
    // Beside the link, never inside it, and the link leaves it room on touch.
    expect(html.match(/<a [^>]*>[\s\S]*?<\/a>/)?.[0]).not.toContain("<button");
    expect(html).toContain("pointer-coarse:pr-12");
  });

  it("stays a plain link when there is nothing to do with it", () => {
    sessions = [parent, { ...child, status: "archived" }];
    expect(renderToStaticMarkup(<SessionFamily session={parent} />)).not.toContain("<button");
  });

  it("says which are settled and lists them after the others; new work takes the word away", () => {
    sessions = [parent, { ...settled, id: "33333333-3333-4333-8333-333333333333" }, done];
    const html = renderToStaticMarkup(<SessionFamily session={parent} />);
    expect(html.indexOf("Review the parser")).toBeLessThan(html.indexOf("Old review"));
    expect(html.match(/>Settled</g)).toHaveLength(1);
    sessions = [parent, { ...settled, queuedCount: 1 }];
    expect(renderToStaticMarkup(<SessionFamily session={parent} />)).toContain("1 queued");
  });
});

describe("a prompt another session wrote", () => {
  it("names the session it came from, never a person", () => {
    expect(renderToStaticMarkup(<PromptSource id={child.id} />)).toContain("Review the parser");
    expect(renderToStaticMarkup(<PromptSource id="33333333-3333-4333-8333-333333333333" />)).toContain(
      "another session",
    );
  });

  it("folds a long report", () => {
    expect(renderToStaticMarkup(<SourcedBody text="Short." />)).not.toContain("Show all");
    expect(renderToStaticMarkup(<SourcedBody text={"long ".repeat(200)} />)).toContain("Show all");
  });
});
