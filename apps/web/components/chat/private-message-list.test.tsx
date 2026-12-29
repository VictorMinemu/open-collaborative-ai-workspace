import { BRIEF_REQUEST, type Message } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LiveActivityRow } from "@/components/browser/bot-activity";
import { chatNames } from "@/lib/appearance";
import { WidgetAnswer } from "../agent/widgets/answer";
import { WidgetInbox } from "../agent/widgets/inbox";
import { feedbackOptions } from "./message-actions";
import { MessageList, type PendingMessage } from "./message-list";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/agent",
  useSearchParams: () => new URLSearchParams(),
}));

const me = { id: "owner", name: "Sam Rivera" };
const createdAt = "2026-12-09T08:00:00.000Z";
function message(id: string, displayName: string, kind: "agent" | "user", body: string, seq: number) {
  return {
    id: String(seq),
    organizationId: "org",
    conversationId: "chat",
    seq,
    authorKind: kind,
    authorId: id,
    author: { kind, id, displayName, avatarUrl: null },
    body,
    mentions: [],
    status: "sent",
    threadId: null,
    replyCount: 0,
    lastReplyAt: null,
    clientKind: null,
    createdAt,
    editedAt: null,
  } satisfies Message;
}
const prompt = message(me.id, me.name, "user", "Which orders need a follow-up?", 1);
const answer = message("agent", "Nova", "agent", "Two orders are still waiting for delivery dates.", 2);
function render(
  messages: Message[],
  privateAgent: boolean,
  pending: PendingMessage[] = [],
  live: LiveActivityRow[] = [],
  privateBrief = false,
  widgetAgentId?: string,
) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MessageList
        privateAgent={privateAgent}
        widgetAgentId={widgetAgentId}
        privateBrief={privateBrief}
        messages={messages}
        pending={pending}
        live={live}
        showThreadSummary={!privateAgent}
        me={me}
        typers={[]}
        onRetry={() => {}}
      />
    </QueryClientProvider>,
  );
}

it("aligns only the viewer's prompts to the right and keeps private answers anonymous with accessible times", () => {
  const out = render([prompt, answer, message("other", "Jo", "user", "Thanks", 3)], true);
  expect(out.match(/data-outgoing="true"/g)).toHaveLength(1);
  expect(out).toContain("ml-auto");
  expect(out).not.toContain(me.name);
  expect(out).toContain("You");
  expect(out).toContain(createdAt);
  expect(out).not.toContain("Nova");
  expect(out).toContain("Assistant, ");
  expect(out).not.toContain("/thread:pl-10");
  expect(out).toContain("Jo");
  expect(out).toContain("message-more");
});

it("the one-column styles name who speaks, once per group; the others never do (ADR-0163)", () => {
  const named = (column: boolean) => {
    const use = vi.spyOn(chatNames, "use").mockReturnValue(column);
    const out = render([prompt, answer], true);
    use.mockRestore();
    return [...out.matchAll(/data-chat-name=""[^>]*>([^<]*)</g)].map((m) => m[1]);
  };
  expect(named(true)).toEqual(["You", "Nova"]);
  expect(named(false)).toEqual([]);
});

it("keeps the same side for a first send and an unsuccessful retry", () => {
  const pending = { clientMessageId: "draft", body: "Check again", threadRootId: null, createdAt };
  for (const failed of [false, true]) {
    const out = render([], true, [{ ...pending, failed }]);
    expect(out).toContain('data-outgoing="true"');
    expect(out).not.toContain(me.name);
    expect(out).toContain(failed ? "Retry" : "Sending");
    if (failed) expect(out).not.toContain("Sending");
  }
});

it("retains ordinary author headers outside private agent chats", () => {
  const out = render([prompt, answer], false);
  expect(out).not.toContain("data-outgoing");
  expect(out).toContain(me.name);
  expect(out).toContain("bot-badge");
  expect(out).toContain("Nova");
});

it("keeps one touch menu below a private reply without a custom avatar", () => {
  const out = render(
    [{ ...answer, author: { kind: "agent", id: "agent", displayName: "Nova", avatarUrl: "🦉" } }],
    true,
  );
  expect(out).not.toContain("🦉");
  expect(out.match(/data-testid="touch-message-actions"/g)).toHaveLength(1);
  expect(out.indexOf("touch-message-actions")).toBeGreaterThan(out.indexOf("Two orders"));
});

it("shows live activity without private bylines and keeps shared speakers explicit", () => {
  const row = {
    eventId: "event",
    conversationId: "chat",
    threadRootId: null,
    requesterUserId: me.id,
    agentId: "agent",
    name: "Nova",
    avatarUrl: null,
    phrase: "using the connector list",
    step: 1,
    startedAt: Date.parse(createdAt) + 1000,
  };
  const out = render([prompt, { ...answer, replyCount: 1 }], true, [], [row]);
  expect(out).not.toContain("message-author-live");
  expect(out).toContain("Using the connector list");
  expect(out).toContain("Nova is using the connector list");
  expect(render([prompt], true, [], [row])).not.toContain("message-author-live");
  expect(render([answer], false, [], [row])).toContain("message-author-live");
  expect(render([answer], true, [], [{ ...row, agentId: "another" }])).not.toContain("message-author-live");
});

it("reveals the actual private message time with compact actions and keeps the full date accessible", () => {
  const out = render([prompt, answer], true);
  expect(out.match(/data-testid="message-time"/g)).toHaveLength(2);
  expect(out).toContain("group-hover/message:opacity-100");
  expect(out).toContain("group-focus-within/message:opacity-100");
  expect(out).not.toMatch(/add-reaction|quick-reaction|data-emoji|sheet-reactions/);
  expect(out).not.toContain('data-testid="response-helpful"');
  expect(out).toContain('data-testid="edit-message"');
  expect(out.match(/data-testid="copy-text"/g)).toHaveLength(2);
  expect(out).toContain('data-testid="message-more"');
  const channel = render([prompt], false);
  expect(channel).not.toContain('data-testid="message-time"');
  expect(channel.match(/data-testid="quick-reaction"/g)).toHaveLength(3);
});

it("keeps acknowledgements and own feedback without an emoji bar on private messages", () => {
  const received = {
    ...prompt,
    reactions: [{ emoji: "👀", count: 1, mine: false, members: [{ kind: "agent" as const, id: "agent" }] }],
  };
  const rated = {
    ...answer,
    reactions: [{ emoji: "👍", count: 1, mine: true, members: [{ kind: "user" as const, id: me.id }] }],
  };
  const out = render([received, rated], true);
  expect(out).toContain('data-testid="agent-acknowledged"');
  const toggle = vi.fn();
  expect(feedbackOptions(answer, toggle).map((o) => o.label)).toEqual(["Helpful", "Not helpful"]);
  const feedback = feedbackOptions(rated, toggle);
  expect(feedback.map((o) => o.label)).toEqual(["Remove “Helpful” feedback"]);
  feedback[0]?.onClick();
  expect(toggle).toHaveBeenCalledWith("👍");
  expect(out).not.toMatch(/reaction-bar|reaction-chip|👀|👍/);
  expect(render([received, rated], false)).toContain('data-testid="reaction-bar"');
});
it("keeps text, cards and follow-up text in order without private bylines", () => {
  const card = {
    ...answer,
    id: "3",
    seq: 3,
    body: "Card summary",
    replyCount: 1,
    card: {
      kind: "deployment" as const,
      title: "Deployment details",
      fields: [],
      status: "running" as const,
      actions: [],
      version: 1,
      decision: null,
      updatedAt: createdAt,
      following: false,
      viewerCan: [],
    },
  };
  const followUp = message("agent", "Nova", "agent", "Next steps", 4);
  const out = render([prompt, answer, card, followUp], true);
  expect(out.indexOf("Two orders")).toBeLessThan(out.indexOf("Deployment details"));
  expect(out.indexOf("Deployment details")).toBeLessThan(out.indexOf("Next steps"));
  expect(out.match(/data-testid="message-time"/g)).toHaveLength(4);
  expect(out).not.toContain('data-testid="message-author"');
  expect(out).not.toContain("quick-reaction");
});

it("distinguishes a platform briefing from an identical sentence typed by the user", () => {
  const start = { ...prompt, body: BRIEF_REQUEST };
  expect(render([start, answer], true)).toContain('data-outgoing="true"');
  const shown = render([start, answer], true, [], [], true);
  expect(shown).not.toContain('data-outgoing="true"');
  expect(shown).toContain("data-private-brief");
  expect(shown).toContain(answer.body);
  expect(render([{ ...start, editedAt: createdAt }], true, [], [], true)).toContain('data-outgoing="true"');
});

it("renders literal figures only in a paired personal reply, never a write control", () => {
  const q = { ...prompt, body: "Hazme un gráfico de ventas. Marzo 40, Abril 60" };
  const a = {
    ...answer,
    body: '\x60\x60\x60ocw-widget\n{"source":"message","title":"Ventas","view":"bars","points":["Marzo 40","Abril 60"]}\n\x60\x60\x60',
  };
  const show = (messages: Message[]) => render(messages, true, [], [], false, "agent");
  const out = show([q, a]);
  expect(out).toContain('data-testid="chat-widget"');
  expect(out).toContain("Ventas");
  expect(out).not.toContain("ocw-widget");
  expect(out).not.toContain("Enviar");
  for (const messages of [
    [a],
    [q, { ...a, authorId: "different" }],
    [{ ...q, editedAt: createdAt }, a],
    [{ ...q, body: "Abril 60" }, a],
    [q, { ...a, body: a.body.replace("40", "48") }],
    [q, { ...a, body: a.body.replace("bars", "delete") }],
  ])
    expect(show(messages)).not.toContain('data-testid="chat-widget"');
  expect(render([q, a], false)).not.toContain('data-testid="chat-widget"');
  expect(render([q, a], true, [], [], true, "agent")).not.toContain('data-testid="chat-widget"');
});

it("requires this viewer's complete authorized inbox and suppresses cross-org and partial results", () => {
  const q = { ...prompt, body: "¿Cómo va Alex?" };
  const a = {
    ...answer,
    body: '\x60\x60\x60ocw-widget\n{"source":"requests","person":"Alex","views":["summary","status","trend"]}\n\x60\x60\x60',
  };
  const snapshot = {
    scope: "org/owner",
    people: [{ userId: "p", displayName: "Alex Kim" }],
    items: [
      {
        id: "r",
        senderId: "owner",
        recipientId: "p",
        subject: "private note",
        kind: "request" as const,
        state: "accepted" as const,
        version: 1,
        events: [],
        createdAt,
        updatedAt: createdAt,
        dueAt: null,
      },
    ],
    at: Date.parse(createdAt),
    loading: false,
    more: false,
    busy: false,
    load: () => {},
  };
  const show = (value: typeof snapshot | null) =>
    renderToStaticMarkup(
      <WidgetInbox.Provider value={value}>
        <WidgetAnswer question={q} answer={a} viewer="owner" />
      </WidgetInbox.Provider>,
    );
  expect(show(snapshot)).toContain("Tus encargos a Alex Kim");
  expect(show(snapshot)).not.toContain("private note");
  for (const value of [
    null,
    { ...snapshot, scope: "elsewhere/owner" },
    { ...snapshot, scope: "org/other" },
    { ...snapshot, more: true },
    { ...snapshot, loading: true },
  ]) {
    expect(show(value)).not.toContain("Alex Kim");
    expect(show(value)).not.toContain('data-testid="chat-widget"');
  }
});

const recipe = (obj: unknown) => `\x60\x60\x60ocw-widget\n${JSON.stringify(obj)}\n\x60\x60\x60`;
const showPrivate = (...ms: Message[]) => render(ms, true, [], [], false, "agent");
it("keeps literal data tied to its original owner across adjacent panel revisions", () => {
  const q = { ...prompt, body: "Compara Jan 14, Feb 22" };
  const a = {
    ...answer,
    body: recipe({
      source: "panel",
      title: "Results",
      series: [{ id: "x", points: ["Jan 14", "Feb 22"] }],
      blocks: [{ type: "stats", id: "s", series: "x", metrics: ["sum"] }],
    }),
  };
  const edit = message(me.id, me.name, "user", "Add a simulation", 3);
  const reply = message(
    "agent",
    "Nova",
    "agent",
    recipe({
      source: "update",
      title: "Projection",
      replace: [{ type: "scenario", id: "sim", series: "x" }],
    }),
    4,
  );
  const html = showPrivate(q, a, edit, reply);
  expect(html).toContain("Projection");
  expect(html).toContain('type="range"');
  expect(html).toContain(">36<");
  for (const bad of [
    { ...a, editedAt: createdAt },
    { ...a, authorId: "other" },
    { ...a, conversationId: "other" },
    { ...a, organizationId: "other" },
    { ...a, body: "OK" },
  ])
    expect(showPrivate(q, bad, edit, reply)).not.toContain('type="range"');
  expect(showPrivate({ ...q, body: "wrong" }, a, edit, reply)).not.toContain('type="range"');
});
it("shows editable mail with no automatic delivery or unrequested address", () => {
  const a = {
    ...answer,
    body: recipe({
      source: "mail",
      drafts: [{ to: "a@example.org", subject: "Catch up", body: "Hello & goodbye" }],
    }),
  };
  const html = showPrivate({ ...prompt, body: "Draft mail to a@example.org." }, a);
  expect(html).toContain('type="email"');
  expect(html).toContain("Hello &amp; goodbye");
  expect(html).toContain('value="a@example.org"');
  expect(html).not.toContain(">Send<");
  expect(showPrivate({ ...prompt, body: "for aa@example.org" }, a)).not.toContain('value="a@example.org"');
});

it("reuses figures in a follow-up to a simple chart and drops the binding across unrelated turns", () => {
  const q = { ...prompt, body: "Sales Mar 60, Apr 90" };
  const a = {
    ...answer,
    body: recipe({ source: "message", title: "Sales", view: "bars", points: ["Mar 60", "Apr 90"] }),
  };
  const edit = message(me.id, me.name, "user", "Include a summary", 3);
  const reply = message(
    "agent",
    "Nova",
    "agent",
    recipe({ source: "update", replace: [{ type: "stats", id: "total", series: "data", metrics: ["sum"] }] }),
    4,
  );
  expect(showPrivate(q, a, edit, reply)).toContain(">150<");
  expect(showPrivate(q, a, { ...edit, authorId: "other" }, reply)).not.toContain(">150<");
  expect(showPrivate(q, a, { ...edit, threadId: "thread" }, reply)).not.toContain(">150<");
});
it("displays an inline plan as a local proposal, without creating assignments", () => {
  const a = {
    ...answer,
    body: recipe({
      source: "panel",
      title: "Launch",
      blocks: [
        {
          id: "plan",
          type: "steps",
          style: "checklist",
          items: [{ label: "Verify schedule", detail: "Ask the team" }],
        },
      ],
    }),
  };
  const out = showPrivate(prompt, a);
  expect(out).toContain("Verify schedule");
  expect(out).toContain("Local checklist");
  expect(out).toContain('type="checkbox"');
  expect(out).not.toContain("agent-delivery");
});

it("binds a grouped request view to the same complete, scoped inbox and omits duplicate tab headings", () => {
  const q = { ...prompt, body: "Mis encargos a Alex" };
  const a = {
    ...answer,
    body: recipe({
      source: "panel",
      title: "Alex · 30 días",
      person: "Alex",
      days: 30,
      blocks: [
        {
          id: "tabs",
          type: "tabs",
          items: [
            { type: "work", id: "schedule", title: "Plazos", view: "gantt" },
            { type: "work", id: "status", view: "status" },
          ],
        },
      ],
    }),
  };
  const renderWork = (scope: string, more = false) =>
    renderToStaticMarkup(
      <WidgetInbox.Provider
        value={{
          scope,
          people: [{ userId: "p", displayName: "Alex Kim" }],
          at: Date.parse(createdAt),
          loading: false,
          more,
          busy: false,
          load: () => {},
          items: [
            {
              id: "r",
              senderId: "owner",
              recipientId: "p",
              subject: "Review plan",
              kind: "request",
              state: "accepted",
              version: 1,
              events: [],
              createdAt,
              updatedAt: createdAt,
              dueAt: null,
            },
          ],
        }}
      >
        <WidgetAnswer question={q} answer={a} viewer="owner" />
      </WidgetInbox.Provider>,
    );
  const html = renderWork("org/owner");
  expect(html).toContain("Review plan");
  expect(html.match(/>Plazos</g)).toHaveLength(1);
  expect(html).toContain("Sin plazo");
  expect(html).not.toContain("Alex · 30 días");
  for (const out of [renderWork("wrong/owner"), renderWork("org/owner", true), renderWork("org/stranger")])
    expect(out).not.toContain("Review plan");
});
