import {
  type Agent,
  type ApprovalSummary,
  type BotSkillCandidate,
  BotSkillsView,
  type InboxItem,
  type InboxList,
  type InboxPointer,
  type Notice,
  SessionSkillsView,
  type SkillReviewView,
  type WorkSession,
} from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { kindMeta } from "@/components/agent/approvals/approval-item";
import { itemOpenHref } from "@/components/agent/approvals/approval-item-decision";
import {
  ApprovalsPage,
  SkillReviewHost,
  skillReviewFallback,
} from "@/components/agent/approvals/approvals-page";
import { NoticeRow } from "@/components/agent/notices/notice-row";
import { BotDetailSheet } from "@/components/bots/bot-detail-sheet";
import { SessionFooter } from "@/components/work-zone/session-footer";
import { ApiRequestError, api } from "@/lib/api";
import { inboxKeys } from "@/lib/inbox-queries";
import { botSkillCandidatesQuery, type SkillOfferView, skillSurfaceKeys } from "@/lib/skill-surface-queries";

/**
 * 07.27-35 (D-17, D-18, D-23, D-27, D-46; UI-SPEC § 4.2, § 6.4, § 9, § 12, U-14, U-19, U-24, U-33): the W2 skill
 * components wired into the surfaces that already exist. Rendered to static markup in node (the web project has no
 * DOM); buttons and the review sheet are recorded with their props, so a test runs what pressing them runs and checks
 * the one server call each act makes.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  /** Every button with a test id, by that id: the props of its last render. */
  controls: new Map<string, Record<string, unknown>>(),
  /** Every value a component's `useState` setter received, in order (a static render never re-renders). */
  sets: [] as unknown[],
  /** The props of the last review sheet rendered. */
  sheet: null as Record<string, unknown> | null,
  /** What `useSearchParams` answers (the `?review=` arrival). */
  search: "",
  replace: [] as string[],
  push: [] as string[],
  /** The props of the last bot Skills section and Install dialog rendered. */
  section: null as Record<string, unknown> | null,
  dialog: null as Record<string, unknown> | null,
}));

/** Sheets and dialogs render in place (their portals render nothing in node). */
const inPlace = vi.hoisted(() => async () => {
  const { createElement, Fragment } = await import("react");
  const pass =
    (tag: string) =>
    ({ children, ...p }: Record<string, unknown> & { children?: import("react").ReactNode }) =>
      createElement(tag, { "data-testid": p["data-testid"], class: p.className as string }, children);
  const Root = ({ open, children }: { open: boolean; children: import("react").ReactNode }) =>
    open ? createElement(Fragment, null, children) : null;
  return { pass, Root };
});
vi.mock("@/components/ui/sheet", async () => {
  const { pass, Root } = await inPlace();
  return { Sheet: Root, SheetContent: pass("div"), SheetTitle: pass("h2"), SheetDescription: pass("p") };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { pass, Root } = await inPlace();
  return {
    ...actual,
    Dialog: Root,
    DialogContent: pass("div"),
    DialogHeader: pass("div"),
    DialogBody: pass("div"),
    DialogFooter: pass("div"),
    DialogTitle: pass("h2"),
    DialogDescription: pass("p"),
  };
});
vi.mock("@/components/ui/select", async () => {
  const { createElement } = await import("react");
  return {
    Select: (props: Recorded & { children: import("react").ReactNode }) =>
      createElement("div", { "data-select-value": props.value as string }, props.children),
    SelectTrigger: (props: Recorded) =>
      createElement("button", { type: "button", "data-testid": props["data-testid"] }),
    SelectValue: () => null,
    SelectContent: ({ children }: { children: import("react").ReactNode }) =>
      createElement("div", null, children),
    SelectItem: ({ children, value }: { children: import("react").ReactNode; value: string }) =>
      createElement("div", { "data-item": value }, children),
  };
});
// The bot sheet's other sections have their own tests; here they only mark where they sit.
vi.mock("@/components/bots/capabilities-panel", async () => {
  const { createElement } = await import("react");
  return { CapabilitiesPanel: () => createElement("div", { "data-testid": "capabilities-stub" }) };
});
vi.mock("@/components/bots/work-zone-profile-section", async () => {
  const { createElement } = await import("react");
  return { WorkZoneProfileSection: () => createElement("div", { "data-testid": "work-zone-stub" }) };
});
vi.mock("@/components/bots/agent-messaging-section", async () => {
  const { createElement } = await import("react");
  return { AgentMessagingSection: () => createElement("div", { "data-testid": "messaging-stub" }) };
});
// Plan 24's section and dialog render as built; their props are recorded so a test runs what a pick or a press runs.
vi.mock("@/components/bots/bot-skills-section", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/bots/bot-skills-section")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    BotSkillsSection: (props: Parameters<typeof actual.BotSkillsSection>[0]) => {
      h.section = props as unknown as Recorded;
      return createElement(actual.BotSkillsSection, props);
    },
  };
});
vi.mock("@/components/bots/install-on-bot-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/bots/install-on-bot-dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    InstallOnBotDialog: (props: Parameters<typeof actual.InstallOnBotDialog>[0]) => {
      h.dialog = props as unknown as Recorded;
      return createElement(actual.InstallOnBotDialog, props);
    },
  };
});

// Transparent recorders: a setter still sets and a button still renders exactly as before.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    const [value, set] = actual.useState(init);
    return [
      value,
      (next: unknown) => {
        h.sets.push(next);
        set(next);
      },
    ];
  }) as unknown as typeof actual.useState;
  return { ...actual, default: { ...actual, useState }, useState };
});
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
// Plan 24's sheet has its own tests (skill-review-sheet.test.tsx): here only what the host gives it.
vi.mock("@/components/skills/skill-review-sheet", async () => {
  const { createElement } = await import("react");
  return {
    SkillReviewSheet: (props: Recorded) => {
      h.sheet = props;
      const review = props.review as SkillReviewView | null;
      return createElement("div", {
        "data-testid": "skill-review-sheet",
        "data-state": props.state,
        "data-review": review?.id ?? undefined,
        "data-open": String(props.open),
      });
    },
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => h.push.push(href),
    replace: (href: string) => h.replace.push(href),
    prefetch: () => {},
  }),
  usePathname: () => "/agent/approvals",
  useSearchParams: () => new URLSearchParams(h.search),
}));
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

const NOW = new Date("2026-12-12T12:00:00.000Z").getTime();
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const HASH = "a".repeat(64);
const MANIFEST = "c".repeat(64);
const SKILL = id(1);
const REVIEW = id(2);
const ANA = id(3);

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** The opening tag of the element with this test id. */
const tagOf = (html: string, testId: string) =>
  new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";

const press = (testId: string) => {
  const onClick = h.controls.get(testId)?.onClick as (() => void) | undefined;
  if (!onClick) throw new Error(`no ${testId}`);
  onClick();
};

/** A recorded component's callback prop (throws when the component or the prop was not rendered). */
function propFn<F>(props: Recorded | null, key: string): F {
  const fn = props?.[key];
  if (typeof fn !== "function") throw new Error(`no ${key}`);
  return fn as F;
}

function seedError(qc: QueryClient, queryKey: readonly unknown[], error: Error) {
  qc.getQueryCache()
    .build(qc, { queryKey })
    .setState({ status: "error", error, fetchStatus: "idle", data: undefined });
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  h.controls.clear();
  h.sets.length = 0;
  h.sheet = null;
  h.search = "";
  h.replace.length = 0;
  h.push.length = 0;
  h.section = null;
  h.dialog = null;
  for (const fn of [api.get, api.post, api.patch, api.del]) vi.mocked(fn).mockReset();
  vi.mocked(toast).mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
});

// ---------------------------------------------------------------- query keys

describe("skill surface queries", () => {
  it("every key starts with skills, so plan 33's onSkillsFrame refreshes it", () => {
    const keys = [
      skillSurfaceKeys.offer(SKILL),
      skillSurfaceKeys.review(REVIEW),
      skillSurfaceKeys.reviewOfApproval(id(9)),
      skillSurfaceKeys.reviewFile(SKILL, 1, "SKILL.md"),
      skillSurfaceKeys.reviewDiff(SKILL, 1, 2),
    ];
    for (const key of keys) expect(key[0]).toBe("skills");
    expect(skillSurfaceKeys.all).toEqual(["skills"]);
  });
});

// ---------------------------------------------------------------- the offer on a notice (D-18, § 4.2)

function notice(over: Partial<Notice> = {}): Notice {
  return {
    id: id(50),
    kind: "skill.offered",
    source: "system",
    agentId: null,
    title: "Ana García shared «Supplier emails» with you",
    body: "Drafts supplier follow-ups in our tone.",
    link: { kind: "skill", skillId: SKILL },
    state: "open",
    silent: false,
    snoozedUntil: null,
    seenAt: null,
    doneAt: null,
    createdAt: at(-30),
    ...over,
  };
}

function renderNotice(n: Notice, offer?: SkillOfferView): { html: string; qc: QueryClient } {
  const qc = newClient();
  if (offer) qc.setQueryData(skillSurfaceKeys.offer(SKILL), offer);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ul>
        <NoticeRow notice={n} tab="open" />
      </ul>
    </QueryClientProvider>,
  );
  return { html, qc };
}

const pending: SkillOfferView = { state: "pending", title: "Supplier emails", by: "Ana García" };

describe("a skill.offered notice (D-18, UI-SPEC § 4.2, U-19)", () => {
  it("a skill.offered row shows Install / Reject / View from the per-viewer offer state and calls the offer routes", async () => {
    const { html } = renderNotice(notice(), pending);
    expect(html).toContain('data-testid="notice-offer-actions"');
    const actions = html.slice(html.indexOf('data-testid="notice-offer-actions"'));
    expect(actions).toContain('data-testid="notice-offer-install"');
    expect(actions).toContain('data-testid="notice-offer-reject"');
    expect(tagOf(html, "notice-offer-view")).toContain(`href="/skills/${SKILL}"`);
    // Above the row's link layer, like the body.
    expect(tagOf(html, "notice-offer-actions")).toContain("relative z-10");
    // The body is the description, as plain text; the source line names who shared it.
    expect(html).toContain("Drafts supplier follow-ups in our tone.");
    expect(text(html)).toContain("Ana García · Skills");

    // Install: one call to the offer route, then the notice to Done, then the toast.
    vi.mocked(api.post).mockResolvedValueOnce({ skillId: SKILL, state: "installed" });
    vi.mocked(api.patch).mockResolvedValueOnce(notice({ state: "done", doneAt: at(0) }));
    press("notice-offer-install");
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Installed «Supplier emails». Your agents can use it now."),
    );
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.post).mock.calls[0]?.[0]).toBe(`/api/v1/skill-offers/${SKILL}/install`);
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.patch).mock.calls[0]?.[0]).toBe(`/api/v1/me/notices/${id(50)}`);
    expect(vi.mocked(api.patch).mock.calls[0]?.[1]).toMatchObject({ body: { state: "done" } });
    // The offer's own sentence says what happened: no "Moved to Done" with Undo on top.
    expect(toast).not.toHaveBeenCalledWith("Moved to Done", expect.anything());

    // Reject: the same shape, its own route and sentence.
    renderNotice(notice(), pending);
    vi.mocked(api.post).mockResolvedValueOnce({ skillId: SKILL, state: "rejected" });
    vi.mocked(api.patch).mockResolvedValueOnce(notice({ state: "done", doneAt: at(0) }));
    press("notice-offer-reject");
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith("Rejected. It stays in Shared with me if you change your mind."),
    );
    expect(vi.mocked(api.post).mock.calls[1]?.[0]).toBe(`/api/v1/skill-offers/${SKILL}/reject`);
  });

  it("a failed act is a toast and the row keeps its acts; offline says so", async () => {
    renderNotice(notice(), pending);
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "boom", "boom"));
    press("notice-offer-install");
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Couldn't install the skill. Try again."),
    );
    expect(api.patch).not.toHaveBeenCalled();
    renderNotice(notice(), pending);
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network_error", "x"));
    press("notice-offer-reject");
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("You're offline. Try again when you're back online."),
    );
  });

  it("an offer acted on elsewhere shows what happened; an unshared one says so; none offers the acts", () => {
    const installed = renderNotice(notice(), { ...pending, state: "installed" }).html;
    expect(installed).not.toContain("notice-offer-install");
    expect(text(installed)).toContain("Installed");
    expect(installed).toContain("lucide-circle-check");
    const rejected = renderNotice(notice(), { ...pending, state: "rejected" }).html;
    expect(rejected).not.toContain("notice-offer-reject");
    expect(text(rejected)).toContain("Rejected");
    const unshared = renderNotice(notice(), { state: "unshared", title: null, by: null }).html;
    expect(unshared).not.toContain("notice-offer-install");
    expect(text(unshared)).toContain("No longer shared with you.");
    // While the offer is read, nothing is offered yet (acts only from the viewer's own state).
    const loading = renderNotice(notice()).html;
    expect(loading).not.toContain("notice-offer-install");
  });

  it("only skill.offered gets the acts; every skill kind shows the Puzzle tile", () => {
    const required = renderNotice(
      notice({ kind: "skill.required", title: "«Supplier emails» is now required for you", body: null }),
      pending,
    ).html;
    expect(required).not.toContain("notice-offer-actions");
    const connector = renderNotice(
      notice({
        kind: "connector.proposed",
        title: "Ana proposed mcp.holded.com",
        body: null,
        link: { kind: "connector_proposal", proposalId: id(60) },
      }),
      pending,
    ).html;
    expect(connector).not.toContain("notice-offer-actions");
    expect(connector).toContain('data-source-icon="connector"');
    for (const kind of [
      "skill.offered",
      "skill.required",
      "skill.review_requested",
      "skill.review_decided",
    ] as const) {
      const link =
        kind === "skill.review_requested"
          ? ({ kind: "skill_review", reviewId: REVIEW } as const)
          : ({ kind: "skill", skillId: SKILL } as const);
      const html = renderNotice(notice({ kind, link }), pending).html;
      expect(html, kind).toContain('data-source-icon="skill"');
      expect(html, kind).toContain("lucide-puzzle");
    }
  });
});

// ---------------------------------------------------------------- Approvals rows (D-27, D-46, § 6.4, U-14)

function approval(n: number, over: Partial<ApprovalSummary> = {}): ApprovalSummary {
  return {
    id: id(n),
    kind: "skill.publish",
    mode: "server_apply",
    status: "pending",
    actionHash: HASH,
    requestedBy: { agentId: null, userId: ANA, displayName: "Ana García" },
    createdAt: at(-60),
    expiresAt: at(60 * 24 * 14),
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    resultCode: null,
    viewerCan: ["decide"],
    headline: {
      title: "Publish «Supplier emails» 1.3.0 to Sales",
      context: "Sales",
      requester: "Ana García",
      tags: [],
    },
    ...over,
  };
}

type ApprovalEntry = Extract<InboxItem, { type: "approval" }>;

const publishItem = (): ApprovalEntry => ({
  type: "approval",
  decision: "open",
  pointer: null,
  approval: approval(20),
});

const cardPointer: InboxPointer = {
  conversationId: id(70),
  cardMessageId: id(71),
  route: `/agent/c/${id(70)}?m=${id(71)}`,
  where: { kind: "agent_chat", name: "Nova" },
};

const saveItem = (): ApprovalEntry => ({
  type: "approval",
  decision: "open",
  pointer: cardPointer,
  approval: approval(21, {
    kind: "skill.save",
    requestedBy: { agentId: id(72), userId: ANA, displayName: "Nova" },
    headline: {
      title: "Save «Supplier emails» as your skill",
      context: "From Nova · 3 files",
      requester: "Nova for Ana García",
      tags: [],
      agent: { id: id(72), displayName: "Nova" },
    },
  }),
});

const list = (items: InboxItem[]): InboxList => ({ items, total: items.length, byConversation: {} });

function review(over: Partial<SkillReviewView> = {}): SkillReviewView {
  return {
    id: REVIEW,
    skillId: SKILL,
    title: "Supplier emails",
    name: "supplier-emails",
    version: { seq: 3, version: "1.3.0" },
    kind: "publish",
    target: { kind: "unit", id: id(80), name: "Sales" },
    requestedBy: { id: ANA, name: "Ana García" },
    createdAt: at(-60),
    expiresAt: at(60 * 24 * 14),
    status: "pending",
    selfReview: false,
    mayDecide: true,
    manifestSha: MANIFEST,
    ...over,
  };
}

/** One item's markup: from its article to the next item's (or the end). */
function itemOf(html: string, n: number): string {
  const start = html.indexOf(`data-id="${id(n)}"`);
  const next = html.indexOf('data-testid="approval-item"', start + 1);
  return html.slice(start, next < 0 ? undefined : next);
}

function renderPage(items: InboxItem[], more?: (qc: QueryClient) => void): string {
  const qc = newClient();
  qc.setQueryData(inboxKeys.all, list(items));
  more?.(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ApprovalsPage backHref={null} />
    </QueryClientProvider>,
  );
}

function renderHost(
  props: { reviewId: string | null; item: ApprovalEntry | null },
  seed: (qc: QueryClient) => void,
  spies: { onLeave?: (id: string) => void; announce?: (t: string) => void; onEnd?: () => void } = {},
): string {
  const qc = newClient();
  seed(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <SkillReviewHost
        reviewId={props.reviewId}
        item={props.item}
        onLeave={spies.onLeave ?? (() => {})}
        announce={spies.announce ?? (() => {})}
        onEnd={spies.onEnd ?? (() => {})}
      />
    </QueryClientProvider>,
  );
}

describe("Skill rows in Approvals (D-27, D-46, UI-SPEC § 6.4, U-14)", () => {
  it("kindMeta shows Skill (Puzzle) for skill.save and skill.publish", () => {
    const icon = (kind: string) => {
      const Icon = kindMeta(kind).icon;
      return renderToStaticMarkup(<Icon />);
    };
    for (const kind of ["skill.save", "skill.publish"]) {
      expect(kindMeta(kind).label, kind).toBe("Skill");
      expect(icon(kind), kind).toContain("lucide-puzzle");
    }
    // The others are unchanged.
    expect(kindMeta("memory.profile").label).toBe("Profile");
    expect(icon("memory.profile")).toContain("lucide-id-card");
    expect(kindMeta("connector.add").label).toBe("Connector");
    expect(icon("connector.add")).toContain("lucide-plug");
    expect(kindMeta("something.new").label).toBe("Request");
  });

  it("skill.publish shows Review and opens SkillReviewSheet in place via ?review=; skill.save shows Open", () => {
    const publish = publishItem();
    const save = saveItem();
    const html = renderPage([publish, save]);

    const pub = itemOf(html, 20);
    expect(pub).toContain('data-kind="skill.publish"');
    expect(pub).toMatch(/lucide-puzzle[^>]*>[\s\S]*?Skill</);
    expect(pub.match(/data-testid="approval-item-review"/g)).toHaveLength(1);
    expect(pub).toContain("lucide-gavel");
    for (const absent of ["approval-item-approve", "approval-item-deny", "approval-item-open"]) {
      expect(pub).not.toContain(absent);
    }
    // Nothing is mounted (or asked for) before Review is pressed.
    expect(html).not.toContain('data-testid="skill-review-sheet"');
    expect(api.get).not.toHaveBeenCalled();

    const sav = itemOf(html, 21);
    expect(sav).toMatch(/lucide-puzzle[^>]*>[\s\S]*?Skill</);
    expect(sav.match(/data-testid="approval-item-open"/g)).toHaveLength(1);
    expect(tagOf(sav, "approval-item-open")).toContain(`href="${cardPointer.route}"`);
    // Open is the card's message already: no second "Go to message".
    expect(sav).not.toContain("approval-item-go");
    expect(sav).not.toContain("approval-item-review");
    expect(itemOpenHref(save)).toBe(cardPointer.route);
    expect(itemOpenHref({ ...save, pointer: null })).toBe(`/approvals/${id(21)}`);

    // Press Review: the page holds the row and opens the host on the item (the row stays in the list).
    h.controls.clear();
    renderPage([publish]);
    press("approval-item-review");
    expect(h.sets).toContainEqual({ reviewId: null, item: publish });
    expect(api.post).not.toHaveBeenCalled();
  });

  it("the host opens the sheet on the item's review; Approve posts one decision with the view's manifestSha and the row leaves", async () => {
    const item = publishItem();
    const onLeave = vi.fn();
    const announce = vi.fn();
    const onEnd = vi.fn();
    const html = renderHost(
      { reviewId: null, item },
      (qc) => {
        qc.setQueryData(skillSurfaceKeys.reviewOfApproval(id(20)), { reviewId: REVIEW });
        qc.setQueryData(skillSurfaceKeys.review(REVIEW), review());
      },
      { onLeave, announce, onEnd },
    );
    expect(tagOf(html, "skill-review-sheet")).toContain('data-state="ready"');
    expect(tagOf(html, "skill-review-sheet")).toContain(`data-review="${REVIEW}"`);
    expect(tagOf(html, "skill-review-sheet")).toContain('data-open="true"');

    vi.mocked(api.post).mockResolvedValueOnce(
      review({
        status: "approved",
        mayDecide: false,
        decision: { by: { id: id(5), name: "Lia" }, at: at(0), outcome: "approve", selfReviewed: false },
      }),
    );
    const sheet = h.sheet as { onApprove: (p: { readScripts: boolean }) => void } | null;
    sheet?.onApprove({ readScripts: true });
    await vi.waitFor(() => expect(onLeave).toHaveBeenCalledWith(id(20)));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.post).mock.calls[0]?.[0]).toBe(`/api/v1/skill-reviews/${REVIEW}/decision`);
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({
      body: { outcome: "approve", readScripts: true, manifestSha: MANIFEST },
    });
    expect(announce).toHaveBeenCalledWith("Decided: Publish «Supplier emails» 1.3.0 to Sales");
    expect(toast.success).toHaveBeenCalledWith("Approved. «Supplier emails» 1.3.0 is published to Sales.");
    expect(onEnd).toHaveBeenCalled();
  });

  it("Reject sends the reason with the manifestSha; a stale version re-reads; already decided turns the sheet read-only", async () => {
    const item = publishItem();
    const seed = (qc: QueryClient) => {
      qc.setQueryData(skillSurfaceKeys.reviewOfApproval(id(20)), { reviewId: REVIEW });
      qc.setQueryData(skillSurfaceKeys.review(REVIEW), review());
    };
    renderHost({ reviewId: null, item }, seed);
    vi.mocked(api.post).mockResolvedValueOnce(review({ status: "rejected" }));
    (h.sheet as { onReject: (r: string) => void } | null)?.onReject("Too broad for Sales");
    await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("Rejected. Ana García was told."));
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({
      body: { outcome: "reject", reason: "Too broad for Sales", manifestSha: MANIFEST },
    });

    renderHost({ reviewId: null, item }, seed);
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "skill_review_stale", "x"));
    vi.mocked(api.get).mockResolvedValue(review());
    (h.sheet as { onApprove: (p: { readScripts: boolean }) => void } | null)?.onApprove({
      readScripts: false,
    });
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This version changed after it was sent for review."),
    );
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/skill-reviews/${REVIEW}`, expect.anything()),
    );

    renderHost({ reviewId: null, item }, seed);
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "skill_review_decided", "x"));
    vi.mocked(api.get).mockResolvedValue(
      review({
        status: "approved",
        mayDecide: false,
        decision: {
          by: { id: id(6), name: "Sam Admin" },
          at: at(0),
          outcome: "approve",
          selfReviewed: false,
        },
      }),
    );
    (h.sheet as { onApprove: (p: { readScripts: boolean }) => void } | null)?.onApprove({
      readScripts: false,
    });
    await vi.waitFor(() => expect(h.sets).toContainEqual({ kind: "already", by: "Sam Admin" }));
  });

  it("the sheet reads file bodies from the review's details, never the files route a reviewer may not read (07.27-39)", () => {
    const item = publishItem();
    renderHost({ reviewId: null, item }, (qc) => {
      qc.setQueryData(skillSurfaceKeys.reviewOfApproval(id(20)), { reviewId: REVIEW });
      qc.setQueryData(
        skillSurfaceKeys.review(REVIEW),
        review({
          details: {
            findings: [],
            allowedTools: [],
            hasScripts: true,
            changes: { base: null, added: 1, changed: 0, removed: 0 },
            files: [
              {
                path: "scripts/draft.py",
                kind: "text",
                bytes: 9,
                findings: 1,
                script: true,
                text: "print(1)\n",
              },
            ],
          },
        }),
      );
    });
    const sheet = h.sheet as { fileTexts: Record<string, unknown>; onLoadFile: (p: string) => void } | null;
    expect(sheet?.fileTexts).toEqual({ "scripts/draft.py": { state: "ready", text: "print(1)\n" } });
    sheet?.onLoadFile("scripts/draft.py");
    expect(api.get).not.toHaveBeenCalled();
  });

  it("Rendering ApprovalsPage with ?review=<reviewId> opens the sheet once on arrival, then drops the parameter", () => {
    h.search = `review=${REVIEW}&tab=x`;
    const html = renderPage([publishItem()], (qc) =>
      qc.setQueryData(skillSurfaceKeys.review(REVIEW), review()),
    );
    expect(html.match(/data-testid="skill-review-sheet"/g)).toHaveLength(1);
    expect(tagOf(html, "skill-review-sheet")).toContain(`data-review="${REVIEW}"`);
    // Not an id: nothing opens.
    h.search = "review=not-an-id";
    const bad = renderPage([publishItem()]);
    expect(bad).not.toContain('data-testid="skill-review-sheet"');
  });

  it("a review the API answers 404 for falls back to the item's Open, with no Approve shown (fail closed)", () => {
    const item = publishItem();
    const lookupFailed = renderHost({ reviewId: null, item }, (qc) =>
      seedError(
        qc,
        skillSurfaceKeys.reviewOfApproval(id(20)),
        new ApiRequestError(404, "skill_not_found", "x"),
      ),
    );
    expect(lookupFailed).not.toContain('data-testid="skill-review-sheet"');
    expect(lookupFailed).not.toContain("skill-review-approve");
    const reviewFailed = renderHost({ reviewId: null, item }, (qc) => {
      qc.setQueryData(skillSurfaceKeys.reviewOfApproval(id(20)), { reviewId: REVIEW });
      seedError(qc, skillSurfaceKeys.review(REVIEW), new ApiRequestError(404, "skill_not_found", "x"));
    });
    expect(reviewFailed).not.toContain('data-testid="skill-review-sheet"');
    expect(skillReviewFallback(item, true)).toBe(`/approvals/${id(20)}`);
    expect(skillReviewFallback(item, false)).toBeNull();
    // Arriving by ?review= (no item): the sheet says it couldn't load the review instead.
    expect(skillReviewFallback(null, true)).toBeNull();
    const arrival = renderHost({ reviewId: REVIEW, item: null }, (qc) =>
      seedError(qc, skillSurfaceKeys.review(REVIEW), new ApiRequestError(404, "skill_not_found", "x")),
    );
    expect(tagOf(arrival, "skill-review-sheet")).toContain('data-state="error"');
    expect(api.post).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- a bot's Skills section (D-17, D-22, § 9, U-33)

const BOT = id(100);
const UNIT = id(101);
const BRAND = id(110);
const INVOICE = id(111);
const CANARY = id(112);

function bot(viewerCan: string[], scope: "team" | "personal" = "team"): Agent {
  return {
    id: BOT,
    organizationId: id(102),
    name: "Scout",
    username: "scout",
    avatarUrl: null,
    description: null,
    instructions: "",
    modelProvider: "mock",
    modelId: "mock-1",
    runtime: "openclaw",
    status: "ready",
    statusMessage: null,
    createdBy: null,
    createdAt: at(-60 * 24),
    updatedAt: at(-60 * 24),
    scope,
    ownerUserId: scope === "personal" ? ANA : null,
    unitId: scope === "team" ? UNIT : null,
    unit: null,
    viewerCan,
  } as unknown as Agent;
}

function botView(over: Partial<BotSkillsView> = {}): BotSkillsView {
  return BotSkillsView.parse({
    agentId: BOT,
    personal: false,
    canConfigure: true,
    required: [
      {
        skillId: id(113),
        name: "security-basics",
        title: "Security basics",
        scope: { kind: "company" },
        requiredBy: { kind: "org" },
      },
    ],
    installed: [
      {
        skillId: BRAND,
        name: "brand-voice",
        title: "Brand voice",
        scope: { kind: "company" },
        channel: "stable",
        pinnedVersion: null,
        archived: false,
      },
      {
        skillId: INVOICE,
        name: "invoice-check",
        title: "Invoice check",
        scope: { kind: "team", unitId: UNIT, unitName: "Sales" },
        channel: "candidate",
        pinnedVersion: null,
        archived: false,
      },
    ],
    installedCount: 2,
    ...over,
  });
}

const candidate: BotSkillCandidate = {
  skillId: CANARY,
  name: "canary-team",
  title: "Canary team",
  scope: { kind: "company" },
  owner: { id: ANA, name: "Ana García" },
  canInstall: true,
} as BotSkillCandidate;

function renderSheet(agent: Agent, view: BotSkillsView | null, more?: (qc: QueryClient) => void): string {
  const qc = newClient();
  if (view) qc.setQueryData(skillSurfaceKeys.bot(BOT), view);
  more?.(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <BotDetailSheet agent={agent} onOpenChange={() => {}} />
    </QueryClientProvider>,
  );
}

describe("BotDetailSheet shows BotSkillsSection after Capabilities (D-17, D-22, UI-SPEC § 9)", () => {
  it("a team bot with bot.configure: the Skills section right after Capabilities, each act one call", async () => {
    const html = renderSheet(bot(["bot.read", "bot.configure"]), botView(), (qc) =>
      qc.setQueryData(skillSurfaceKeys.botCandidates(BOT, ""), [candidate]),
    );
    const caps = html.indexOf('data-testid="capabilities-stub"');
    const section = html.indexOf('data-testid="bot-skills-section"');
    expect(caps).toBeGreaterThan(-1);
    expect(section).toBeGreaterThan(caps);
    // The very next section: one heading between them, and it is Skills.
    const between = html.slice(caps, section);
    expect(between.match(/<h3/g)).toHaveLength(1);
    expect(between).toMatch(/>Skills<\/h3>/);
    expect(section).toBeLessThan(html.indexOf('data-testid="work-zone-stub"'));
    expect(html).toContain('data-testid="bot-skills-required"');
    expect(html.match(/data-testid="bot-skill-row"/g)).toHaveLength(2);
    expect(html).toContain('data-testid="bot-skill-channel"');
    expect(html).toContain('aria-label="Remove Brand voice from Scout"');

    // Install a skill… opens the dialog, which shows the server's candidates for the bot.
    press("bot-skills-install");
    expect(h.sets).toContain(true);
    expect(h.dialog?.open).toBe(false);
    expect(h.dialog?.candidates).toEqual([candidate]);
    expect(h.dialog?.agentName).toBe("Scout");
    vi.mocked(api.get).mockResolvedValueOnce([candidate]);
    await newClient().fetchQuery(botSkillCandidatesQuery(BOT, "canary"));
    expect(api.get).toHaveBeenCalledWith(
      `/api/v1/agents/${BOT}/skills/candidates?q=canary`,
      expect.anything(),
    );

    vi.mocked(api.post).mockResolvedValueOnce({});
    propFn<(skillId: string) => void>(h.dialog, "onInstall")(CANARY);
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Installed «Canary team» on Scout."));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.post).mock.calls[0]?.[0]).toBe(`/api/v1/agents/${BOT}/skills`);
    expect(vi.mocked(api.post).mock.calls[0]?.[1]).toMatchObject({ body: { skillId: CANARY } });

    // The version Select: one PATCH; Remove: one DELETE.
    const onChannel = h.section?.onChannel as (skillId: string, choice: "stable" | "candidate") => void;
    vi.mocked(api.patch).mockResolvedValueOnce({});
    onChannel(INVOICE, "stable");
    await vi.waitFor(() => expect(api.patch).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.patch).mock.calls[0]?.[0]).toBe(`/api/v1/agents/${BOT}/skills/${INVOICE}`);
    expect(vi.mocked(api.patch).mock.calls[0]?.[1]).toMatchObject({
      body: { channel: "stable", pinnedVersionId: null },
    });
    vi.mocked(api.del).mockResolvedValueOnce(undefined);
    propFn<(skillId: string) => void>(h.section, "onRemove")(BRAND);
    await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("Removed «Brand voice» from Scout."));
    expect(vi.mocked(api.del).mock.calls[0]?.[0]).toBe(`/api/v1/agents/${BOT}/skills/${BRAND}`);
  });

  it("a reader without bot.configure sees the lists without Install, Remove or Select", () => {
    const html = renderSheet(bot(["bot.read"]), botView({ canConfigure: false }));
    expect(html).toContain('data-testid="bot-skills-section"');
    expect(html.match(/data-testid="bot-skill-row"/g)).toHaveLength(2);
    for (const absent of ['data-testid="bot-skills-install"', "bot-skill-channel", 'aria-label="Remove']) {
      expect(html).not.toContain(absent);
    }
    expect(h.dialog).toBeNull();
    // Fail closed: the sheet's own check wins over a view that says otherwise.
    const stale = renderSheet(bot(["bot.read"]), botView({ canConfigure: true }));
    expect(stale).not.toContain('data-testid="bot-skills-install"');
    expect(stale).not.toContain("bot-skill-channel");
  });

  it("a personal agent shows the pointer line to Skills, never a list", () => {
    const html = renderSheet(
      bot(["bot.read", "bot.configure"], "personal"),
      botView({
        personal: true,
        inUse: 3,
        canConfigure: false,
        required: [],
        installed: [],
        installedCount: 0,
      }),
    );
    expect(html).toContain('data-testid="bot-skills-personal"');
    expect(html).toContain('href="/skills"');
    expect(text(html)).toContain("Scout uses your skills: 3 in use.");
    expect(html).not.toContain("bot-skill-row");
  });
});

// ---------------------------------------------------------------- the Work Zone footer chip (D-23, D-24, § 12, U-24)

const SESSION = id(120);

function workSession(): WorkSession {
  return {
    id: SESSION,
    deviceId: id(121),
    worktree: true,
    deviceName: "Ana's Mac",
    deviceOnline: true,
    runtime: "claude-code",
    diffStat: { files: 2, additions: 10, deletions: 3 },
    branch: "feat/x",
    browser: { status: "off_device", live: false },
  } as unknown as WorkSession;
}

function sessionView(over: Partial<SessionSkillsView> = {}): SessionSkillsView {
  return SessionSkillsView.parse({
    state: "loaded",
    skills: [
      { id: BRAND, title: "Brand voice", scope: "org", version: "v2", required: false },
      { id: INVOICE, title: "Invoice check", scope: "unit", version: "v1", required: true },
    ],
    hidden: 0,
    shared: false,
    deviceOwner: true,
    ...over,
  });
}

function renderFooter(view: SessionSkillsView | null): string {
  const qc = newClient();
  if (view) qc.setQueryData(skillSurfaceKeys.session(SESSION), view);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <SessionFooter session={workSession()} />
    </QueryClientProvider>,
  );
}

describe("SessionFooter shows SkillsChip after the browser chip (D-23, D-24, UI-SPEC § 12)", () => {
  it("two loaded skills: the chip right after the browser chip reads 2 skills", () => {
    const html = renderFooter(sessionView());
    const browser = html.indexOf('data-testid="browser-status-chip"');
    const chip = html.indexOf('data-testid="session-skills-chip"');
    expect(browser).toBeGreaterThan(-1);
    expect(chip).toBeGreaterThan(browser);
    expect(tagOf(html, "session-skills-chip")).toContain('data-state="loaded"');
    expect(text(html.slice(html.indexOf(">", chip) + 1))).toMatch(/^2 skills/);
    // Checkout, Browser, Skills, diff totals. The host and branch belong to the session header.
    const checkout = html.indexOf("Worktree");
    expect(checkout).toBeGreaterThan(-1);
    expect(checkout).toBeLessThan(browser);
    expect(html.indexOf('data-testid="footer-diffstat"')).toBeGreaterThan(chip);
    expect(html).not.toContain("Ana&#x27;s Mac");
    expect(html).not.toContain("feat/x");
  });

  it("an older runtime reads Skills off; none, or not loaded yet, shows no chip", () => {
    const off = renderFooter(sessionView({ state: "runtime_too_old", skills: [] }));
    expect(tagOf(off, "session-skills-chip")).toContain('data-state="off"');
    expect(text(off)).toContain("Skills off");
    const none = renderFooter(sessionView({ state: "none", skills: [] }));
    expect(none).not.toContain("session-skills-chip");
    const loading = renderFooter(null);
    expect(loading).not.toContain("session-skills-chip");
    expect(loading).toContain('data-testid="footer-diffstat"');
    expect(api.get).not.toHaveBeenCalled();
  });
});
