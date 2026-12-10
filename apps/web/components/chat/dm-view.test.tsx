import type { DmCounterpart, DmSummary } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/chat/dm/<id>` after the Agent section (07.23, D-01, UI-SPEC § 9.2): a personal agent's DM and an agent chat id
 * render the DM skeleton (the redirect target is `legacyDmRedirect`, run in an effect), never the DM conversation in
 * between; team bots, people and groups render the conversation as before; an id nobody answers for keeps today's
 * missing state. Static markup in node: effects do not run, so what renders is exactly the frame before the redirect.
 */

const state = vi.hoisted(() => ({
  dms: [] as unknown[],
  dmsSuccess: true,
  bots: "on" as "on" | "off" | "loading",
  agentChat: { status: "idle" } as
    | { status: "idle" }
    | { status: "pending" }
    | { status: "error" }
    | { status: "success"; data: { id: string; agentId: string } },
  agentChatArg: undefined as string | null | undefined,
  search: "",
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Record<string, unknown>) =>
    createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/chat/dm/x",
  useSearchParams: () => new URLSearchParams(state.search),
}));
vi.mock("@/lib/chat-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-queries")>()),
  useDms: () => ({
    isPending: !state.dmsSuccess,
    isSuccess: state.dmsSuccess,
    isError: false,
    data: state.dmsSuccess ? { dms: state.dms } : undefined,
  }),
}));
vi.mock("@/lib/agent-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-queries")>()),
  useAgentChat: (chatId: string | null) => {
    state.agentChatArg = chatId;
    const q = chatId ? state.agentChat : { status: "idle" as const };
    return {
      isPending: q.status === "pending" || q.status === "idle",
      isError: q.status === "error",
      isSuccess: q.status === "success",
      fetchStatus: q.status === "pending" ? "fetching" : "idle",
      data: q.status === "success" ? q.data : undefined,
    };
  },
}));
vi.mock("@/components/shell/module-gate", () => ({
  useModule: () => state.bots,
  ModuleOff: ({ module }: { module: string }) =>
    createElement("div", { "data-testid": "module-off" }, module),
}));
vi.mock("./private-bot-chat-view", () => ({
  PrivateBotChatView: () => createElement("div", { "data-testid": "conversation" }, "bot"),
  DirectChatBody: () => createElement("div", { "data-testid": "conversation" }, "direct"),
  InactiveLine: () => null,
}));

const { DmView } = await import("./dm-view");

let n = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
function dm(counterpart: DmCounterpart): DmSummary {
  return {
    id: nextId(),
    organizationId: "00000000-0000-4000-8000-ffffffffffff",
    kind: counterpart.kind === "group" ? "group" : "dm",
    name: null,
    slug: null,
    topic: null,
    visibility: "private",
    parentConversationId: null,
    rootMessageId: null,
    createdBy: null,
    archivedAt: null,
    createdAt: "2026-12-01T10:00:00.000Z",
    lastSeq: 0,
    counterpart,
    latestMessageSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
  };
}
const agent = (name: string, scope: "team" | "personal"): DmCounterpart => ({
  kind: "agent",
  id: nextId(),
  name,
  username: name.toLowerCase(),
  avatarUrl: null,
  status: "ready",
  scope,
});

const personal = dm(agent("Archie", "personal"));
const teamBot = dm(agent("Helpdesk", "team"));
const person = dm({
  kind: "user",
  id: nextId(),
  name: "Pat",
  handle: "pat",
  avatarUrl: null,
  deactivated: false,
});
const MSG = nextId();
const AGENT_CHAT = nextId();

function render(conversationId: string) {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(DmView, { conversationId })),
  );
}
const skeleton = (html: string) =>
  !html.includes('data-testid="conversation"') &&
  !html.includes('data-testid="dm-missing"') &&
  html.includes("animate-pulse");

beforeEach(() => {
  state.dms = [personal, teamBot, person];
  state.dmsSuccess = true;
  state.bots = "on";
  state.agentChat = { status: "idle" };
  state.agentChatArg = undefined;
  state.search = "";
});

describe("/chat/dm/<id> of a personal agent (07.23, D-01, UI-SPEC § 9.2)", () => {
  it("renders the DM skeleton, never the DM conversation, while it moves to the Agent section", () => {
    state.search = `m=${MSG}`;
    expect(skeleton(render(personal.id))).toBe(true);
  });

  it("keeps the Bots-off state (and its skeleton while that is decided) ahead of the move", () => {
    state.bots = "off";
    expect(render(personal.id)).toContain('data-testid="module-off"');
    state.bots = "loading";
    expect(skeleton(render(personal.id))).toBe(true);
  });

  it("does not ask the agent-chats API about an id the DM list already answered for", () => {
    render(personal.id);
    expect(state.agentChatArg).toBeNull();
    render(teamBot.id);
    expect(state.agentChatArg).toBeNull();
  });
});

describe("/chat/dm/<id> of team bots and people (unchanged)", () => {
  it("renders the conversation", () => {
    expect(render(teamBot.id)).toContain('data-testid="conversation"');
    expect(render(person.id)).toContain('data-testid="conversation"');
  });
});

describe("/chat/dm/<id> of an agent chat (an old permalink)", () => {
  it("asks the agent-chats API only once the DM list has loaded without it", () => {
    state.dmsSuccess = false;
    render(AGENT_CHAT);
    expect(state.agentChatArg).toBeNull();
    state.dmsSuccess = true;
    render(AGENT_CHAT);
    expect(state.agentChatArg).toBe(AGENT_CHAT);
  });

  it("renders the skeleton while the API answers and once it found the chat", () => {
    state.agentChat = { status: "pending" };
    expect(skeleton(render(AGENT_CHAT))).toBe(true);
    state.agentChat = { status: "success", data: { id: AGENT_CHAT, agentId: teamBot.id } };
    state.search = `m=${MSG}`;
    expect(skeleton(render(AGENT_CHAT))).toBe(true);
  });

  it("keeps today's missing state when the API does not know the id", () => {
    state.agentChat = { status: "error" };
    expect(render(AGENT_CHAT)).toContain('data-testid="dm-missing"');
  });

  it("never asks about an id that is not an id", () => {
    render("not-an-id");
    expect(state.agentChatArg).toBeNull();
  });
});
