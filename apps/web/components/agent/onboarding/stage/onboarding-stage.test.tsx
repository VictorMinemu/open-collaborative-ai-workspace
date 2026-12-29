import type { Message, PersonalAgent } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingStage, StageWaiting } from "./onboarding-stage";

/**
 * Phase 35-06 (D-01, D-02, D-05; UI-SPEC § 1.1, § 1.2, § 1.4, § 1.5, § 1.7): the onboarding stage, rendered to static
 * markup in node. The row, the two plan-02 hooks, the queue, the composer and the shared Markdown are stubs that record
 * what the stage gives them, so each case reads the markup a state produces and the wiring the chat shares.
 */

const ME = "00000000-0000-4000-8000-0000000000aa";
const BOT = "00000000-0000-4000-8000-0000000000b1";
const DM = "00000000-0000-4000-8000-0000000000c1";

type Row = {
  isPending: boolean;
  isError: boolean;
  data?: {
    status: "running" | "done" | "skipped" | null;
    conversationId: string | null;
    offered: boolean;
  } | null;
  refetch: () => void;
};

const h = vi.hoisted(() => ({
  row: undefined as unknown as Row,
  messages: { isPending: false, isError: false, data: { messages: [] as Message[], lastSeq: 0 } } as {
    isPending: boolean;
    isError: boolean;
    data?: { messages: Message[]; lastSeq: number };
    refetch?: () => void;
  },
  typers: [] as Array<{ kind: string; id: string }>,
  live: [] as unknown[],
  liveCalls: [] as Array<Record<string, unknown>>,
  sendCalls: [] as Array<Record<string, unknown>>,
  composer: [] as Array<Record<string, unknown>>,
  push: vi.fn(),
  replace: vi.fn(),
}));

vi.mock("@/lib/onboarding-queries", () => ({
  useOnboarding: () => h.row,
  useOnboardingPending: () => null,
}));
vi.mock("@/components/chat/use-direct-chat-live", () => ({
  useDirectChatLive: (opts: Record<string, unknown>) => {
    h.liveCalls.push(opts);
    return {
      messages: h.messages,
      lost: false,
      typers: h.typers,
      live: h.live,
      markReadNow: vi.fn(),
    };
  },
}));
vi.mock("@/components/chat/use-direct-chat-send", () => ({
  useDirectChatSend: (opts: Record<string, unknown>) => {
    h.sendCalls.push(opts);
    return { pending: [], send: vi.fn(), retry: vi.fn() };
  },
}));
vi.mock("@/lib/bot-queue-queries", () => ({
  useBotQueue: () => ({
    afterPost: vi.fn(),
    setFull: vi.fn(),
    mode: "send",
    shortcut: null,
    full: false,
    count: 0,
    confirm: null,
    setConfirm: vi.fn(),
    act: vi.fn(),
    view: null,
  }),
}));
vi.mock("@/components/chat/composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    h.composer.push(props);
    return createElement("div", {
      "data-testid": "composer-stub",
      "data-placeholder": props.placeholder,
      "data-disabled": String(props.disabled === true),
    });
  },
}));
vi.mock("@/components/markdown/markdown", () => ({
  Markdown: ({ text, className }: { text: string; className?: string }) =>
    createElement("div", { "data-markdown": "", className }, text),
}));
vi.mock("@/lib/queries", () => ({ useMe: () => ({ data: { user: { id: ME, name: "Sam" } } }) }));
vi.mock("@/lib/agent-queries", () => ({ markAgentChatRead: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: h.replace }),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const agent = (over: Partial<PersonalAgent> = {}): PersonalAgent => ({
  id: BOT,
  name: "Nova",
  avatarUrl: null,
  color: "violet",
  status: "ready",
  dmId: DM,
  unreadChats: 0,
  ...over,
});

let seq = 0;
function msg(over: Partial<Message>): Message {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    conversationId: DM,
    seq,
    authorKind: "agent",
    authorId: BOT,
    body: "",
    createdAt: new Date(2026, 11, 28, 10, seq).toISOString(),
    ...over,
  } as Message;
}

function running(): Row {
  return {
    isPending: false,
    isError: false,
    data: { status: "running", conversationId: DM, offered: false },
    refetch: vi.fn(),
  };
}

function render(a: PersonalAgent = agent(), isDesktop = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <OnboardingStage agent={a} isDesktop={isDesktop} />
    </QueryClientProvider>,
  );
}

/** The opening tag of the element with `testId`. */
const tagOf = (html: string, testId: string) => {
  const at = html.indexOf(`data-testid="${testId}"`);
  if (at < 0) return "";
  const start = html.lastIndexOf("<", at);
  return html.slice(start, html.indexOf(">", start) + 1);
};

beforeEach(() => {
  seq = 0;
  h.row = running();
  h.messages = { isPending: false, isError: false, data: { messages: [], lastSeq: 0 } };
  h.typers = [];
  h.liveCalls.length = 0;
  h.sendCalls.length = 0;
  h.composer.length = 0;
  h.push.mockReset();
  h.replace.mockReset();
  vi.stubGlobal("navigator", { language: "en-US", onLine: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OnboardingStage, the step (task 1)", () => {
  it("renders the fog stage root with its sr-only title, Exit and the stage placeholder", () => {
    h.messages.data = {
      messages: [
        msg({ body: "What does a normal working day look like for you?" }),
        msg({ authorKind: "user", authorId: ME, body: "Invoices in the morning." }),
        msg({ body: "Thanks. Which three things take most of your time?" }),
      ],
      lastSeq: 3,
    };
    const html = render();
    const root = tagOf(html, "onboarding-stage");
    expect(root).toMatch(/^<section /);
    expect(root).toContain('aria-labelledby="stage-title"');
    expect(root).toContain("data-fog-stage");
    expect(root).toContain('data-state="step"');
    expect(root).toContain('data-phase="drift"');
    expect(root).toContain("ocw-stage");
    // The hero fog is the first child, then the glow layer, then the sr-only title.
    const inner = html.slice(html.indexOf(root) + root.length);
    expect(inner.indexOf('data-variant="hero"')).toBeLessThan(inner.indexOf("ocw-stage__glow"));
    expect(html).toMatch(/<h2[^>]*id="stage-title"[^>]*class="sr-only"[^>]*>Set up your Alter<\/h2>/);
    // The lead is the agent's latest message after the owner's, through the shared Markdown.
    expect(html).toContain("data-markdown");
    expect(html).toContain("Thanks. Which three things take most of your time?");
    expect(html).not.toContain("What does a normal working day look like for you?");
    expect(tagOf(html, "stage-lead")).toContain('data-size="display"');
    expect(tagOf(html, "stage-exit")).toContain('aria-label="Exit and continue later"');
    expect(html).toContain("Nova");
    expect(tagOf(html, "composer-stub")).toContain('data-placeholder="Type or dictate your answer"');
    expect(tagOf(html, "composer-stub")).toContain('data-disabled="false"');
  });

  it("wires the chat's own hooks into the interview's conversation, with no extras", () => {
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    render();
    const live = h.liveCalls.at(-1);
    expect(live?.conversationId).toBe(DM);
    expect(live?.agentId).toBe(BOT);
    expect(live?.meId).toBe(ME);
    expect(typeof live?.markRead).toBe("function");
    const send = h.sendCalls.at(-1);
    expect(send?.conversationId).toBe(DM);
    expect(send?.extras).toBeUndefined();
    expect(h.composer.at(-1)?.conversationId).toBe(DM);
    expect(h.composer.at(-1)?.privateAgent).toBe(true);
  });

  it("a long or structured lead uses the body size", () => {
    h.messages.data = { messages: [msg({ body: "Pick one:\n\n- Short\n- Detailed" })], lastSeq: 1 };
    expect(tagOf(render(), "stage-lead")).toContain('data-size="body"');
  });

  it("while the agent writes the state is typing and the lead stays, muted", () => {
    h.messages.data = { messages: [msg({ body: "Which tools do you use?" })], lastSeq: 1 };
    h.typers = [{ kind: "agent", id: BOT }];
    const html = render();
    expect(tagOf(html, "onboarding-stage")).toContain('data-state="typing"');
    expect(tagOf(html, "stage-lead")).toContain("text-muted-foreground");
  });

  it("a row that is not running renders the frame only (the guard replaces to the chat)", () => {
    h.row = { ...running(), data: { status: "done", conversationId: DM, offered: false } };
    const html = render();
    expect(tagOf(html, "onboarding-stage")).toContain('data-state="loading"');
    expect(h.liveCalls).toHaveLength(0);
  });
});

describe("OnboardingStage, the non-step states (task 2)", () => {
  it("loading: a busy panel with three skeleton bars, the sr-only sentence and a disabled composer", () => {
    h.row = { isPending: true, isError: false, refetch: vi.fn() };
    const html = render();
    expect(tagOf(html, "onboarding-stage")).toContain('data-state="loading"');
    expect(tagOf(html, "stage-panel")).toContain('aria-busy="true"');
    expect(html.match(/data-slot="skeleton"/g)).toHaveLength(3);
    expect(html).toMatch(/class="sr-only"[^>]*>Loading the interview…</);
    expect(tagOf(html, "composer-stub")).toContain('data-disabled="true"');
  });

  it("loading also while the conversation's messages load", () => {
    h.messages = { isPending: true, isError: false };
    const html = render();
    expect(tagOf(html, "onboarding-stage")).toContain('data-state="loading"');
    expect(tagOf(html, "stage-panel")).toContain('aria-busy="true"');
  });

  it("waiting: the orb, '{agent} is getting ready' and the normal body, composer enabled", () => {
    h.messages.data = { messages: [], lastSeq: 0 };
    const html = render();
    expect(tagOf(html, "onboarding-stage")).toContain('data-state="waiting"');
    expect(html).toContain("ocw-fog-orb");
    expect(html).toContain("Nova is getting ready");
    expect(html).toContain("This usually takes under a minute. Wait here, or exit and come back later.");
    expect(tagOf(html, "composer-stub")).toContain('data-disabled="false"');
  });

  it("waiting, after 60 s: the slow body", () => {
    const html = renderToStaticMarkup(<StageWaiting name="Nova" lang="en" slow />);
    expect(html).toContain("Nova is getting ready");
    expect(html).toContain(
      "This is taking longer than usual. You can exit; the interview will wait for you.",
    );
    expect(html).not.toContain("This usually takes under a minute.");
    const es = renderToStaticMarkup(<StageWaiting name="Nova" lang="es" slow={false} />);
    expect(es).toContain("Nova se está preparando");
  });

  it("a load error: an alert with Reload the interview and Open the chat", () => {
    h.row = { isPending: false, isError: true, refetch: vi.fn() };
    const html = render();
    expect(tagOf(html, "onboarding-stage")).toContain('data-state="error"');
    const alert = tagOf(html, "stage-load-error");
    expect(alert).toContain('role="alert"');
    expect(html).toContain("Couldn&#x27;t load the interview.");
    expect(html).toContain("Reload the interview");
    expect(html).toMatch(new RegExp(`href="/agent/${BOT}/c/${DM}"[^>]*>Open the chat<`));
  });

  it("a messages load error is the same alert", () => {
    h.messages = { isPending: false, isError: true, refetch: vi.fn() };
    const html = render();
    expect(tagOf(html, "stage-load-error")).toContain('role="alert"');
  });

  for (const status of ["error", "disabled"] as const) {
    it(`an agent in ${status}: the unavailable sentence and Open the chat`, () => {
      const html = render(agent({ status }));
      expect(tagOf(html, "onboarding-stage")).toContain('data-state="error"');
      expect(html).toContain("Nova can&#x27;t answer right now. The chat shows why.");
      expect(html).toMatch(new RegExp(`href="/agent/${BOT}/c/${DM}"[^>]*>Open the chat<`));
    });
  }

  it("offline: the WifiOff line as a status and a disabled send", () => {
    vi.stubGlobal("navigator", { language: "en-US", onLine: false });
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    const html = render();
    const line = tagOf(html, "stage-offline");
    expect(line).toContain('role="status"');
    expect(html).toContain("lucide-wifi-off");
    expect(html).toContain("You&#x27;re offline. Try again when you&#x27;re back online.");
    expect(tagOf(html, "composer-stub")).toContain('data-disabled="true"');
  });

  it("Spanish browser: the stage reads in Spanish", () => {
    vi.stubGlobal("navigator", { language: "es-ES", onLine: true });
    h.messages.data = { messages: [msg({ body: "Hola." })], lastSeq: 1 };
    const html = render();
    expect(html).toContain(">Preparar tu Alter</h2>");
    expect(tagOf(html, "stage-exit")).toContain('aria-label="Salir y seguir más tarde"');
    expect(tagOf(html, "composer-stub")).toContain('data-placeholder="Escribe o dicta tu respuesta"');
  });
});
