import { type AgentCard, SkillDraftCardView } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { cardKeys, keepViewerView, PER_VIEWER_CARD_KINDS } from "@/lib/card-queries";
import { queryKeys } from "@/lib/queries";
import { skillDraftDiffFiles } from "@/lib/skill-chat-queries";
import { AgentCardView } from "./agent-card";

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
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: h.push, replace: vi.fn(), prefetch: vi.fn(), back: vi.fn() }),
  usePathname: () => "/agents",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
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
    .replace(/<!-- -->/g, "")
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
