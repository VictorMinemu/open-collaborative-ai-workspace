import type { MeResponse } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import AppLayout from "@/app/(app)/layout";

/**
 * 07.23-30 Task 3 (D-06, Pitfall 7, T-07.23-30-02; UI-SPEC § 7.7): `/agent/c/<id>?window=1` renders the bare window, not
 * the app shell, so the second window has no rail, top bar, OsNotifier (OS notifications, the title count, the desktop
 * badge), WorkProjectNotices, PoolAlertBanner, dock or ⌘K hotkey. Every other page keeps the shell.
 */

const nav = vi.hoisted(() => ({ path: "/chat", search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => nav.path,
  useSearchParams: () => new URLSearchParams(nav.search),
}));
const ME = { user: { id: "01a11635-d6e7-7c87-9f17-0000000000a1" } } as unknown as MeResponse;
vi.mock("@/lib/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queries")>()),
  useMe: () => ({ data: ME, error: null, isError: false, isFetching: false }),
  useSetupStatus: () => ({ data: undefined, isError: false, isFetching: false }),
  signedInMe: () => ME,
}));
vi.mock("@/components/shell/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div data-testid="app-shell">{children}</div>,
}));
vi.mock("@/components/agent/agent-window", () => ({
  AgentWindow: ({ conversationId }: { conversationId: string }) => (
    <div data-testid="agent-window" data-chat-id={conversationId} />
  ),
}));

const CHAT = "01a11635-d6e7-7c87-9f17-0000000000c1";

function render(path: string, search = "") {
  nav.path = path;
  nav.search = search;
  return renderToStaticMarkup(
    <AppLayout>
      <div data-testid="page" />
    </AppLayout>,
  );
}

describe("the window layout", () => {
  it("?window=1 on an agent chat renders only the window, never the shell", () => {
    const html = render(`/agent/c/${CHAT}`, "window=1");
    expect(html).toBe(`<div data-testid="agent-window" data-chat-id="${CHAT}"></div>`);
    expect(html).not.toContain("app-shell");
  });

  it("the same chat without ?window=1 is the shell with the page", () => {
    const html = render(`/agent/c/${CHAT}`);
    expect(html).toContain('data-testid="app-shell"');
    expect(html).toContain('data-testid="page"');
    expect(html).not.toContain("agent-window");
  });

  it("?window=1 anywhere else changes nothing", () => {
    expect(render("/chat", "window=1")).toContain('data-testid="app-shell"');
    expect(render("/agent/c/not-an-id", "window=1")).toContain('data-testid="app-shell"');
  });
});
