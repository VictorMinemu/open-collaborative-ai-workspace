import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentCard,
  type AiChatDetail,
  type AiChatTools,
  type AiToolState,
  Message,
  SkillDraftCardView,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ButtonModule from "@/components/ui/button";
import type * as SwitchModule from "@/components/ui/switch";
import type * as ApiModule from "@/lib/api";
import { ApiRequestError, api } from "@/lib/api";
import { cardKeys, keepViewerView, PER_VIEWER_CARD_KINDS } from "@/lib/card-queries";
import { applyMessageUpdate, chatKeys } from "@/lib/chat-queries";
import { queryKeys } from "@/lib/queries";
import {
  compactPendingNext,
  conversationSkillsQuery,
  requestCompact,
  skillDraftDiffFiles,
  toSlashSkills,
} from "@/lib/skill-chat-queries";
import { aiSlashContext, aiSlashMenu } from "../ai-chat/ai-composer";
import { chatSkillsTool, ToolsList } from "../ai-chat/tools-menu";
import { AgentCardView } from "./agent-card";
import {
  Composer,
  type ComposerCommands,
  composerSlashContext,
  composerSlashMatches,
  opensSlashMenu,
  slashFieldAria,
  slashKeyResult,
  slashRowKey,
  slashStateAfter,
  slashStateForDraft,
  slashStateOnBlur,
} from "./composer";
import { MessageList } from "./message-list";
import { botTurnRunning, CompactPendingNote, privateBotChatParts } from "./private-bot-chat-view";
import { SlashCommandMenu } from "./slash-command-menu";
import type { Typer } from "./typing";

/**
 * 07.27-34 (D-11, D-12, D-25, D-31, D-32, D-58, D-61; UI-SPEC § 7, § 10, § 11, U-17, U-18, U-20 … U-23, U-30): the W2
 * skills components wired into the live chat surfaces. The web project renders in node without a DOM: buttons are
 * recorded with their props by test id so a test runs what pressing one runs, against a real query client and a mocked
 * `@/lib/api`; keys are tested through the composers' pure helpers. Focus and real presses are the e2e's.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  push: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  usePathname: () => "/agents",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof ButtonModule>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      const testId = (props as Recorded)["data-testid"];
      if (typeof testId === "string") h.controls.set(testId, props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/switch", async (importOriginal) => {
  const actual = await importOriginal<typeof SwitchModule>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Switch: (props: Parameters<typeof actual.Switch>[0]) => {
      const testId = (props as Recorded)["data-testid"];
      if (typeof testId === "string") h.controls.set(testId, props as Recorded);
      return createElement(actual.Switch, props);
    },
  };
});
vi.mock("@/components/markdown/markdown", async () => {
  const { createElement } = await import("react");
  return {
    Markdown: (p: Recorded & { text: string }) =>
      createElement("div", { "data-testid": "markdown-stub" }, p.text),
  };
});
vi.mock("next/dynamic", async () => {
  const { createElement } = await import("react");
  return {
    default: () =>
      function DynamicStub(): ReactElement {
        return createElement("div", { "data-testid": "dynamic-stub" });
      },
  };
});

const NOW = new Date("2026-12-11T10:00:00.000Z").getTime();
const DAY = 86_400_000;
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const ANA = id(1);
const MIA = id(2);
const NOVA = { id: id(3), name: "Nova" };
const MESSAGE_ID = id(4);
const APPROVAL_ID = id(5);
const DRAFT_ID = id(6);
const SKILL_ID = id(7);
const HASH = "a".repeat(64);
const OFFLINE = "You're offline. Try again when you're back online.";

function draft(over: Record<string, unknown> = {}): SkillDraftCardView {
  return SkillDraftCardView.parse({
    draftId: DRAFT_ID,
    mode: "new",
    state: "pending",
    title: "Supplier emails",
    name: "supplier-emails",
    description: "How we write to suppliers: tone, structure and the follow-up rule.",
    body: "# Supplier emails\n\nWrite **short** emails.",
    files: [
      { path: "SKILL.md", bytes: 400 },
      { path: "references/tone.md", bytes: 300, text: "Be kind." },
    ],
    current: null,
    next: "1.0.0",
    changelog: null,
    changedFiles: null,
    findings: [],
    outsideContent: false,
    expiresAt: new Date(NOW + 14 * DAY).toISOString(),
    skillId: null,
    mayDecide: true,
    ...over,
  });
}

const UPDATE = {
  mode: "update",
  current: { seq: 3, version: "1.4.0" },
  next: "1.5.0",
  changelog: "Adds the follow-up rule.",
  changedFiles: 1,
  skillId: SKILL_ID,
};

/** The server's `skill_draft` card (07.27-10 `save-kind.ts`): the `skill.save` link and the per-viewer view. */
function skillCard(view: SkillDraftCardView | null | undefined, over: Partial<AgentCard> = {}): AgentCard {
  return {
    kind: "skill_draft",
    title: view?.mode === "update" ? "Update to Supplier emails" : "New skill: Supplier emails",
    fields: [],
    status: "pending",
    actions: [],
    version: 1,
    decision: null,
    updatedAt: new Date(NOW).toISOString(),
    following: false,
    viewerCan: [],
    platformOwned: true,
    approval: {
      id: APPROVAL_ID,
      actionHash: HASH,
      status: "pending",
      requestedForUserId: ANA,
      warnings: [],
      resultCode: null,
      kind: "skill.save",
      display: "exact",
      expiresAt: new Date(NOW + 14 * DAY).toISOString(),
    },
    ...(view === undefined ? {} : { skillDraft: view }),
    ...over,
  } as AgentCard;
}

function client(me = ANA): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  qc.setQueryData(queryKeys.me, { user: { id: me }, organization: { id: id(99) } });
  qc.setQueryData(queryKeys.members, {
    members: [
      { userId: ANA, displayName: "Ana" },
      { userId: MIA, displayName: "Mia" },
    ],
  });
  return qc;
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

function renderCard(card: AgentCard, { me = ANA, qc = client(me) } = {}) {
  const html = wrap(
    qc,
    <AgentCardView
      messageId={MESSAGE_ID}
      card={card}
      summary={card.title}
      author={{ ...NOVA, avatarUrl: null }}
    />,
  );
  return { html, qc };
}

function control(testId: string): Recorded {
  const props = h.controls.get(testId);
  if (!props) throw new Error(`no control recorded as ${testId}`);
  return props;
}
const press = (testId: string) => (control(testId).onClick as () => void)();

/** The visible text of the markup (tags dropped, entities read, spaces collapsed). */
const textOf = (html: string) =>
  html
    .replaceAll("<!-- -->", "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  h.controls.clear();
  h.push.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(toast).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.success).mockReset();
  for (const fn of [api.get, api.post, api.patch]) vi.mocked(fn).mockReset();
});

// ---------------------------------------------------------------- Task 1: the skill card in the chat (§ 7)

describe("a skill_draft message renders SkillDraftCard in AgentCardView; Save calls the card decision route; Edit navigates to /skills/new?draft= or the Files tab with draft=", () => {
  it("the platform card with its view renders the skill card body inside the frame, with the asker's pill", () => {
    const { html } = renderCard(skillCard(draft()));
    expect(html).toContain('data-testid="agent-card"');
    expect(html).toContain('data-kind="skill_draft"');
    expect(html).toContain('data-testid="skill-card"');
    expect(html).toContain('data-state="pending"');
    expect(html).toContain('data-mode="new"');
    expect(textOf(html)).toContain("Waiting for you");
    expect(textOf(html)).toContain("New skill: Supplier emails");
    // The approval link's own parts never show beside the body (no generic Approve / Deny footer).
    expect(html).not.toContain("agent-card-approve");
    expect(html).toContain('data-testid="skill-card-save"');
  });

  it("Save posts the card decision approved with the link's action hash and toasts the saved sentence", async () => {
    vi.mocked(api.post).mockResolvedValue(skillCard(draft({ state: "saved", skillId: SKILL_ID })));
    vi.mocked(api.get).mockResolvedValue(skillCard(draft({ state: "saved", skillId: SKILL_ID })));
    renderCard(skillCard(draft()));
    press("skill-card-save");
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Saved «Supplier emails». Your agents can use it now."),
    );
    expect(api.post).toHaveBeenCalledTimes(1);
    const [path, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(path).toBe(`/api/v1/cards/${MESSAGE_ID}/decision`);
    expect(opts.body).toEqual({ outcome: "approved", actionHash: HASH });
  });

  it("an update's Save toasts the version it saved", async () => {
    vi.mocked(api.post).mockResolvedValue(skillCard(draft({ ...UPDATE, state: "saved" })));
    vi.mocked(api.get).mockResolvedValue(skillCard(draft({ ...UPDATE, state: "saved" })));
    renderCard(skillCard(draft(UPDATE)));
    press("skill-card-save");
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved 1.5.0 of «Supplier emails»."));
  });

  it("a Save the server applied but refused (a failed request) never toasts Saved; it reads the card again", async () => {
    const failed = skillCard(draft({ state: "blocked", blocked: { code: "name_taken" } }), {
      approval: {
        id: APPROVAL_ID,
        actionHash: HASH,
        status: "failed",
        requestedForUserId: ANA,
        warnings: [],
        resultCode: "skill_name_taken",
        kind: "skill.save",
      },
    });
    vi.mocked(api.post).mockResolvedValue(failed);
    vi.mocked(api.get).mockResolvedValue(failed);
    renderCard(skillCard(draft()));
    press("skill-card-save");
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/cards/${MESSAGE_ID}`, expect.anything()),
    );
    expect(toast.success).not.toHaveBeenCalled();
    // The card's own strip says why (name taken): no extra toast.
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("Discard posts the card decision denied with the action hash, and no toast", async () => {
    vi.mocked(api.post).mockResolvedValue(skillCard(draft({ state: "discarded" })));
    vi.mocked(api.get).mockResolvedValue(skillCard(draft({ state: "discarded" })));
    renderCard(skillCard(draft()));
    press("skill-card-discard");
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const [path, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(path).toBe(`/api/v1/cards/${MESSAGE_ID}/decision`);
    expect(opts.body).toEqual({ outcome: "denied", actionHash: HASH });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("Edit opens the editor with the draft and decides nothing: new → /skills/new?draft=, update → the Files tab", () => {
    renderCard(skillCard(draft()));
    press("skill-card-edit");
    expect(h.push).toHaveBeenCalledWith(`/skills/new?draft=${DRAFT_ID}`);
    renderCard(skillCard(draft(UPDATE)));
    press("skill-card-edit");
    expect(h.push).toHaveBeenLastCalledWith(`/skills/${SKILL_ID}?tab=files&draft=${DRAFT_ID}`);
    expect(api.post).not.toHaveBeenCalled();
  });

  it("a lost race (409 already decided) shows Already decided and reads GET /cards/:id again, without a toast", async () => {
    vi.mocked(api.get).mockResolvedValue(skillCard(draft({ state: "saved", skillId: SKILL_ID })));
    vi.mocked(api.post).mockRejectedValueOnce(
      new ApiRequestError(409, "approval_already_decided", "This request was already decided"),
    );
    renderCard(skillCard(draft()));
    press("skill-card-save");
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/cards/${MESSAGE_ID}`, expect.anything()),
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("offline and other errors toast their sentence; the buttons come back", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network", "Failed to fetch"));
    renderCard(skillCard(draft()));
    press("skill-card-save");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE));
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "internal", "Boom"));
    press("skill-card-save");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't save the skill. Try again."));
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "internal", "Boom"));
    press("skill-card-discard");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(3));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a viewer who is not the asker sees who can save it and no button", () => {
    const { html } = renderCard(skillCard(draft({ mayDecide: false })), { me: MIA });
    expect(html).toContain('data-testid="skill-card"');
    expect(textOf(html)).toContain("Only Ana can save this skill.");
    expect(html).not.toContain("skill-card-save");
    expect(html).not.toContain("skill-card-edit");
    expect(html).not.toContain("skill-card-discard");
    expect(textOf(html)).toContain("Waiting");
    expect(textOf(html)).not.toContain("Waiting for you");
  });

  it("a card without the skillDraft view (an older API) stays the approval-link card, as a profile card does", () => {
    const { html } = renderCard(skillCard(undefined));
    expect(html).toContain('data-kind="skill_draft"');
    expect(html).not.toContain('data-testid="skill-card"');
    expect(renderCard(skillCard(null)).html).toBe(html);
  });

  it("a bot's card (not platform-owned) never renders the skill body, whatever its data says", () => {
    const { html } = renderCard(skillCard(draft(), { platformOwned: false }));
    expect(html).not.toContain('data-testid="skill-card"');
  });

  it("PER_VIEWER_CARD_KINDS includes skill_draft; keepViewerView keeps a cached skillDraft across a live update with no view", () => {
    expect(PER_VIEWER_CARD_KINDS).toContain("skill_draft");
    const viewer = skillCard(draft());
    const live = skillCard(undefined, { version: 2, viewerCan: undefined });
    const kept = keepViewerView(live, viewer);
    expect(kept.skillDraft).toEqual(viewer.skillDraft);
    expect(kept.version).toBe(2);
    // The viewer copy the live card is read against is the card query's (one per message).
    expect(cardKeys.card(MESSAGE_ID)).toEqual(["chat", "card", MESSAGE_ID]);
  });

  it("Show changes compares the draft's files with the version it starts from (SKILL.md by its body)", () => {
    const view = draft({
      ...UPDATE,
      body: "# Supplier emails\n\nWrite **short** emails.\nFollow up after 3 days.",
      files: [
        { path: "SKILL.md", bytes: 400 },
        { path: "references/tone.md", bytes: 300, text: "Be kind." },
        { path: "references/new.md", bytes: 10, text: "New." },
      ],
    });
    const files = skillDraftDiffFiles(view, [
      {
        path: "SKILL.md",
        kind: "text",
        bytes: 300,
        text: '---\nname: supplier-emails\ndescription: "How we write"\n---\n\n# Supplier emails\n\nWrite **short** emails.',
      },
      { path: "references/tone.md", kind: "text", bytes: 8, text: "Be kind." },
      { path: "references/old.md", kind: "text", bytes: 4, text: "Old." },
      { path: "assets/logo.png", kind: "binary", bytes: 900 },
    ]);
    // Unchanged files are left out; a file the draft no longer has is removed (an update keeps only the draft's files).
    expect(files.map((f) => f.path)).toEqual([
      "SKILL.md",
      "references/new.md",
      "references/old.md",
      "assets/logo.png",
    ]);
    expect(files[0]).toMatchObject({
      before: "# Supplier emails\n\nWrite **short** emails.",
      after: "# Supplier emails\n\nWrite **short** emails.\nFollow up after 3 days.",
    });
    expect(files[1]).toMatchObject({ before: null, after: "New." });
    expect(files[2]).toMatchObject({ before: "Old.", after: null });
    expect(files[3]).toMatchObject({ binary: true, before: null, after: null, bytesBefore: 900 });
    expect(files[3]?.bytesAfter).toBeUndefined();
  });
});

describe("ADR-0160: a skill changed by saying so is one line that says what changed and takes it back", () => {
  const saved = { ...UPDATE, state: "saved", mayDecide: false, partial: true, undone: false, mayUndo: true };
  const receipt = (over: Record<string, unknown>) => {
    const card = skillCard(draft({ ...saved, ...over }));
    return {
      ...card,
      approval: { ...card.approval, status: "applied", consent: { messageId: id(30), scope: "once" } },
    } as AgentCard;
  };

  it("shows what changed with Undo, and asks nothing", () => {
    const { html } = renderCard(receipt({}));
    expect(html).toContain('data-testid="chat-receipt"');
    expect(html).toContain('data-testid="chat-receipt-undo"');
    expect(html).toContain(`href="/skills/${SKILL_ID}"`);
    expect(textOf(html)).toContain("Update to Supplier emails Adds the follow-up rule.");
    expect(html).not.toContain("skill-card-save");
  });

  it("undone, it says which version is in use and offers nothing more", () => {
    const { html } = renderCard(receipt({ undone: true, mayUndo: false }));
    expect(textOf(html)).toContain("Undone. Version 1.4.0 is in use again.");
    expect(html).not.toContain("chat-receipt-undo");
    const copy = renderCard(
      receipt({ mode: "new", current: null, copy: true, undone: true, mayUndo: false }),
    ).html;
    expect(textOf(copy)).toContain("The original skill applies again.");
    expect(copy).not.toContain(`href="/skills/${SKILL_ID}"`);
  });

  it("a card saved with a tap has the same Undo", async () => {
    vi.mocked(api.post).mockResolvedValue(draft({ ...saved, undone: true, mayUndo: false }));
    renderCard(skillCard(draft(saved)));
    press("skill-card-undo");
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Undone. Version 1.4.0 is in use again."),
    );
    expect(vi.mocked(api.post).mock.calls[0]?.[0]).toBe(`/api/v1/skill-drafts/${DRAFT_ID}/undo`);
  });

  it("a change that lists only its own files deletes no other", () => {
    const files = skillDraftDiffFiles(draft({ ...saved, files: [{ path: "SKILL.md", bytes: 400 }] }), [
      { path: "references/old.md", kind: "text", bytes: 4, text: "Old." },
    ]);
    expect(files.map((f) => f.path)).toEqual(["SKILL.md"]);
  });
});

// ---------------------------------------------------------------- Task 2: `/` in agent chats and bot DMs, /compact (§ 11)

const CONV = id(20);
const SKILLS = [
  {
    name: "supplier-emails",
    title: "Supplier emails",
    description: "How we write to suppliers.",
    version: "1.0.0",
    required: false,
    scope: "personal" as const,
    lastUsedAt: null,
  },
  {
    name: "brand-voice",
    title: "Brand voice",
    description: "The company's tone.",
    version: "2.1.0",
    required: true,
    scope: "company" as const,
    lastUsedAt: null,
  },
];
const OWNER: ComposerCommands = {
  onImport: () => {},
  personalOwner: true,
  botChat: true,
  skills: toSlashSkills({ skills: SKILLS }),
};
const TEAM_BOT: ComposerCommands = {
  personalOwner: false,
  botChat: true,
  skills: toSlashSkills({ skills: SKILLS }),
};

describe("`/` in an agent chat and a bot DM lists Commands (with /compact) and the conversation's skills; choosing inserts '/name '", () => {
  it("the owner's agent chat: profile, import, compact, then the skills in the decided order (required first)", () => {
    expect(composerSlashMatches("/", OWNER).map((m) => m.name)).toEqual([
      "/profile",
      "/import",
      "/compact",
      "/brand-voice",
      "/supplier-emails",
    ]);
  });

  it("a team bot's DM: compact and that bot's skills only", () => {
    expect(composerSlashMatches("/", TEAM_BOT).map((m) => m.name)).toEqual([
      "/compact",
      "/brand-voice",
      "/supplier-emails",
    ]);
  });

  it("choosing brand-voice inserts '/brand-voice ' in the draft and posts nothing", () => {
    expect(
      slashKeyResult({ key: "Enter", draft: "/bra", active: 0, ctx: composerSlashContext(TEAM_BOT) }),
    ).toEqual({ handled: true, insert: "/brand-voice " });
    expect(
      slashKeyResult({ key: "Tab", draft: "/", active: 1, ctx: composerSlashContext(TEAM_BOT) }),
    ).toEqual({
      handled: true,
      insert: "/brand-voice ",
    });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("once a skill is inserted the menu closes on that draft: Enter then sends it, typing on reopens nothing (07.27-40)", () => {
    const ctx = composerSlashContext(TEAM_BOT);
    const inserted = slashKeyResult({ key: "Enter", draft: "/bra", active: 0, ctx });
    const after = slashStateAfter(inserted, "/bra");
    expect(after).toEqual({ draft: "/brand-voice ", active: 0, dismissed: true });
    // The inserted draft is still one slash word with a match, so only the dismissal keeps the menu shut.
    expect(composerSlashMatches("/brand-voice ", TEAM_BOT).map((m) => m.name)).toEqual(["/brand-voice"]);
    expect(slashKeyResult({ key: "Enter", draft: "/brand-voice ", active: 0, dismissed: true, ctx })).toEqual(
      {
        handled: false,
      },
    );
    // Moves and Escape keep their 07.26 states; a send or compaction leaves the state alone.
    expect(slashStateAfter({ handled: true, active: 2 }, "/")).toEqual({
      draft: "/",
      active: 2,
      dismissed: false,
    });
    expect(slashStateAfter({ handled: true, dismiss: true }, "/b")).toEqual({
      draft: "/b",
      active: 0,
      dismissed: true,
    });
    expect(slashStateAfter({ handled: true, compact: true }, "/compact")).toBeNull();
    expect(slashStateAfter({ handled: false }, "/")).toBeNull();
  });

  it("reopens the same slash word after clearing a dismissed draft or editing a chosen skill", () => {
    for (const result of [
      { handled: true, dismiss: true },
      { handled: true, active: 2 },
      { handled: true, insert: "/brand " },
    ] as const) {
      const chosen = slashStateAfter(result, "/");
      if (!chosen) throw new Error("Expected a slash selection");
      expect(slashStateForDraft(chosen, chosen.draft)).toBe(chosen);
      const cleared = slashStateForDraft(chosen, "");
      const reopened = slashStateForDraft(cleared, chosen.draft);
      expect(reopened).toMatchObject({ active: 0, dismissed: false });
      expect(slashStateForDraft(cleared, "/a")).toBe(cleared);
    }
  });

  it("a blur closes the menu on the draft it left, unless the field has focus again when the close runs (07.27-40)", () => {
    expect(slashStateOnBlur({ value: "/" }, false)).toEqual({ draft: "/", active: 0, dismissed: true });
    // Refocused and typing within the delay: the menu the person is opening stays open.
    expect(slashStateOnBlur({ value: "/" }, true)).toBeNull();
  });

  it("the field's aria-activedescendant names the active skill row as the menu ids it", () => {
    const matches = composerSlashMatches("/", TEAM_BOT);
    const html = renderToStaticMarkup(
      <SlashCommandMenu id="slash-menu" matches={matches} active={1} onPick={() => {}} onHover={() => {}} />,
    );
    for (const m of matches) {
      const aria = slashFieldAria(slashRowKey(m));
      expect(html).toContain(`id="${aria["aria-activedescendant"]}"`);
    }
    expect(slashRowKey(matches[1])).toBe("skill-brand-voice");
    expect(slashRowKey(matches[0])).toBe("compact");
  });

  it("the 07.26 keys are unchanged without a context, and the composer passes none without commands", () => {
    expect(slashKeyResult({ key: "Enter", draft: "/", active: 0 })).toEqual({
      handled: true,
      send: "/profile",
    });
    expect(composerSlashMatches("/", undefined)).toEqual([]);
    // `{ onImport }` alone (the 07.26 shape) is the owner's menu: profile and import, no compact.
    expect(composerSlashMatches("/", { onImport: () => {} }).map((m) => m.command)).toEqual([
      "profile",
      "import",
    ]);
  });

  it("the skills request is made once on first open, not on every keystroke", async () => {
    // The composer reports a slash word; the host turns the query on once and the list is cached a minute.
    expect(["/", "/b", "/brand-voice"].map(opensSlashMenu)).toEqual([true, true, true]);
    expect(["", "hello", "/brand voice", " a/"].map(opensSlashMenu)).toEqual([false, false, false, false]);
    vi.mocked(api.get).mockResolvedValue({ skills: SKILLS });
    const qc = client();
    for (let i = 0; i < 3; i++) await qc.fetchQuery(conversationSkillsQuery(CONV));
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe(`/api/v1/conversations/${CONV}/skills`);
  });

  it("an AI chat asks for its menu as it applies once Skills is on, again once the chat is shared (07.27-40)", async () => {
    // The composer's switch is saved with the next message: the menu must not wait for that send.
    vi.mocked(api.get).mockResolvedValue({ skills: SKILLS });
    const qc = client();
    await qc.fetchQuery(conversationSkillsQuery(CONV, { aiChat: { shared: false } }));
    await qc.fetchQuery(conversationSkillsQuery(CONV, { aiChat: { shared: false } }));
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.get).mock.calls[0]?.[0]).toBe(`/api/v1/conversations/${CONV}/skills?skills=on`);
    // Shared since: a new read (ADR-0019: nothing personal once shared), never the private list from the cache.
    await qc.fetchQuery(conversationSkillsQuery(CONV, { aiChat: { shared: true } }));
    expect(api.get).toHaveBeenCalledTimes(2);
    // Both stay under the skills prefix, so a skill change refreshes them.
    expect(conversationSkillsQuery(CONV, { aiChat: { shared: true } }).queryKey.slice(0, 2)).toEqual([
      "skills",
      "list",
    ]);
  });

  it("which chats offer the menu: every live bot chat gets /compact; only the owner's agent gets profile and import", () => {
    const bot = { id: NOVA.id, name: "Nova", avatarUrl: null, status: "active" };
    const own = privateBotChatParts({ bot: { ...bot, scope: "personal" } });
    expect([own.commands, own.botChat]).toEqual([true, true]);
    const team = privateBotChatParts({ bot: { ...bot, scope: "team" } });
    expect([team.commands, team.botChat]).toEqual([false, true]);
    expect(privateBotChatParts({ bot: { ...bot, status: "disabled" } }).botChat).toBe(false);
    expect(privateBotChatParts({ bot, archived: true }).botChat).toBe(false);
  });
});

describe("/compact is disabled while a turn runs and posts the compact request", () => {
  const typer = (over: Partial<Typer> = {}): Typer => ({
    kind: "agent",
    id: NOVA.id,
    name: "Nova",
    threadRootId: null,
    expiresAt: NOW + 10_000,
    ...over,
  });

  it("with a typer of the bot the row is aria-disabled with its reason, and Enter does nothing", () => {
    const running = botTurnRunning([typer()], NOVA.id);
    expect(running).toBe(true);
    // Someone else typing (a person, another bot) never blocks it.
    expect(botTurnRunning([typer({ kind: "user", id: ANA }), typer({ id: MIA })], NOVA.id)).toBe(false);
    const commands = { ...TEAM_BOT, turnRunning: running };
    const matches = composerSlashMatches("/compact", commands);
    expect(matches).toEqual([expect.objectContaining({ command: "compact", disabled: true })]);
    const html = renderToStaticMarkup(
      <SlashCommandMenu id="slash-menu" matches={matches} active={0} onPick={() => {}} onHover={() => {}} />,
    );
    expect(html).toContain('aria-disabled="true"');
    expect(textOf(html)).toContain("Wait for the current answer to finish.");
    expect(
      slashKeyResult({ key: "Enter", draft: "/compact", active: 0, ctx: composerSlashContext(commands) }),
    ).toEqual({ handled: true, noop: true });
  });

  it("without a typer Enter compacts (the composer clears the draft); the request posts the compact route", async () => {
    expect(
      slashKeyResult({ key: "Enter", draft: "/compact", active: 0, ctx: composerSlashContext(TEAM_BOT) }),
    ).toEqual({ handled: true, compact: true });
    vi.mocked(api.post).mockResolvedValue({ compactionId: id(30) });
    await expect(requestCompact(CONV, "Nova")).resolves.toBe(id(30));
    expect(vi.mocked(api.post).mock.calls[0]?.[0]).toBe(`/api/v1/conversations/${CONV}/compact`);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("the pending note reads Compacting the context…", () => {
    const html = renderToStaticMarkup(<CompactPendingNote />);
    expect(html).toContain('data-testid="compact-pending"');
    expect(textOf(html)).toBe("Compacting the context…");
  });

  it("a compact_not_allowed answer toasts who can do it; other failures the generic sentence", async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(403, "compact_not_allowed", "No"));
    await expect(requestCompact(CONV, "Nova")).resolves.toBeNull();
    expect(toast.error).toHaveBeenCalledWith("Only people who can message Nova here can do this.");
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "compact_busy", "Busy"));
    await requestCompact(CONV, "Nova");
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't compact the context. Try again.");
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network", "Failed to fetch"));
    await requestCompact(CONV, "Nova");
    expect(toast.error).toHaveBeenLastCalledWith(OFFLINE);
  });

  it("the note clears on the divider, on compaction.updated for this conversation, or after 10 minutes", () => {
    const pending = { conversationId: CONV, compactionId: id(30), since: NOW };
    expect(compactPendingNext(pending, { type: "divider", conversationId: CONV }).pending).toBeNull();
    expect(compactPendingNext(pending, { type: "divider", conversationId: id(21) }).pending).toBe(pending);
    const done = { compactionId: id(30), conversationId: CONV, status: "done" as const };
    expect(compactPendingNext(pending, { type: "updated", event: done })).toEqual({
      pending: null,
      toast: null,
    });
    expect(compactPendingNext(pending, { type: "updated", event: { ...done, status: "failed" } })).toEqual({
      pending: null,
      toast: "Couldn't compact the context. Try again.",
    });
    expect(compactPendingNext(pending, { type: "tick", now: NOW + 60_000 }).pending).toBe(pending);
    expect(compactPendingNext(pending, { type: "tick", now: NOW + 10 * 60_000 }).pending).toBeNull();
  });
});

describe("an invoked message shows InvokedSkillChip; a context_compacted message shows CompactedDivider", () => {
  const base = {
    organizationId: id(99),
    conversationId: CONV,
    mentions: [],
    status: "sent",
    threadId: null,
    replyCount: 0,
    lastReplyAt: null,
    clientKind: "web",
    editedAt: null,
  };
  const person = Message.parse({
    ...base,
    id: id(40),
    seq: 1,
    authorKind: "user",
    authorId: ANA,
    author: { kind: "user", id: ANA, displayName: "Ana", handle: "ana", avatarUrl: null },
    body: "/brand-voice write the launch note",
    createdAt: new Date(NOW - 60_000).toISOString(),
    invokedSkill: {
      skillId: SKILL_ID,
      name: "brand-voice",
      title: "Brand voice",
      version: "2.1.0",
      state: "used",
      readable: true,
    },
  });
  const compacted = Message.parse({
    ...base,
    id: id(41),
    seq: 2,
    authorKind: "agent",
    authorId: NOVA.id,
    author: { kind: "agent", id: NOVA.id, displayName: "Nova", handle: "nova", avatarUrl: null },
    body: "Context compacted",
    createdAt: new Date(NOW - 30_000).toISOString(),
    systemEvent: "context_compacted",
  });
  const list = (messages: Message[], channel = false) =>
    wrap(
      client(),
      <MessageList
        messages={messages}
        pending={[]}
        me={{ id: ANA, name: "Ana" }}
        typers={[]}
        onRetry={() => {}}
        showThreadSummary={channel}
        {...(channel ? { onOpenThread: () => {} } : {})}
      />,
    );

  it("the person's message shows the chip before the body, which keeps the typed /name", () => {
    const html = list([person]);
    const chip = html.indexOf('data-testid="invoked-skill-chip"');
    const body = html.indexOf("/brand-voice write the launch note");
    expect(chip).toBeGreaterThan(-1);
    expect(body).toBeGreaterThan(chip);
    expect(html).toContain(`href="/skills/${SKILL_ID}"`);
    // Not readable: plain text, no link.
    const unreadable = list([{ ...person, invokedSkill: { ...person.invokedSkill!, readable: false } }]);
    expect(unreadable).toContain('data-testid="invoked-skill-chip"');
    expect(unreadable).not.toContain(`href="/skills/${SKILL_ID}"`);
  });

  it("the chip shows a version only once the viewer's read resolved it; a raw frame's manifest hash never shows (07.27-40)", () => {
    const html = list([person]);
    expect(textOf(html)).toMatch(/Used «\s*Brand voice\s*» · 2\.1\.0/u);
    const hash = "d9".repeat(32);
    const raw = { skillId: SKILL_ID, name: "brand-voice", version: hash, state: "used" as const };
    const pending = list([{ ...person, invokedSkill: raw }]);
    expect(textOf(pending)).toMatch(/Used «\s*brand-voice\s*»/u);
    expect(pending).not.toContain(hash);
    const unreadable = list([{ ...person, invokedSkill: { ...raw, readable: false } }]);
    expect(unreadable).not.toContain(hash);
    // A built-in skill (no store id) keeps its own version.
    const builtin = list([
      {
        ...person,
        invokedSkill: { skillId: null, name: "ocw-help", version: "1.2.0", state: "used", readable: false },
      },
    ]);
    expect(textOf(builtin)).toMatch(/Used «\s*ocw-help\s*» · 1\.2\.0/u);
  });

  it("a raw message.updated keeps the viewer's resolved title and version, or refetches the page to resolve them (07.27-40)", () => {
    const qc = client();
    const page = (m: Message) => ({ messages: [m], hasMore: false });
    const raw = { skillId: SKILL_ID, name: "brand-voice", version: "d9".repeat(32), state: "used" as const };
    // Already resolved: an edit's frame keeps title, label and readable; nothing is refetched.
    qc.setQueryData(chatKeys.messages(CONV), page(person));
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyMessageUpdate(qc, { ...person, body: "edited", invokedSkill: raw });
    const kept = qc.getQueryData<{ messages: Message[] }>(chatKeys.messages(CONV))!.messages[0]!;
    expect(kept.body).toBe("edited");
    expect(kept.invokedSkill).toEqual(person.invokedSkill);
    expect(spy).not.toHaveBeenCalled();
    // Updating the source of a live quote must still refresh the quote itself.
    const draft = chatKeys.quote(CONV, person.id);
    qc.setQueryData(draft, { state: "available", id: person.id });
    applyMessageUpdate(qc, { ...person, body: "updated", invokedSkill: raw });
    expect(qc.getQueryState(draft)?.isInvalidated).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: draft });
    spy.mockClear();
    // First arrival (the turn just stored it): the page is refetched so the REST read resolves it for this viewer.
    const { invokedSkill: _i, ...plain } = person;
    qc.setQueryData(chatKeys.messages(CONV), page(plain as Message));
    applyMessageUpdate(qc, { ...person, invokedSkill: raw });
    expect(spy).toHaveBeenCalledWith({ queryKey: chatKeys.messages(CONV) });
  });

  it("the context_compacted bot line is a divider, never a bubble", () => {
    const html = list([person, compacted]);
    expect(html).toContain('data-testid="compacted-divider"');
    expect(html).not.toContain(`data-message-id="${compacted.id}"`);
    expect(textOf(html)).not.toMatch(/Nova\s.*Context compacted$/);
  });

  it("both render in a channel's list too", () => {
    const html = list([person, compacted], true);
    expect(html).toContain('data-testid="invoked-skill-chip"');
    expect(html).toContain('data-testid="compacted-divider"');
  });
});

describe("the Work Zone composer is unchanged (D-58)", () => {
  it("components/work-zone/composer.tsx imports neither skill-chat-queries nor slash-commands", () => {
    const src = readFileSync(join(__dirname, "../work-zone/composer.tsx"), "utf8");
    expect(src).not.toContain("skill-chat-queries");
    expect(src).not.toContain("slash-commands");
  });

  it("a channel composer (no commands) has no slash menu for '/'", () => {
    expect(composerSlashMatches("/", undefined)).toEqual([]);
    const html = wrap(
      client(),
      <Composer placeholder="Message #general" candidates={[]} onSend={() => {}} />,
    );
    expect(html).not.toContain("slash-menu");
  });
});

// ---------------------------------------------------------------- Task 3: the AI chat Skills switch and `/` (§ 10, § 11.1)

const skillsState = (over: Partial<AiToolState> = {}): AiToolState => ({
  key: "skills",
  label: "Skills",
  enabled: false,
  available: true,
  reason: null,
  skillsCount: 3,
  shared: false,
  ...over,
});

function toolsList(
  skills: { state: AiToolState | null; shared: boolean } | undefined,
  value: AiChatTools = { web: false },
  onChange: (t: AiChatTools) => void = () => {},
) {
  return renderToStaticMarkup(
    <ToolsList
      value={value}
      onChange={onChange}
      webReason={null}
      model={null}
      {...(skills ? { skills } : {})}
    />,
  );
}

/** One row's markup: its label element. */
const rowOf = (html: string, key: string) => {
  const start = html.indexOf(`data-testid="ai-tool-${key}"`);
  return start < 0 ? "" : html.slice(start, html.indexOf("</label>", start));
};

describe("the Skills row is a working switch, off by default, with the shared-chat sentence; its icon is Puzzle (U-30)", () => {
  it("a private chat: enabled, unchecked by default, 'Use your skills (3)'; toggling turns skills on", () => {
    const onChange = vi.fn();
    const html = toolsList({ state: skillsState(), shared: false }, { web: true }, onChange);
    const row = rowOf(html, "skills");
    expect(row).toContain('data-available="true"');
    expect(textOf(row)).toContain("Use your skills (3)");
    const sw = control("ai-tool-skills-switch");
    expect(sw.checked).toBe(false);
    expect(sw.disabled).toBe(false);
    (sw.onCheckedChange as (on: boolean) => void)(true);
    expect(onChange).toHaveBeenCalledWith({ web: true, skills: true });
    toolsList({ state: skillsState(), shared: false }, { web: false, skills: true });
    expect(control("ai-tool-skills-switch").checked).toBe(true);
  });

  it("a shared chat says only company and required skills apply; with none the switch is disabled", () => {
    const shared = toolsList({ state: skillsState({ shared: true }), shared: true });
    expect(shared).toContain('data-testid="ai-tool-skills-shared"');
    expect(textOf(rowOf(shared, "skills"))).toContain(
      "Only company skills and skills required for everyone here",
    );
    expect(control("ai-tool-skills-switch").disabled).toBe(false);
    const none = toolsList({ state: skillsState({ shared: true, skillsCount: 0 }), shared: true });
    expect(textOf(rowOf(none, "skills"))).toContain("No skill applies to everyone here");
    expect(control("ai-tool-skills-switch").disabled).toBe(true);
  });

  it("module off or denied: the existing amber reasons, the switch disabled", () => {
    const off = toolsList({
      state: skillsState({ available: false, reason: "disabled_by_org" }),
      shared: false,
    });
    expect(textOf(rowOf(off, "skills"))).toContain("Turned off by your admin");
    expect(rowOf(off, "skills")).toContain("text-amber-700");
    expect(control("ai-tool-skills-switch").disabled).toBe(true);
    const denied = toolsList({ state: skillsState({ available: false, reason: "denied" }), shared: false });
    expect(textOf(rowOf(denied, "skills"))).toContain("Not allowed for your role");
  });

  it("the row's icon is Puzzle, never the wand", () => {
    const row = rowOf(toolsList({ state: skillsState(), shared: false }), "skills");
    expect(row).toContain("lucide-puzzle");
    expect(row).not.toMatch(/lucide-wand/);
    const src = readFileSync(join(__dirname, "../ai-chat/tools-menu.tsx"), "utf8");
    expect(src).not.toContain("Wand2");
  });

  it("without the prop (an older caller) Skills stays Not available yet; Web, Company knowledge and MCP are unchanged", () => {
    const before = toolsList(undefined);
    expect(textOf(rowOf(before, "skills"))).toContain("Not available yet");
    const after = toolsList({ state: skillsState(), shared: false });
    for (const key of ["web", "companyKnowledge", "mcp"]) expect(rowOf(after, key)).toBe(rowOf(before, key));
  });

  it("the chat's state feeds the menu and the settings sheet alike (the sheet passes the same prop)", () => {
    const chat = { shared: true, tools: [skillsState({ shared: true })] } as unknown as AiChatDetail;
    expect(chatSkillsTool(chat)).toEqual({ state: skillsState({ shared: true }), shared: true });
    expect(chatSkillsTool(null)).toEqual({ state: null, shared: false });
    const sheet = readFileSync(join(__dirname, "../ai-chat/chat-settings-sheet.tsx"), "utf8");
    expect(sheet).toContain("skills={chatSkillsTool(chat)}");
    expect(sheet).toContain("skills: chat.settings.tools.skills === true");
  });
});

describe("AiComposer's `/` shows the Skills group only when on", () => {
  const skills = toSlashSkills({ skills: SKILLS });
  const CHAT = id(50);

  it("Skills on: '/' lists the chat's skills, no Commands and no /compact; choosing inserts '/name '", () => {
    const ctx = aiSlashContext({ chatId: CHAT, skillsOn: true, skills });
    const menu = aiSlashMenu("/", ctx);
    expect(menu.matches.map((m) => m.name)).toEqual(["/brand-voice", "/supplier-emails"]);
    expect(menu.hint).toBe(false);
    expect(aiSlashMenu("/compact", ctx).matches).toEqual([]);
    expect(slashKeyResult({ key: "Enter", draft: "/sup", active: 0, ctx })).toEqual({
      handled: true,
      insert: "/supplier-emails ",
    });
  });

  it("Skills off with skills: only the hint 'Turn on Skills in Tools to use them here.'", () => {
    const menu = aiSlashMenu("/", aiSlashContext({ chatId: CHAT, skillsOn: false, skills }));
    expect(menu).toEqual({ matches: [], hint: true });
    const html = renderToStaticMarkup(
      <SlashCommandMenu
        id="slash-menu"
        matches={menu.matches}
        active={0}
        onPick={() => {}}
        onHover={() => {}}
        skillsOffHint={menu.hint}
      />,
    );
    expect(html).toContain('data-testid="slash-skills-off"');
    expect(textOf(html)).toContain("Turn on Skills in Tools to use them here.");
    expect(html).not.toContain('data-testid="slash-option"');
  });

  it("a new chat without an id shows no Skills group (and asks nothing)", () => {
    expect(aiSlashMenu("/", aiSlashContext({ chatId: null, skillsOn: true, skills }))).toEqual({
      matches: [],
      hint: false,
    });
    expect(aiSlashMenu("/", aiSlashContext({ chatId: null, skillsOn: false, skills })).hint).toBe(false);
  });
});
