import type { Message, MessageConsult, MessageOrigin } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MessageList } from "@/components/chat/message-list";
import { agentKeys } from "@/lib/agent-queries";
import { chatKeys } from "@/lib/chat-queries";
import { queryKeys } from "@/lib/queries";
import { importPath, originChipModel } from "./model";
import { OriginChip } from "./origin-chip";

/**
 * 07.23-32 Task 3 (D-07, U-8; UI-SPEC § 5.6): a bot message nobody in the thread asked for says where it came from, in
 * the consult chip's place. The name shows only to readers of the source (REST, or the batched `GET /origins` for a
 * message that arrived live); everyone else reads the kind only (T-07.23-32-02). Static markup in node.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));

const AUTOMATION = "00000000-0000-4000-8000-00000000a001";
const TASK = "00000000-0000-4000-8000-00000000a002";
const SESSION = "00000000-0000-4000-8000-00000000a003";
const CHAIN = "00000000-0000-4000-8000-00000000a004";
const NOVA = "00000000-0000-4000-8000-0000000000b1";
const SAM = "00000000-0000-4000-8000-0000000000a2";
const CONV = "00000000-0000-4000-8000-0000000000c1";
const M1 = "00000000-0000-4000-8000-0000000000f1";
const M2 = "00000000-0000-4000-8000-0000000000f2";
const IMPORT = "00000000-0000-4000-8000-00000000a005";

const origin = (over: Partial<MessageOrigin> & Pick<MessageOrigin, "kind">): MessageOrigin => ({
  refId: AUTOMATION,
  ...over,
});

describe("originChipModel (§ 5.6 copy table)", () => {
  it("a scheduled automation: named for its readers, the kind for everyone else", () => {
    expect(
      originChipModel(origin({ kind: "automation", trigger: "schedule", name: "Morning summary" })),
    ).toMatchObject({
      text: "From scheduled task «Morning summary»",
      name: "Morning summary",
      href: `/bots/automations?edit=${AUTOMATION}`,
      icon: "CalendarClock",
      readable: true,
    });
    expect(originChipModel(origin({ kind: "automation", trigger: "schedule", name: null }))).toMatchObject({
      text: "From a scheduled task",
      name: null,
      href: null,
      icon: "CalendarClock",
      readable: false,
    });
  });

  it("a webhook or mail automation (and a fan-out item) reads From automation", () => {
    for (const kind of ["automation", "automation_item"] as const) {
      for (const trigger of ["webhook", "mail", undefined] as const) {
        expect(originChipModel(origin({ kind, trigger, name: "Inbound leads" }))).toMatchObject({
          text: "From automation «Inbound leads»",
          href: `/bots/automations?edit=${AUTOMATION}`,
          icon: "Workflow",
        });
        expect(originChipModel(origin({ kind, trigger, name: null }))?.text).toBe("From an automation");
      }
    }
  });

  it("a task links to its card when the list knows it, a Work Zone session to the session", () => {
    expect(
      originChipModel(origin({ kind: "task", refId: TASK, name: "Summarise the pack" }), {
        taskHref: "/chat/x?m=1",
      }),
    ).toMatchObject({ text: "From task «Summarise the pack»", href: "/chat/x?m=1", icon: "Target" });
    expect(originChipModel(origin({ kind: "task", refId: TASK, name: "Summarise the pack" }))).toMatchObject({
      text: "From task «Summarise the pack»",
      href: null,
      readable: true,
    });
    expect(originChipModel(origin({ kind: "task", refId: TASK, name: null }))?.text).toBe("From a task");
    expect(
      originChipModel(origin({ kind: "work_session", refId: SESSION, name: "Fix the login bug" })),
    ).toMatchObject({
      text: "From Work Zone session «Fix the login bug»",
      href: `/work-zone/${SESSION}`,
      icon: "SquareTerminal",
    });
    expect(originChipModel(origin({ kind: "work_session", refId: SESSION }))?.text).toBe(
      "From a Work Zone session",
    );
  });

  it("consult reads Asked by another agent; a person's request shows nothing", () => {
    expect(originChipModel(origin({ kind: "consult", refId: CHAIN, name: null }))).toMatchObject({
      text: "Asked by another agent",
      href: null,
      icon: "Waypoints",
    });
    expect(originChipModel(origin({ kind: "mention", refId: null }))).toBeNull();
    expect(originChipModel(origin({ kind: "reply_mode", refId: null }))).toBeNull();
    expect(originChipModel(origin({ kind: "chat_open", refId: null }))).toBeNull();
  });

  it("a name over 60 characters is cut with …", () => {
    const long = "a".repeat(80);
    const model = originChipModel(origin({ kind: "automation", trigger: "schedule", name: long }));
    expect(model?.name).toBe(`${"a".repeat(59)}…`);
    expect(model?.text).toBe(`From scheduled task «${"a".repeat(59)}…»`);
    expect(originChipModel(origin({ kind: "automation", name: "a".repeat(60) }))?.name).toBe("a".repeat(60));
  });
});

/**
 * 07.26-09 Task 1 (D-37; UI-SPEC § 1.4, R3): the interview's and the import chat's first agent message. Plan 07.26-01
 * adds `onboarding` and `import` to `TurnOriginKind`; until that lands in this base, the rendered cases widen the kind
 * through `wide` (the model already takes any kind string).
 */
const wide = (o: { kind: string; refId: string | null; name?: string | null }) =>
  o as unknown as MessageOrigin;

describe("originChipModel: interview and import (§ 1.4)", () => {
  it("originChipModel({ kind: 'onboarding', refId: null }) is the fixed 'Interview' chip with icon UserRound and no link", () => {
    const fixed = {
      text: "Interview",
      prefix: "Interview",
      name: null,
      href: null,
      icon: "UserRound",
      readable: false,
    };
    expect(originChipModel({ kind: "onboarding", refId: null })).toEqual(fixed);
    expect(originChipModel({ kind: "onboarding", refId: null, name: "Nova" }, { botId: NOVA })).toEqual(
      fixed,
    );
    expect(originChipModel({ kind: "onboarding", refId: IMPORT, name: "x" })).toEqual(fixed);
  });

  it("{ kind: 'import', refId: I1, name: 'ChatGPT' } with opts.botId is 'Import «ChatGPT»' linking to importPath(BOT, { id: I1 })", () => {
    expect(originChipModel({ kind: "import", refId: IMPORT, name: "ChatGPT" }, { botId: NOVA })).toEqual({
      text: "Import «ChatGPT»",
      prefix: "Import",
      name: "ChatGPT",
      href: importPath(NOVA, { id: IMPORT }),
      icon: "Import",
      readable: true,
    });
    expect(importPath(NOVA, { id: IMPORT })).toBe(`/agent/${NOVA}/import?id=${IMPORT}`);
  });

  it("without a name (not the owner) it is 'Import' with no link", () => {
    for (const name of [null, undefined, "", "  "]) {
      expect(originChipModel({ kind: "import", refId: IMPORT, name }, { botId: NOVA })).toEqual({
        text: "Import",
        prefix: "Import",
        name: null,
        href: null,
        icon: "Import",
        readable: false,
      });
    }
  });

  it("with a name but no opts.botId (or no refId) the text is named and the href null", () => {
    expect(originChipModel({ kind: "import", refId: IMPORT, name: "ChatGPT" })).toMatchObject({
      text: "Import «ChatGPT»",
      href: null,
      readable: true,
    });
    expect(
      originChipModel({ kind: "import", refId: IMPORT, name: "ChatGPT" }, { botId: null }),
    ).toMatchObject({
      href: null,
    });
    expect(originChipModel({ kind: "import", refId: null, name: "ChatGPT" }, { botId: NOVA })).toMatchObject({
      text: "Import «ChatGPT»",
      href: null,
    });
  });
});

function render(node: ReactNode, seed?: (qc: QueryClient) => void) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(queryKeys.members, { members: [] });
  qc.setQueryData(chatKeys.agents, { agents: [] });
  seed?.(qc);
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

const chip = (html: string) =>
  /<(a|p)\b[^>]*data-testid="origin-chip"[^>]*>[\s\S]*?<\/\1>/.exec(html)?.[0] ?? null;
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .trim();

describe("OriginChip", () => {
  it("readable: one link named by its visible sentence, the name emphasised, a 44 px touch box", () => {
    const html = render(
      <OriginChip origin={origin({ kind: "automation", trigger: "schedule", name: "Morning summary" })} />,
    );
    const a = chip(html) ?? "";
    expect(a).toMatch(/^<a\b/);
    expect(a).toContain(`href="/bots/automations?edit=${AUTOMATION}"`);
    expect(a).toContain('data-kind="automation"');
    expect(a).toContain('data-readable="true"');
    expect(a).not.toContain("aria-label");
    expect(text(a)).toBe("From scheduled task «Morning summary»");
    expect(a).toMatch(/class="[^"]*font-medium[^"]*text-foreground[^"]*"[^>]*>Morning summary</);
    expect(a).toContain("after:-inset-y-3");
    expect(a).toContain("gap-1 ");
  });

  it("kind only: plain text, never a link and never a name", () => {
    const p = chip(
      render(<OriginChip origin={origin({ kind: "automation", trigger: "schedule", name: null })} />),
    );
    expect(p).toMatch(/^<p\b/);
    expect(p).toContain('data-readable="false"');
    expect(p).not.toContain("href");
    expect(text(p ?? "")).toBe("From a scheduled task");
  });

  it("import: the owner's chip links to the import, data-kind import; anyone else reads Import as text", () => {
    const owner = chip(
      render(<OriginChip origin={wide({ kind: "import", refId: IMPORT, name: "ChatGPT" })} botId={NOVA} />),
    );
    expect(owner).toMatch(/^<a\b/);
    expect(owner).toContain('data-testid="origin-chip"');
    expect(owner).toContain('data-kind="import"');
    expect(owner).toContain(`href="/agent/${NOVA}/import?id=${IMPORT}"`);
    expect(text(owner ?? "")).toBe("Import «ChatGPT»");
    const other = chip(
      render(<OriginChip origin={wide({ kind: "import", refId: IMPORT, name: null })} botId={NOVA} />),
    );
    expect(other).toMatch(/^<p\b/);
    expect(other).toContain('data-kind="import"');
    expect(other).not.toContain("href");
    expect(text(other ?? "")).toBe("Import");
  });

  it("onboarding: plain 'Interview', data-kind onboarding, never a link", () => {
    const p = chip(
      render(<OriginChip origin={wide({ kind: "onboarding", refId: null, name: "Nova" })} botId={NOVA} />),
    );
    expect(p).toMatch(/^<p\b/);
    expect(p).toContain('data-kind="onboarding"');
    expect(p).not.toContain("href");
    expect(text(p ?? "")).toBe("Interview");
  });

  it("nothing for a person's request", () => {
    expect(render(<OriginChip origin={origin({ kind: "mention", refId: null })} />)).toBe("");
  });
});

function message(over: Partial<Message> = {}): Message {
  return {
    id: M1,
    organizationId: "00000000-0000-4000-8000-0000000000e9",
    conversationId: CONV,
    seq: 1,
    authorKind: "agent",
    authorId: NOVA,
    author: { kind: "agent", id: NOVA, displayName: "Nova", avatarUrl: null },
    body: "Here is your morning summary.",
    mentions: [],
    status: "sent",
    threadId: null,
    replyCount: 0,
    lastReplyAt: null,
    clientKind: null,
    createdAt: "2026-12-09T08:00:00.000Z",
    editedAt: null,
    ...over,
  } as Message;
}

const list = (messages: Message[], seed?: (qc: QueryClient) => void) =>
  render(
    <MessageList
      messages={messages}
      pending={[]}
      me={{ id: SAM, name: "Sam" }}
      typers={[]}
      onRetry={() => {}}
    />,
    seed,
  );

describe("the message list shows the chip in the consult chip's place (§ 5.6)", () => {
  it("a bot message from an automation: the chip between the author line and the body", () => {
    const html = list([
      message({ origin: origin({ kind: "automation", trigger: "schedule", name: "Morning summary" }) }),
    ]);
    const author = html.indexOf('data-testid="message-author"');
    const at = html.indexOf('data-testid="origin-chip"');
    const body = html.indexOf("Here is your morning summary.");
    expect(author).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(author);
    expect(body).toBeGreaterThan(at);
    expect(text(chip(html) ?? "")).toBe("From scheduled task «Morning summary»");
  });

  it("also on a continuation row", () => {
    const html = list([
      message(),
      message({
        id: M2,
        seq: 2,
        createdAt: "2026-12-09T08:01:00.000Z",
        origin: origin({ kind: "automation", trigger: "schedule", name: null }),
      }),
    ]);
    expect(html.match(/data-testid="message-author"/g)).toHaveLength(1);
    expect(text(chip(html) ?? "")).toBe("From a scheduled task");
  });

  it("07.23-33: a run's platform card names its automation itself, so only the answer under it carries the chip", () => {
    const runCard = message({
      body: "Morning summary ran for Sam.",
      origin: origin({ kind: "automation", trigger: "schedule", name: "Morning summary" }),
      card: {
        kind: "automation",
        title: "Morning summary",
        summary: "Morning summary ran for Sam.",
        status: "running",
        statusLabel: "Running",
        fields: [],
        actions: [],
        version: 1,
        decision: null,
        updatedAt: "2026-12-09T08:00:00.000Z",
        following: false,
        viewerCan: [],
        platformOwned: true,
      } as unknown as Message["card"],
    });
    const answer = message({
      id: M2,
      seq: 2,
      createdAt: "2026-12-09T08:00:30.000Z",
      origin: origin({ kind: "automation", trigger: "schedule", name: "Morning summary" }),
    });
    const html = list([runCard, answer]);
    expect(html.match(/data-testid="origin-chip"/g)).toHaveLength(1);
    expect(html.indexOf('data-testid="origin-chip"')).toBeGreaterThan(
      html.indexOf("Morning summary ran for Sam."),
    );
    // An agent's own card (not the platform's) keeps the chip.
    const own = list([
      message({
        origin: origin({ kind: "automation", trigger: "schedule", name: "Morning summary" }),
        card: { ...(runCard.card as object), platformOwned: undefined } as unknown as Message["card"],
      }),
    ]);
    expect(own).toContain('data-testid="origin-chip"');
  });

  it("a consult hop shows only the consult chip; a person's message and a requested reply show none", () => {
    const consult: MessageConsult = {
      chainId: CHAIN,
      hopId: M2,
      role: "answer",
      mode: "consult",
      depth: 1,
      status: "answered",
      sourceAgentId: NOVA,
      targetAgentId: NOVA,
      onBehalfOfUserId: SAM,
    };
    const hop = list([message({ consult, origin: origin({ kind: "consult", refId: CHAIN, name: null }) })]);
    expect(hop).toContain('data-testid="consult-chip"');
    expect(hop).not.toContain('data-testid="origin-chip"');
    const person = list([
      message({
        authorKind: "user",
        authorId: SAM,
        author: { kind: "user", id: SAM, displayName: "Sam", avatarUrl: null },
        origin: origin({ kind: "automation", name: "Morning summary" }),
      }),
    ]);
    expect(person).not.toContain('data-testid="origin-chip"');
    expect(list([message({ origin: origin({ kind: "mention", refId: null }) })])).not.toContain(
      'data-testid="origin-chip"',
    );
  });

  it("07.26-09: an import message links to the agent's own Import page (the author's id reaches the chip)", () => {
    const html = list([message({ origin: wide({ kind: "import", refId: IMPORT, name: "ChatGPT" }) })]);
    const a = chip(html) ?? "";
    expect(a).toContain(`href="/agent/${NOVA}/import?id=${IMPORT}"`);
    expect(text(a)).toBe("Import «ChatGPT»");
  });

  it("a live message shows the kind, then the name once the batched lookup answers, in the same frame", () => {
    const live = message({ origin: { kind: "automation", refId: AUTOMATION } });
    const before = chip(list([live])) ?? "";
    expect(text(before)).toBe("From an automation");
    const after =
      chip(
        list([live], (qc) => qc.setQueryData(agentKeys.origins([M1]), { [M1]: { name: "Inbound leads" } })),
      ) ?? "";
    expect(text(after)).toBe("From automation «Inbound leads»");
    const frame = (h: string) =>
      /class="([^"]*)"/
        .exec(h)?.[1]
        ?.split(" ")
        .filter((c) => !c.startsWith("hover:")) ?? [];
    for (const c of [
      "mb-1",
      "flex",
      "w-fit",
      "max-w-full",
      "items-center",
      "gap-1",
      "rounded-md",
      "border",
    ]) {
      expect(frame(before)).toContain(c);
      expect(frame(after)).toContain(c);
    }
    // Not readable for this viewer: the lookup omits the id or answers null, and the kind stays.
    const denied = chip(
      list([live], (qc) => qc.setQueryData(agentKeys.origins([M1]), { [M1]: { name: null } })),
    );
    expect(text(denied ?? "")).toBe("From an automation");
  });

  it("07.23-33: a live message from a scheduled task says so once the lookup answers, named or not", () => {
    const live = message({ origin: { kind: "automation", refId: AUTOMATION } });
    const named = chip(
      list([live], (qc) =>
        qc.setQueryData(agentKeys.origins([M1]), { [M1]: { name: "Morning summary", trigger: "schedule" } }),
      ),
    );
    expect(text(named ?? "")).toBe("From scheduled task «Morning summary»");
    const kindOnly = chip(
      list([live], (qc) =>
        qc.setQueryData(agentKeys.origins([M1]), { [M1]: { name: null, trigger: "schedule" } }),
      ),
    );
    expect(text(kindOnly ?? "")).toBe("From a scheduled task");
  });
});
