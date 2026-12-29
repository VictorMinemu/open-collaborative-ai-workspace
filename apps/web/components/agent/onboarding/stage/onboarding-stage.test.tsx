import { type Message, ONBOARDING_ANCHOR_TEXT, type PersonalAgent } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeTourHandover, useTourHandover } from "@/lib/tour-handover";
import type { Dictation } from "@/lib/use-dictation";
import {
  completionFor,
  OnboardingStage,
  StageFrame,
  StageLive,
  StageWaiting,
  startCompletion,
} from "./onboarding-stage";
import { STAGE_COPY } from "./stage-copy";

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
  pending: [] as Array<Record<string, unknown>>,
  cards: [] as Array<Record<string, unknown>>,
  routines: [] as Array<Record<string, unknown>>,
  lists: [] as Array<Record<string, unknown>>,
  pendingAction: null as string | null,
  act: vi.fn(),
  topBars: [] as Array<Record<string, unknown>>,
  me: { data: { user: { id: "", name: "Sam" } } } as {
    data: { user: { id: string; name: string }; tour?: unknown };
  },
  /** What the composer's `useDictation` reports in this case (35-25); off unless a case turns it on. */
  dictation: null as unknown as Dictation,
  toggle: vi.fn(),
}));

vi.mock("@/lib/onboarding-queries", () => ({
  useOnboarding: () => h.row,
  useOnboardingPending: () => h.pendingAction,
  useOnboardingAction: () => ({ mutateAsync: h.act, mutate: h.act, isPending: false }),
}));
// The real top bar, recording the props each render gives it (Exit's handler, the drawer button, the progress).
vi.mock("./stage-top-bar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./stage-top-bar")>();
  return {
    StageTopBar: (props: Parameters<typeof actual.StageTopBar>[0]) => {
      h.topBars.push(props as unknown as Record<string, unknown>);
      return actual.StageTopBar(props);
    },
  };
});
vi.mock("@/components/chat/agent-card", () => ({
  AgentCardView: (props: Record<string, unknown>) => {
    h.cards.push(props);
    return createElement("div", { "data-testid": "card-stub", "data-card-id": props.messageId });
  },
}));
vi.mock("@/components/agent/background/routines", () => ({
  Routines: (props: Record<string, unknown>) => {
    h.routines.push(props);
    return createElement("div", { "data-testid": "routines-stub" });
  },
}));
vi.mock("@/components/chat/message-list", () => ({
  MessageList: (props: Record<string, unknown>) => {
    h.lists.push(props);
    return createElement("div", { "data-testid": "message-list-stub" });
  },
}));
// The drawer's Sheet renders inline when open (Base UI portals render nothing in static markup).
vi.mock("@/components/ui/sheet", () => {
  const pass =
    (tag: string, extra: Record<string, unknown> = {}) =>
    ({
      children,
      className,
      ...rest
    }: { children?: unknown; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          className,
          ...extra,
          ...Object.fromEntries(
            Object.entries(rest).filter(([k]) => k.startsWith("data-") || k.startsWith("aria-")),
          ),
        },
        children as never,
      );
  return {
    Sheet: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement("div", { "data-sheet-open": "" }, children as never) : null,
    SheetContent: ({
      side,
      children,
      className,
      ...rest
    }: { side?: string; children?: unknown; className?: string } & Record<string, unknown>) =>
      createElement(
        "div",
        {
          "data-side": side,
          className,
          ...Object.fromEntries(Object.entries(rest).filter(([k]) => k.startsWith("data-"))),
        },
        children as never,
      ),
    SheetTitle: pass("h2"),
    SheetDescription: pass("p"),
    SheetCloseButton: pass("button", { "data-close": "" }),
  };
});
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
    return { pending: h.pending, send: vi.fn(), retry: vi.fn() };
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
// The composer is a stub, but its voice lead follows the real composer's one rule (`voiceLeadShown`, 35-25) over the
// dictation the case sets: the lead's content renders in its place, else the stub stands for the field.
vi.mock("@/components/chat/composer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/chat/composer")>();
  return {
    voiceLeadShown: actual.voiceLeadShown,
    Composer: (props: Record<string, unknown>) => {
      h.composer.push(props);
      const lead = props.voiceLead as
        | { active: boolean; placeholder: string; render: (d: Dictation) => ReactNode }
        | undefined;
      const on = h.dictation.available && !h.dictation.disabled;
      const shown =
        lead !== undefined &&
        actual.voiceLeadShown({
          active: lead.active,
          dictation: h.dictation,
          draft: "",
          files: 0,
          editing: false,
        });
      return createElement(
        "div",
        {
          "data-testid": "composer-stub",
          "data-placeholder": lead && on ? lead.placeholder : props.placeholder,
          "data-disabled": String(props.disabled === true),
          "data-field": shown ? "hidden" : "shown",
        },
        shown && lead ? lead.render(h.dictation) : null,
        h.dictation.available ? createElement("span", { "data-testid": "dictation-button" }) : null,
      );
    },
  };
});
vi.mock("@/components/markdown/markdown", () => ({
  Markdown: ({ text, className }: { text: string; className?: string }) =>
    createElement("div", { "data-markdown": "", className }, text),
}));
vi.mock("@/lib/queries", () => ({ useMe: () => h.me }));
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

function dictationOf(d: Partial<Dictation> = {}): Dictation {
  return {
    available: true,
    disabled: false,
    blockedReason: null,
    phase: "idle",
    elapsedMs: 0,
    limitMs: 300_000,
    levels: [0, 0, 0, 0, 0],
    announcement: "",
    toggle: h.toggle,
    done: vi.fn(),
    cancel: vi.fn(),
    ...d,
  };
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
  h.pending = [];
  h.cards.length = 0;
  h.routines.length = 0;
  h.lists.length = 0;
  h.pendingAction = null;
  h.act.mockReset();
  h.topBars.length = 0;
  h.live = [];
  h.me = { data: { user: { id: ME, name: "Sam" } } };
  useTourHandover.setState({ pending: null });
  h.toggle.mockReset();
  h.dictation = dictationOf({ available: false });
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
    // The root's state is the live part's report (set before paint); the panel carries it synchronously.
    expect(tagOf(html, "stage-panel")).toContain('data-state="step"');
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
    // No dictation in this case: the no-dictation placeholder (35-25, D-19).
    expect(tagOf(html, "composer-stub")).toContain('data-placeholder="Type your answer"');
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
    expect(tagOf(html, "stage-panel")).toContain('data-state="typing"');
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
    expect(tagOf(html, "stage-panel")).toContain('data-state="waiting"');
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
    expect(tagOf(html, "composer-stub")).toContain('data-placeholder="Escribe tu respuesta"');
  });
});

// ------------------------------------------------------------------------------------------------ 35-07

/** The platform's anchor card that opens the interview (07.26 D-43): never on the stage, only in the drawer. */
const anchorMsg = () =>
  msg({
    authorKind: "agent",
    body: `${ONBOARDING_ANCHOR_TEXT} Nova`,
    card: {
      kind: "generic",
      platformOwned: true,
      title: ONBOARDING_ANCHOR_TEXT,
      actions: [],
    } as unknown as Message["card"],
  });
const cardMsg = (kind: string, body: string) =>
  msg({
    body,
    author: { kind: "agent", id: BOT, displayName: "Nova", avatarUrl: null },
    card: { kind, title: body, actions: [] } as unknown as Message["card"],
  });

/** The removed skip row's test id (D-16), written so no live reference to it is left in the stage's files. */
const SKIP_ROW = /data-testid="stage-ski[p]"/;

/** The text inside the element whose opening tag is `tag`, tags stripped. */
const textAfter = (html: string, tag: string) => {
  const at = html.indexOf(tag);
  const name = /^<([a-z0-9]+)/.exec(tag)?.[1] ?? "div";
  const end = html.indexOf(`</${name}>`, at);
  return html.slice(at + tag.length, end).replace(/<[^>]+>/g, "");
};

describe("OnboardingStage, the full step (35-07 task 1)", () => {
  it("renders earlier lines, the lead and every card in order, cards through AgentCardView, no anchor", () => {
    const anchor = anchorMsg();
    const answer = msg({ authorKind: "user", authorId: ME, body: "Invoices." });
    const e1 = msg({ body: "Got it, invoices first." });
    const e2 = msg({ body: "Most of that lives in one tool." });
    const lead = msg({ body: "Which tool do you use for them?" });
    const question = cardMsg("question", "Pick your tool");
    const connect = cardMsg("connect", "Connect Holded");
    h.messages.data = { messages: [anchor, answer, e1, e2, lead, question, connect], lastSeq: 7 };
    const html = render();
    const order = [
      "Got it, invoices first.",
      "Most of that lives in one tool.",
      "Which tool do you use for them?",
      `data-card-id="${question.id}"`,
      `data-card-id="${connect.id}"`,
    ].map((needle) => html.indexOf(needle));
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain('data-testid="stage-step"');
    // The cards are the chat's own: AgentCardView called exactly as MessageList calls it.
    expect(h.cards.map((c) => c.messageId)).toEqual([question.id, connect.id]);
    const first = h.cards[0] ?? {};
    expect(first.card).toBe(question.card);
    expect(first.summary).toBe("Pick your tool");
    expect(first.workMessage).toBe(question);
    expect(first.authorName).toBe("Nova");
    expect(first.privateConversationId).toBe(DM);
    expect(first.author).toEqual({ id: BOT, name: "Nova", avatarUrl: null });
    // The anchor stays in the drawer.
    expect(h.cards.some((c) => c.messageId === anchor.id)).toBe(false);
    expect(html).not.toContain(`data-card-id="${anchor.id}"`);
    // Routines while running, after the cards.
    expect(h.routines.at(-1)).toMatchObject({ agentId: BOT, compact: true });
    expect(html.indexOf('data-testid="routines-stub"')).toBeGreaterThan(
      html.indexOf(`data-card-id="${connect.id}"`),
    );
  });

  it("five earlier lines show the last two and 'See 3 earlier messages'", () => {
    const lines = ["One.", "Two.", "Three.", "Four.", "Five."].map((body) => msg({ body }));
    h.messages.data = { messages: [...lines, msg({ body: "And the lead?" })], lastSeq: 6 };
    const html = render();
    expect(html).toContain("Four.");
    expect(html).toContain("Five.");
    for (const hidden of ["One.", "Two.", "Three."]) expect(html).not.toContain(hidden);
    expect(tagOf(html, "stage-earlier")).toMatch(/^<button /);
    expect(html).toMatch(/data-testid="stage-earlier"[^>]*>See 3 earlier messages</);
  });

  it("the progress line: an unlabelled progressbar on scaleX, with the structured value", () => {
    // The live part reports `stageView().progress` to the one top bar (35-18); the frame renders what it is given.
    // connect floor 0.25, one answer: 0.25 + 0.35 × 0.2 = 0.32 (stage-model.test.ts proves the number).
    const html = renderToStaticMarkup(
      <StageFrame
        state="step"
        agentName="Nova"
        copy={STAGE_COPY.en}
        onExit={vi.fn()}
        highest={{ current: 0 }}
        done={false}
        progress={0.32}
      />,
    );
    const bar = /<div[^>]*role="progressbar"[^>]*>/.exec(html)?.[0] ?? "";
    expect(bar).toContain('aria-label="Interview progress"');
    expect(bar).toContain('aria-valuetext="Interview in progress"');
    expect(bar).toContain('aria-valuenow="32"');
    expect(html).toMatch(/transform:scaleX\(0\.3[12]\d*\)/);
    // Nothing to read in it: only Base UI's visually hidden `role="presentation"` node (a screen-reader workaround).
    const inBar = html.slice(html.indexOf(bar), html.indexOf("</header>", html.indexOf(bar)));
    expect(inBar).toContain('role="presentation"');
    expect(
      inBar
        .replace(/<span role="presentation"[^>]*>x<\/span>/, "")
        .replace(/<[^>]+>/g, "")
        .trim(),
    ).toBe("");
    expect(tagOf(html, "stage-top-bar")).toBeTruthy();
    // The bar is the top bar's last child and nothing beside it carries text about steps.
    expect(html.replace(/<[^>]+>/g, " ")).not.toMatch(/Step \d|\d+ ?%/);
  });

  it("at done the progress reads 'Interview finished'", () => {
    h.row = { ...running(), data: { status: "done", conversationId: DM, offered: false } };
    const html = render();
    const bar = /<div[^>]*role="progressbar"[^>]*>/.exec(html)?.[0] ?? "";
    expect(bar).toContain('aria-valuetext="Interview finished"');
    expect(bar).toContain('aria-valuenow="100"');
  });

  it("a failed send: the echo, 'Not sent.' and 'Retry sending'", () => {
    h.messages.data = { messages: [msg({ body: "Which tools do you use?" })], lastSeq: 1 };
    h.pending = [
      {
        clientMessageId: "c1",
        body: "Holded and Sheets",
        threadRootId: null,
        failed: true,
        createdAt: new Date().toISOString(),
      },
    ];
    const html = render();
    expect(textAfter(html, tagOf(html, "stage-echo"))).toContain("You · Holded and Sheets");
    expect(html).toContain("Not sent.");
    expect(html).toMatch(/data-testid="stage-retry"[^>]*>Retry sending</);
    expect(tagOf(html, "stage-lead")).toContain("text-muted-foreground");
  });

  it("the agent typing: a status line '{agent} is writing…' and the lead muted", () => {
    h.messages.data = { messages: [msg({ body: "Which tools do you use?" })], lastSeq: 1 };
    h.typers = [{ kind: "agent", id: BOT }];
    h.live = [{ agentId: BOT, phrase: "Reading your connected sources", eventId: "e1" }];
    const html = render();
    expect(tagOf(html, "stage-typing")).toContain('role="status"');
    expect(html).toContain("Nova is writing…");
    expect(textAfter(html, tagOf(html, "stage-activity"))).toBe("Reading your connected sources");
    expect(tagOf(html, "stage-lead")).toContain("text-muted-foreground");
  });

  it("no skip on a running stage, in either language (D-16)", () => {
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    const en = render();
    expect(en).not.toMatch(SKIP_ROW);
    expect(en).not.toContain("Skip the interview");
    vi.stubGlobal("navigator", { language: "es-ES", onLine: true });
    const es = render();
    expect(es).not.toMatch(SKIP_ROW);
    expect(es).not.toContain("Saltar la entrevista");
  });

  it("Exit goes to Team chat with the interview still running: no onboarding action (D-17)", () => {
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    render();
    const onExit = h.topBars.at(-1)?.onExit as () => void;
    onExit();
    expect(h.push).toHaveBeenCalledWith("/chat");
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.replace).not.toHaveBeenCalled();
    expect(h.act).not.toHaveBeenCalled();
  });

  it("Exit goes to Team chat from the loading frame too", () => {
    h.row = { isPending: true, isError: false, refetch: vi.fn() };
    render();
    const onExit = h.topBars.at(-1)?.onExit as () => void;
    onExit();
    expect(h.push).toHaveBeenCalledWith("/chat");
  });

  it("the top bar: Exit, the name and View conversation as a dialog trigger", () => {
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    const html = render();
    const button = tagOf(html, "stage-conversation");
    expect(button).toContain('aria-haspopup="dialog"');
    expect(button).toContain('aria-expanded="false"');
    expect(button).toContain('aria-label="View conversation"');
    // Disabled while the completion plays: no opacity fade under reduced motion.
    expect(button).toContain("motion-reduce:transition-none");
  });

  it("a card-only first turn shows the card, not the waiting state", () => {
    const anchor = anchorMsg();
    const question = cardMsg("question", "Pick your tool");
    h.messages.data = { messages: [anchor, question], lastSeq: 2 };
    const html = render();
    expect(tagOf(html, "stage-panel")).toContain('data-state="step"');
    expect(html).toContain(`data-card-id="${question.id}"`);
  });
});

describe("OnboardingStage, the drawer and the announcement (35-07 task 2)", () => {
  it("the conversation sheet: title, description, close label, no footer, and MessageList over the same messages", async () => {
    const { StageConversationSheet } = await import("./stage-conversation-sheet");
    const messages = [msg({ body: "Hello." }), msg({ authorKind: "user", authorId: ME, body: "Hi." })];
    const html = renderToStaticMarkup(
      <StageConversationSheet
        open
        onOpenChange={() => {}}
        agentName="Nova"
        lang="en"
        wide
        messages={messages}
        pending={[]}
        me={{ id: ME, name: "Sam" }}
        typers={[]}
        live={[]}
        onRetry={() => {}}
      />,
    );
    expect(tagOf(html, "stage-conversation-sheet")).toContain('data-side="right"');
    expect(html).toMatch(/<h2[^>]*>Conversation with Nova<\/h2>/);
    expect(html).toContain("Only you can read it.");
    expect(html).toMatch(/<button[^>]*aria-label="Close conversation"/);
    // No footer (D-17): Exit is the only way out, and nothing here ends the interview (D-16).
    expect(html).not.toContain("stage-open-in-chat");
    expect(html).not.toContain("Open in the chat");
    expect(html).not.toMatch(SKIP_ROW);
    expect(html).not.toContain("Skip the interview");
    const list = h.lists.at(-1);
    expect(list?.messages).toBe(messages);
    expect(list?.privateAgent).toBe(true);
    expect(list?.me).toEqual({ id: ME, name: "Sam" });
    const narrow = renderToStaticMarkup(
      <StageConversationSheet
        open
        onOpenChange={() => {}}
        agentName="Nova"
        lang="es"
        wide={false}
        messages={messages}
        pending={[]}
        me={{ id: ME, name: "Sam" }}
        typers={[]}
        live={[]}
        onRetry={() => {}}
      />,
    );
    expect(tagOf(narrow, "stage-conversation-sheet")).toContain('data-side="bottom"');
    expect(narrow).toContain("Conversación con Nova");
    expect(narrow).not.toContain("Abrir en el chat");
  });

  it("View conversation is disabled until the live part reports a read conversation, then opens the drawer", () => {
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    // Before paint the live part has not reported yet: the button shows, disabled, so nothing moves when it arrives.
    expect(tagOf(render(), "stage-conversation")).toMatch(/\sdisabled=""/);
    const open = vi.fn();
    const html = renderToStaticMarkup(
      <StageFrame
        state="step"
        agentName="Nova"
        copy={STAGE_COPY.en}
        onExit={vi.fn()}
        highest={{ current: 0 }}
        done={false}
        onOpenConversation={open}
      />,
    );
    expect(tagOf(html, "stage-conversation")).not.toMatch(/\sdisabled=""/);
    expect(h.topBars.at(-1)?.onOpenConversation).toBe(open);
  });

  it("the live region holds '{agent}: {plain lead text}' for the current lead", () => {
    h.messages.data = {
      messages: [msg({ body: "**Thanks.** Which [tools](https://example.com) do you use?" })],
      lastSeq: 1,
    };
    const html = render();
    const region = tagOf(html, "stage-announce");
    expect(region).toContain('aria-live="polite"');
    expect(region).toContain('class="sr-only"');
    expect(textAfter(html, region)).toBe("Nova: Thanks. Which tools do you use?");
  });
});

// ------------------------------------------------------------------------------------------------ 35-10

/** A drawer the stage holds closed (35-18: the stage owns it, beside the top bar's button). */
const closedDrawer = () => ({ open: false, setOpen: vi.fn(), buttonRef: { current: null } });

/**
 * The stage's live part while the completion plays (§ 2.3): `StageLive` with the completion the stage observed, inside
 * the one `StageFrame` the stage renders around it (settle, done).
 */
function renderCompleting(
  tourNext: boolean,
  lang: "en" | "es" = "en",
  { leaving = false, focusHeading = false } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <StageFrame
        state="completing"
        phase="settle"
        leaving={leaving}
        agentName="Nova"
        copy={STAGE_COPY[lang]}
        onExit={vi.fn()}
        highest={{ current: 0.4 }}
        done
      >
        <StageLive
          agent={agent()}
          conversationId={DM}
          chatHref={`/agent/${BOT}/c/${DM}`}
          lang={lang}
          online
          isDesktop
          drawer={closedDrawer()}
          onChrome={vi.fn()}
          completion={{ tourNext, focusHeading, leaving }}
        />
      </StageFrame>
    </QueryClientProvider>,
  );
}

describe("OnboardingStage, the completion moment (35-10 task 1)", () => {
  it("settle: the step and the composer leave, the completion block shows with its heading, body and status", () => {
    h.messages.data = {
      messages: [msg({ body: "Here is your profile." }), cardMsg("profile", "Your profile")],
      lastSeq: 2,
    };
    const html = renderCompleting(true);
    const root = tagOf(html, "onboarding-stage");
    expect(root).toContain('data-phase="settle"');
    expect(root).toContain('data-state="completing"');
    expect(root).not.toContain("data-leaving");
    expect(html).not.toContain('data-testid="stage-step"');
    expect(html).not.toContain('data-testid="stage-lead"');
    expect(html).not.toContain('data-testid="stage-card"');
    expect(html).not.toContain('data-testid="composer-stub"');
    const block = tagOf(html, "stage-completion");
    expect(block).toContain("ocw-stage-in");
    expect(html.slice(html.indexOf(block))).toContain("ocw-fog-orb");
    expect(html).toMatch(/<h3[^>]*tabindex="-1"[^>]*>Nova knows you now<\/h3>/);
    expect(html).toContain("Taking you to the chat for a quick look around.");
    expect(html).toMatch(/role="status"[^>]*>Profile saved\. Opening the chat\.</);
    // Progress is full: the bar reads "Interview finished".
    expect(html).toContain('aria-valuetext="Interview finished"');
  });

  it("with a stored tour the body only says it opens the chat", () => {
    h.messages.data = { messages: [msg({ body: "Here is your profile." })], lastSeq: 1 };
    const html = renderCompleting(false);
    expect(html).toContain("Taking you to the chat.");
    expect(html).not.toContain("quick look around");
  });

  it("in Spanish", () => {
    vi.stubGlobal("navigator", { language: "es-ES", onLine: true });
    h.messages.data = { messages: [msg({ body: "Tu perfil." })], lastSeq: 1 };
    const html = renderCompleting(true, "es");
    expect(html).toContain("Nova ya te conoce");
    expect(html).toContain("Te llevo al chat y te enseño dónde está cada cosa.");
    expect(html).toContain("Perfil guardado. Abriendo el chat.");
  });

  it("a done row the stage did not see change is still the guard's (no completion on a first read)", () => {
    h.row = { ...running(), data: { status: "done", conversationId: DM, offered: false } };
    const html = render();
    expect(html).not.toContain('data-testid="stage-completion"');
    expect(tagOf(html, "onboarding-stage")).toContain('data-phase="drift"');
  });
});

describe("OnboardingStage, the completion's timeline and hand-over (35-10 task 2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const play = (offerTour: boolean, reduced = false) => {
    const onLeave = vi.fn();
    const onReplace = vi.fn();
    const cancel = startCompletion({
      viewer: ME,
      conversationId: DM,
      offerTour,
      reduced,
      onLeave,
      onReplace,
    });
    return { onLeave, onReplace, cancel };
  };

  it("running → done with no stored tour: the finish, one hand-over for (viewer, conversation), the replace at 900 ms", () => {
    const plan = completionFor({ before: "running", after: "done", tour: null });
    expect(plan).toEqual({ offerTour: true });
    const { onLeave, onReplace } = play(plan?.offerTour ?? false);
    vi.advanceTimersByTime(299);
    expect(onLeave).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onLeave).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(599);
    expect(onReplace).not.toHaveBeenCalled();
    expect(useTourHandover.getState().pending).toBeNull();
    vi.advanceTimersByTime(1);
    expect(onReplace).toHaveBeenCalledTimes(1);
    expect(useTourHandover.getState().pending).toEqual({ viewer: ME, conversationId: DM });
    expect(takeTourHandover({ viewer: ME, conversationId: DM })).toBe(true);
    expect(takeTourHandover({ viewer: ME, conversationId: DM })).toBe(false);
  });

  it("with a stored tour: the same finish, no hand-over", () => {
    const plan = completionFor({
      before: "running",
      after: "done",
      tour: { state: "done", at: "2026-12-01T10:00:00.000Z" },
    });
    expect(plan).toEqual({ offerTour: false });
    const { onReplace } = play(plan?.offerTour ?? true);
    vi.advanceTimersByTime(900);
    expect(onReplace).toHaveBeenCalledTimes(1);
    expect(useTourHandover.getState().pending).toBeNull();
  });

  it("an unknown tour state (an older server) offers no tour", () => {
    expect(completionFor({ before: "running", after: "done", tour: undefined })).toEqual({
      offerTour: false,
    });
  });

  it("running → skipped (a system end) plays no completion and leaves no hand-over", () => {
    expect(completionFor({ before: "running", after: "skipped", tour: null })).toBeNull();
    expect(completionFor({ before: undefined, after: "done", tour: null })).toBeNull();
    expect(completionFor({ before: "done", after: "done", tour: null })).toBeNull();
    expect(useTourHandover.getState().pending).toBeNull();
  });

  it("under reduced motion: no data-leaving, and the replace still at 900 ms", () => {
    const { onLeave, onReplace } = play(true, true);
    vi.advanceTimersByTime(900);
    expect(onLeave).not.toHaveBeenCalled();
    expect(onReplace).toHaveBeenCalledTimes(1);
  });

  it("an unmount cancels the timeline: no fade, no hand-over, no replace", () => {
    const { onLeave, onReplace, cancel } = play(true);
    vi.advanceTimersByTime(100);
    cancel();
    vi.advanceTimersByTime(2_000);
    expect(onLeave).not.toHaveBeenCalled();
    expect(onReplace).not.toHaveBeenCalled();
    expect(useTourHandover.getState().pending).toBeNull();
  });

  it("the leaving frame: data-leaving on the root", () => {
    vi.useRealTimers();
    h.messages.data = { messages: [msg({ body: "Here is your profile." })], lastSeq: 1 };
    const html = renderCompleting(false, "en", { leaving: true, focusHeading: true });
    expect(tagOf(html, "onboarding-stage")).toContain("data-leaving");
  });
});

// ------------------------------------------------------------------------------------------------ 35-18

describe("OnboardingStage, one top bar across loading, live and error (35-18 task 2)", () => {
  it("the live part renders inside the stage's one frame: alone it has no root and no top bar", () => {
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <StageLive
          agent={agent()}
          conversationId={DM}
          chatHref={`/agent/${BOT}/c/${DM}`}
          lang="en"
          online
          isDesktop
          drawer={closedDrawer()}
          onChrome={vi.fn()}
        />
      </QueryClientProvider>,
    );
    expect(html).not.toContain('data-testid="onboarding-stage"');
    expect(html).not.toContain('data-testid="stage-top-bar"');
    expect(h.topBars).toHaveLength(0);
    // Its own parts are all there: the panel, the step, the composer and the live region.
    expect(tagOf(html, "stage-panel")).toContain('data-state="step"');
    expect(html).toContain('data-testid="stage-step"');
    expect(html).toContain('data-testid="composer-stub"');
    expect(html).toContain('data-testid="stage-announce"');
  });

  const states = {
    loading: () => {
      h.row = { isPending: true, isError: false, refetch: vi.fn() };
    },
    live: () => {
      h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    },
    error: () => {
      h.row = { isPending: false, isError: true, refetch: vi.fn() };
    },
  } as const;
  for (const [name, arrange] of Object.entries(states)) {
    it(`${name}: one top bar, the root's first element after the title, with Exit to Team chat`, () => {
      arrange();
      const html = render();
      expect(h.topBars).toHaveLength(1);
      expect(html.match(/data-testid="stage-top-bar"/g)).toHaveLength(1);
      expect(html.match(/data-testid="stage-exit"/g)).toHaveLength(1);
      const afterTitle = html.slice(html.indexOf("</h2>") + "</h2>".length);
      expect(afterTitle.startsWith("<header")).toBe(true);
      expect(afterTitle).toMatch(/^<header[^>]*data-testid="stage-top-bar"/);
      const onExit = h.topBars[0]?.onExit as () => void;
      onExit();
      expect(h.push).toHaveBeenCalledWith("/chat");
    });
  }

  it("the composer takes no focus of its own at mount: the stage's rule decides (focus free only)", () => {
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
    render();
    for (const props of h.composer) expect(props.autoFocus).toBeFalsy();
  });
});

describe("OnboardingStage, a question that repeats the lead shows once (35-18 task 3)", () => {
  const questionCard = (question: string) =>
    msg({
      body: question,
      author: { kind: "agent", id: BOT, displayName: "Nova", avatarUrl: null },
      card: {
        kind: "question",
        title: "Question",
        platformOwned: true,
        actions: [],
        question: { questionId: "q1", question, options: [], askedUserId: ME, canAnswer: true },
      } as unknown as Message["card"],
    });
  // As the markup escapes it: `[&_[data-testid=agent-card-title]]:sr-only`.
  const HIDE = "[&amp;_[data-testid=agent-card-title]]:sr-only";

  it("the lead keeps the question; the card's title is visually hidden, still its name", () => {
    const lead = msg({ body: "**¿Qué herramientas usas cada día?**" });
    const card = questionCard("Qué herramientas usas cada día");
    h.messages.data = { messages: [lead, card], lastSeq: 2 };
    const html = render();
    expect(html).toContain("**¿Qué herramientas usas cada día?**");
    const wrapper = tagOf(html, "stage-card");
    expect(wrapper).toContain("data-repeats-lead");
    expect(wrapper).toContain(HIDE);
    // The card itself is the chat's own, unchanged (its title, and so its accessible name, stays in the DOM).
    expect(h.cards.at(-1)?.card).toBe(card.card);
  });

  it("a card whose title differs keeps it visible", () => {
    h.messages.data = {
      messages: [msg({ body: "¿Qué herramientas usas?" }), questionCard("¿Con quién trabajas?")],
      lastSeq: 2,
    };
    const wrapper = tagOf(render(), "stage-card");
    expect(wrapper).not.toContain("data-repeats-lead");
    expect(wrapper).not.toContain(HIDE);
  });

  it("a non-question card is compared by its title", () => {
    h.messages.data = {
      messages: [msg({ body: "Connect Holded." }), cardMsg("connect", "Connect Holded")],
      lastSeq: 2,
    };
    expect(tagOf(render(), "stage-card")).toContain("data-repeats-lead");
  });
});

describe("OnboardingStage, the owner's first message before any reply (35-18, the onboarding debugger)", () => {
  it("shows the echo of the stored, unanswered message, not 'is getting ready'", () => {
    h.messages.data = {
      messages: [
        anchorMsg(),
        msg({ authorKind: "user", authorId: ME, body: "Hi, I run the accounts team." }),
      ],
      lastSeq: 2,
    };
    const html = render();
    expect(tagOf(html, "stage-panel")).toContain('data-state="step"');
    expect(html).not.toContain('data-testid="stage-waiting"');
    expect(textAfter(html, tagOf(html, "stage-echo"))).toContain("You · Hi, I run the accounts team.");
  });
});

// ------------------------------------------------------------------------------------------------ 35-25

/** A sessionStorage stand-in; `failing` throws on every call, like a browser with storage blocked. */
function fakeStorage(failing = false) {
  const map = new Map<string, string>();
  const fail = () => {
    throw new Error("SecurityError");
  };
  return {
    map,
    getItem: vi.fn((k: string) => (failing ? fail() : (map.get(k) ?? null))),
    setItem: vi.fn((k: string, v: string) => (failing ? fail() : void map.set(k, v))),
    removeItem: vi.fn((k: string) => (failing ? fail() : void map.delete(k))),
  };
}

describe("OnboardingStage, voice first when dictation is available (35-25 task 1, D-19)", () => {
  beforeEach(() => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    h.messages.data = { messages: [msg({ body: "What does a normal working day look like?" })], lastSeq: 1 };
  });

  it("dictation available: the running stage leads with Answer by voice, the line and I'd rather type", () => {
    h.dictation = dictationOf();
    const html = render();
    const start = tagOf(html, "stage-voice-start");
    expect(start).toMatch(/^<button /);
    expect(textAfter(html, start)).toContain("Answer by voice");
    expect(html).toContain("lucide-mic");
    expect(html).toContain("Speaking gives far more context. Tell me like you&#x27;d tell a colleague.");
    expect(textAfter(html, tagOf(html, "stage-voice-type"))).toContain("I&#x27;d rather type");
    expect(tagOf(html, "composer-stub")).toContain('data-field="hidden"');
    // The lead gets the composer's own dictation object, the one its mic uses.
    const lead = h.composer.at(-1)?.voiceLead as { active: boolean } | undefined;
    expect(lead?.active).toBe(true);
  });

  it("the primary calls the composer's dictation toggle, nothing else", () => {
    h.dictation = dictationOf();
    render();
    const lead = h.composer.at(-1)?.voiceLead as {
      render: (d: Dictation) => { props: { dictation: Dictation } };
    };
    expect(lead.render(h.dictation).props.dictation).toBe(h.dictation);
  });

  it("dictation unavailable: no voice button, no line, no mic; the normal field", () => {
    const html = render();
    expect(html).not.toContain("stage-voice-start");
    expect(html).not.toContain("stage-voice-type");
    expect(html).not.toContain("Speaking gives far more context");
    expect(html).not.toContain('data-testid="dictation-button"');
    expect(tagOf(html, "composer-stub")).toContain('data-field="shown"');
  });

  it("dictation disabled (today's minutes used): no voice lead", () => {
    h.dictation = dictationOf({ disabled: true, blockedReason: "You've used today's dictation minutes." });
    expect(render()).not.toContain("stage-voice-start");
  });

  it("Spanish: Responder hablando, the line and Prefiero escribir", () => {
    vi.stubGlobal("navigator", { language: "es-ES", onLine: true });
    h.dictation = dictationOf();
    const html = render();
    expect(textAfter(html, tagOf(html, "stage-voice-start"))).toContain("Responder hablando");
    expect(html).toContain(
      "Hablando das mucho más contexto. Cuéntamelo como se lo contarías a un compañero.",
    );
    expect(textAfter(html, tagOf(html, "stage-voice-type"))).toContain("Prefiero escribir");
  });
});

const TYPING_KEY = `ocw.stage.typing/${BOT}/${DM}`;

/** The lead's `onType`, read from the element the stage's `voiceLead.render` returns. */
function leadOnType(): () => void {
  const lead = h.composer.at(-1)?.voiceLead as {
    render: (d: Dictation) => { props: { onType: () => void } };
  };
  return lead.render(h.dictation).props.onType;
}

describe("OnboardingStage, I'd rather type, remembered for the interview (35-25 task 2, D-19)", () => {
  beforeEach(() => {
    h.dictation = dictationOf();
    h.messages.data = { messages: [msg({ body: "What does a normal working day look like?" })], lastSeq: 1 };
  });

  it("pressing I'd rather type writes ocw.stage.typing/<agentId>/<conversationId> = 1", () => {
    const storage = fakeStorage();
    vi.stubGlobal("sessionStorage", storage);
    render();
    leadOnType()();
    expect(storage.setItem).toHaveBeenCalledWith(TYPING_KEY, "1");
  });

  it("a stage mounted with the choice stored shows the field and no lead, still with the dictation placeholder", () => {
    const storage = fakeStorage();
    storage.map.set(TYPING_KEY, "1");
    vi.stubGlobal("sessionStorage", storage);
    const html = render();
    expect(html).not.toContain("stage-voice-start");
    expect(tagOf(html, "composer-stub")).toContain('data-field="shown"');
    expect((h.composer.at(-1)?.voiceLead as { active: boolean } | undefined)?.active).toBe(false);
  });

  it("the choice belongs to one interview: another conversation still leads with voice", () => {
    const storage = fakeStorage();
    storage.map.set(`ocw.stage.typing/${BOT}/00000000-0000-4000-8000-0000000000c9`, "1");
    vi.stubGlobal("sessionStorage", storage);
    expect(render()).toContain('data-testid="stage-voice-start"');
  });

  it("blocked storage: the lead still shows and choosing to type does not throw (kept in memory)", () => {
    vi.stubGlobal("sessionStorage", fakeStorage(true));
    expect(render()).toContain('data-testid="stage-voice-start"');
    expect(() => leadOnType()()).not.toThrow();
  });
});

describe("OnboardingStage, the placeholders (35-25 task 3, D-19)", () => {
  beforeEach(() => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    h.messages.data = { messages: [msg({ body: "Hello." })], lastSeq: 1 };
  });

  it("the composer gets the no-dictation sentence as its own and the dictation one through voiceLead", () => {
    render();
    const props = h.composer.at(-1);
    expect(props?.placeholder).toBe("Type your answer");
    expect((props?.voiceLead as { placeholder: string } | undefined)?.placeholder).toBe(
      "Type or dictate your answer",
    );
  });

  it("the 'dicta' wording shows only with dictation, in Spanish too", () => {
    vi.stubGlobal("navigator", { language: "es-ES", onLine: true });
    expect(tagOf(render(), "composer-stub")).toContain('data-placeholder="Escribe tu respuesta"');
    h.dictation = dictationOf();
    expect(tagOf(render(), "composer-stub")).toContain('data-placeholder="Escribe o dicta tu respuesta"');
  });
});
