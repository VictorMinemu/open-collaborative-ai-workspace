import { randomUUID } from "node:crypto";
import { WorkspaceRequest, workspaceOperation } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { parsePermalink, permalinkPath } from "@/lib/permalink";
import { ConversationContent } from "./conversations";
import { DesktopNavigation, useSearchParams } from "./navigation";
import { historyRoute, localRoute, rememberRoute } from "./router";

const gate = vi.hoisted(() => ({ allowed: true }));
vi.mock("@/components/shell/module-gate", () => ({
  ModuleGate: ({ module, children }: { module: string; children: ReactNode }) =>
    gate.allowed && module === "ai_chats" ? children : <div>Denied</div>,
}));
vi.mock("@/components/chat/chat-sidebar", () => ({ ChatSidebar: () => <nav>Channels</nav> }));
vi.mock("@/components/chat/channel-view", () => ({
  ChannelView: ({ channelId }: { channelId: string }) => (
    <main>
      {channelId} {useSearchParams().get("thread")}
    </main>
  ),
}));
vi.mock("@/components/chat/dm-view", () => ({
  DmView: ({ conversationId }: { conversationId: string }) => <p>{conversationId}</p>,
}));
vi.mock("@/components/ai-chat/ai-chat-view", () => ({
  AiChatView: ({ chatId }: { chatId: string }) => <p>{chatId}</p>,
}));
vi.mock("@/components/agent/agent-section", () => ({
  AgentSection: ({ slug }: { slug: string[] }) => <p>{slug.join("/")}</p>,
}));
vi.mock("@/components/approvals/approvals-inbox", () => ({ ApprovalsShell: () => <p>Approvals</p> }));
vi.mock("@/components/chat/chat-home", () => ({ ChatHome: () => <p>Chat</p> }));
vi.mock("@/components/chat/views/threads-view", () => ({ ThreadsView: () => <p>Threads</p> }));
vi.mock("@/components/chat/views/all-view", () => ({ AllView: () => <p>All</p> }));
vi.mock("@/components/chat/views/ai-chats-view", () => ({ AiChatsView: () => <p>AI</p> }));
vi.mock("@/components/chat/inbox", () => ({ Inbox: () => <p>Inbox</p> }));
vi.mock("@/components/chat/saved-view", () => ({ SavedView: () => <p>Saved</p> }));

function view(path: string) {
  const route = localRoute(path)!;
  return renderToStaticMarkup(
    <DesktopNavigation route={route} router={{ replace: vi.fn() }}>
      <ConversationContent route={route} />
    </DesktopNavigation>,
  );
}

describe("installed conversations", () => {
  it("routes shared chat, thread, DM, agent, approvals and notice views without sharing owner history", () => {
    const channel = randomUUID(),
      message = randomUUID(),
      agent = randomUUID(),
      chat = randomUUID();
    const href = `/chat/${channel}?thread=${message}`;
    expect(view(href)).toContain(`<nav>Channels</nav><main>${channel} ${message}</main>`);
    expect(view(`/chat/dm/${chat}`)).toContain(chat);
    expect(view("/chat/threads")).toContain("Threads");
    expect(view("/chat/mentions")).toContain("Inbox");
    expect(view(`/agent/${agent}/c/${chat}`)).toBe(`<p>${agent}/c/${chat}</p>`);
    expect(view("/agent/notices")).toBe("<p>notices</p>");
    expect(view("/agent/approvals")).toBe("<p>approvals</p>");
    expect(view(`/approvals/${chat}?box=pending`)).toContain("Approvals");
    const first = randomUUID(),
      state = rememberRoute(localRoute(href)!, first);
    expect(historyRoute(state, first)?.href).toBe(href);
    expect(historyRoute(state, randomUUID())).toBeNull();
  });
  it("retains actual message, thread and approval links through login, back and reload", () => {
    const id = randomUUID(),
      message = randomUUID(),
      root = randomUUID(),
      owner = randomUUID();
    const paths = (["channel", "dm", "group", "agent_chat"] as const).map((kind) =>
      permalinkPath({ kind, id }, message),
    );
    const thread = permalinkPath({ id, kind: "channel" }, message, root);
    paths.push(thread, `/agent/${id}/c/${randomUUID()}?m=${message}`);
    for (const path of paths) {
      const route = localRoute(path)!;
      expect(route?.href).toBe(path);
      expect(parsePermalink(route.search)).toEqual({
        messageId: message,
        threadRootId: path === thread ? root : null,
      });
      expect(localRoute(`/login?next=${encodeURIComponent(path)}`)?.search.get("next")).toBe(path);
      const entry = rememberRoute(route, owner);
      expect(historyRoute(entry, owner)?.href).toBe(path);
      expect(historyRoute(entry, randomUUID())).toBeNull();
    }
    expect(localRoute(`/agent/approvals?review=${id}`)?.search.get("review")).toBe(id);
    for (const path of [
      "/chat?m=bad",
      `/chat?m=${id}`,
      `/agent?m=${id}`,
      `/work-zone?m=${id}`,
      `/chat/${id}?m=${id}&m=${message}`,
      "/agent/approvals?review=bad",
      `/chat?review=${id}`,
    ])
      expect(localRoute(path)).toBeNull();
  });
  it("keeps the shared AI gate on direct chat links", () => {
    const id = randomUUID();
    expect(view(`/chat/ai/${id}`)).toContain(id);
    gate.allowed = false;
    try {
      for (const href of ["/chat/ai", "/chat/ai/new", `/chat/ai/${id}`])
        expect(view(href)).toContain("Denied");
    } finally {
      gate.allowed = true;
    }
  });
  it("keeps only safe signed-in return destinations, never invitation or reset data in history", () => {
    const id = randomUUID(),
      destination = `/chat/${id}?thread=${randomUUID()}`;
    expect(localRoute(`/login?next=${encodeURIComponent(destination)}`)?.search.get("next")).toBe(
      destination,
    );
    expect(localRoute("/setup")?.kind).toBe("setup");
    for (const href of [`/invite/${id}`, `/reset-password?token=${id}`]) {
      const route = localRoute(href)!;
      expect(route).not.toBeNull();
      expect(rememberRoute(route, "").href).toBe("/login");
    }
    for (const href of [
      "/login?next=/login",
      "/login?next=/setup",
      `/login?next=/invite/${id}`,
      "/chat?next=/agent",
      "/chat?token=other",
      "/agent/quick",
      "/agent/no",
      "/chat/dm/no",
      "/chat/ai/no",
      "/chat?thread=invalid",
      `/chat/${id}/extra`,
    ])
      expect(localRoute(href)).toBeNull();
  });
  it("rejects cross-purpose and unreviewed requests even for well-formed ids", () => {
    const id = randomUUID(),
      viewer = { sessionId: randomUUID(), userId: randomUUID(), organizationId: randomUUID() };
    const path = `/api/v1/conversations/${id}/messages?limit=50`;
    expect(WorkspaceRequest.safeParse({ method: "GET", path, viewer }).success).toBe(true);
    expect(WorkspaceRequest.safeParse({ method: "GET", path }).success).toBe(false);
    for (const bad of [
      `${path}&limit=1`,
      `${path}&viewer=${id}`,
      `${path}&before=no`,
      path.replace(id, "%2e%2e"),
    ])
      expect(workspaceOperation("GET", bad)).toBeNull();
    // ADR-0116: another member shape is at most the generic member request, never the typed message read.
    expect(workspaceOperation("GET", path.replace(id, "me"))).toMatchObject({ generic: true });
    expect(workspaceOperation("GET", path.replace(id, "me"))?.query).toBeUndefined();
    const invitation = `/api/v1/invitations/${id}`;
    expect(WorkspaceRequest.safeParse({ method: "GET", path: invitation }).success).toBe(true);
    expect(WorkspaceRequest.safeParse({ method: "GET", path: invitation, viewer }).success).toBe(false);
    expect(
      WorkspaceRequest.safeParse({
        method: "POST",
        path: path.split("?")[0],
        body: { content: "hello", token: id },
        contentType: "application/json",
        viewer,
      }).success,
    ).toBe(false);
  });
});
