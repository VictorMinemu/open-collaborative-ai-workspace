import type { AgentCard, AgentCardProfileView, MemberList, MemoryScopeList } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "@/lib/api";
import { memoryKeys } from "@/lib/memory-queries";
import { queryKeys } from "@/lib/queries";
import {
  ProfileCard,
  ProfileCardView,
  type ProfileCardViewProps,
  profileExpiresIn,
  profilePillOf,
  withProfileLocal,
} from "./profile-card";

/**
 * 07.26-18 (D-06, D-07, D-09, D-61, UI-SPEC § 2.1–2.3): the profile card's body, rendered to static markup in node.
 * Buttons are recorded with their props by test id so a test runs what pressing one runs, against a real query client
 * and a mocked `@/lib/api`; the Edit dialog is recorded too (its own tests are text-file-adapter.test.ts'). Focus moves
 * and real presses are the W4 specs' (plan 35).
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  dialog: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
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
vi.mock("./profile-edit-dialog", () => ({
  ProfileEditDialog: (props: Recorded) => {
    h.dialog.push(props);
    return null;
  },
}));

const NOW = new Date("2026-12-11T10:00:00.000Z").getTime();
const DAY = 86_400_000;
const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const ANA = id(1);
const MIA = id(2);
const NOVA = id(3);
const MESSAGE_ID = id(4);
const APPROVAL_ID = id(5);
const SCOPE_ID = id(6);
const HASH = `sha256:${"a".repeat(64)}`;
const OFFLINE = "You're offline. Try again when you're back online.";

const SEVEN = {
  whoYouAre: "Ana García, sales lead for Iberia.",
  whatYouDo: "Runs the Q1 pipeline review.",
  toolsYouUse: "HubSpot, Google Sheets.",
  howToTalkToYou: "Short and direct.",
  onMyOwn: "Draft replies.",
  alwaysAskFirst: "Before sending anything.",
  goals: "Close Q1 above target.",
};

/** Phase 33 (D-03): the seven older sections plus the three new ones. */
const TEN = {
  ...SEVEN,
  people: "Mia runs finance; Leo owns the CRM.",
  howYouWrite: "Short lines, no greetings.",
  whenToReachYou: "Mornings, never on weekends.",
};

function profile(over: Partial<AgentCardProfileView> = {}): AgentCardProfileView {
  return {
    sections: SEVEN,
    agentName: null,
    state: "pending",
    tainted: false,
    baseVersion: null,
    expiresAt: new Date(NOW + 14 * DAY).toISOString(),
    ...over,
  };
}

function card(view: AgentCardProfileView): AgentCard {
  return {
    kind: "profile",
    title: "This is what I understood",
    fields: [],
    status: "pending",
    actions: [],
    version: 1,
    decision: null,
    updatedAt: new Date(NOW).toISOString(),
    platformOwned: true,
    approval: {
      id: APPROVAL_ID,
      actionHash: HASH,
      status: "pending",
      requestedForUserId: ANA,
      warnings: [],
      kind: "memory.profile",
    },
    profile: view,
  } as AgentCard;
}

const MEMBERS = {
  members: [
    { userId: ANA, displayName: "Ana García" },
    { userId: MIA, displayName: "Mia Chen" },
  ],
} as unknown as MemberList;

const SCOPES: MemoryScopeList = {
  scopes: [
    {
      id: SCOPE_ID,
      kind: "personal",
      label: "Ana with Nova",
      agentId: NOVA,
      unitId: null,
      unitKind: null,
      viewerCan: ["read", "write"],
    },
  ],
};

function client(me = ANA): QueryClient {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  qc.setQueryData(queryKeys.me, { user: { id: me }, organization: { id: id(99) } });
  qc.setQueryData(queryKeys.members, MEMBERS);
  qc.setQueryData(memoryKeys.scopes, SCOPES);
  return qc;
}

const wrap = (qc: QueryClient, node: ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);

function renderCard(view: AgentCardProfileView, { me = ANA, agentName = "Nova", qc = client(me) } = {}) {
  const html = wrap(
    qc,
    <ProfileCard
      messageId={MESSAGE_ID}
      card={card(view)}
      view={view}
      agent={{ id: NOVA, name: agentName }}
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

/** The visible text of the markup (tags dropped, entities read). */
const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

/** One test id's element, from its opening tag to the end of its markup. */
const elementOf = (html: string, testId: string, close: string) => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(close, start) + close.length);
};

const NOOP = () => {};
function viewProps(over: Partial<ProfileCardViewProps> = {}): ProfileCardViewProps {
  return {
    view: profile(),
    agentName: "Nova",
    ownerName: "Ana García",
    isOwner: true,
    busy: null,
    already: false,
    renameChecked: true,
    openHref: null,
    now: NOW,
    onSave: NOOP,
    onEdit: NOOP,
    onNotNow: NOOP,
    onRename: NOOP,
    ...over,
  };
}
const pure = (over: Partial<ProfileCardViewProps> = {}) =>
  renderToStaticMarkup(<ProfileCardView {...viewProps(over)} />);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  h.controls.clear();
  h.dialog.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(toast).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.success).mockReset();
  for (const fn of [api.get, api.post, api.patch]) vi.mocked(fn).mockReset();
});

// ---------------------------------------------------------------- pending (§ 2.1)

describe("ProfileCard: pending, for the owner", () => {
  it("pending renders the ten sections in order through UntrustedText, rename row only when agentName differs, Save one tap", () => {
    const { html } = renderCard(profile({ sections: TEN }));
    const body = html.slice(0, html.indexOf(">"));
    expect(body).toContain('data-testid="profile-card"');
    expect(body).toContain('data-state="pending"');
    const sections = elementOf(html, "profile-card-sections", "</dl>");
    const dts = [...sections.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1]);
    expect(dts).toEqual([
      "Who you are",
      "What you do",
      "People you work with",
      "Tools you use",
      "Goals",
      "How to talk to you",
      "How you write",
      "What I may do on my own",
      "What I always ask first",
      "When I reach out",
    ]);
    // Every value through UntrustedText (its pre-wrap text span), never Markdown.
    expect(sections.match(/whitespace-pre-wrap/g)?.length).toBe(10);
    expect(sections).toContain("Ana García, sales lead for Iberia.");
    expect(sections).toContain("Mia runs finance; Leo owns the CRM.");
    expect(sections).toContain("Short lines, no greetings.");
    expect(sections).toContain("Mornings, never on weekends.");
    // No rename row while the proposed name is the current one (or none).
    expect(html).not.toContain('data-testid="profile-card-rename"');
    const { html: same } = renderCard(profile({ agentName: "Nova" }));
    expect(same).not.toContain('data-testid="profile-card-rename"');
    expect(textOf(html)).toContain(
      "Saved only for you. Nova reads it in your chats with it. Expires in 14 days.",
    );
    // DOM order below 640: Save, Edit, Not now; each full width on phones and 44 px below 1024.
    const save = html.indexOf('data-testid="profile-card-save"');
    const edit = html.indexOf('data-testid="profile-card-edit"');
    const notNow = html.indexOf('data-testid="profile-card-not-now"');
    expect(save).toBeGreaterThan(0);
    expect(save).toBeLessThan(edit);
    expect(edit).toBeLessThan(notNow);
    for (const t of ["profile-card-save", "profile-card-edit", "profile-card-not-now"]) {
      const cls = String(control(t).className);
      expect(cls).toContain("max-sm:w-full");
      expect(cls).toContain("max-lg:h-11");
    }
    expect(control("profile-card-save").disabled).toBe(false);
    expect(textOf(elementOf(html, "profile-card-save", "</button>"))).toBe("Save");
  });

  it("an older seven-section profile renders those seven in the new order and nothing else", () => {
    const { html } = renderCard(profile());
    const sections = elementOf(html, "profile-card-sections", "</dl>");
    expect([...sections.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1])).toEqual([
      "Who you are",
      "What you do",
      "Tools you use",
      "Goals",
      "How to talk to you",
      "What I may do on my own",
      "What I always ask first",
    ]);
    expect(sections.match(/whitespace-pre-wrap/g)?.length).toBe(7);
  });

  it("absent sections are skipped; a section's Markdown and HTML render as literal text", () => {
    const { html } = renderCard(profile({ sections: { whoYouAre: "**bold** <img src=x>", goals: "Win." } }));
    const sections = elementOf(html, "profile-card-sections", "</dl>");
    expect([...sections.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1])).toEqual([
      "Who you are",
      "Goals",
    ]);
    expect(sections).not.toContain("<strong");
    expect(sections).not.toContain("<img");
    expect(sections).toContain("**bold** &lt;img src=x&gt;");
  });

  it("a different proposed name shows the rename row, checked by default", () => {
    const { html } = renderCard(profile({ agentName: "Lúa" }));
    const row = elementOf(html, "profile-card-rename", "</div>");
    expect(textOf(row)).toContain("Name for me");
    expect(textOf(row)).toContain("Lúa");
    const label = html.slice(html.indexOf('data-testid="profile-card-rename"'));
    expect(textOf(label.slice(0, label.indexOf("</label>")))).toContain("Rename me to «Lúa» when you save");
    expect(label).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
    expect(label).toMatch(/<input[^>]*class="[^"]*size-4[^"]*accent-primary/);
  });

  it("the footer line counts hours within the last day", () => {
    const { html } = renderCard(profile({ expiresAt: new Date(NOW + 5 * 3_600_000).toISOString() }));
    expect(textOf(html)).toContain("Expires in 5 h.");
    expect(profileExpiresIn(new Date(NOW + DAY).toISOString(), NOW)).toBe("Expires in 24 h");
    expect(profileExpiresIn(new Date(NOW + 2 * DAY).toISOString(), NOW)).toBe("Expires in 2 days");
    expect(profileExpiresIn(new Date(NOW + 10 * 60_000).toISOString(), NOW)).toBe("Expires in 1 h");
  });

  it("Tainted: the outside-content warning", () => {
    const { html } = renderCard(profile({ tainted: true }));
    expect(textOf(elementOf(html, "profile-card-outside", "</p>"))).toContain(
      "Nova wrote this after reading outside content. Check every line before you save.",
    );
    expect(renderCard(profile()).html).not.toContain("profile-card-outside");
  });

  it("Tainted (WR-02): a tall card shows every line unclamped, and Save and Edit wait for the explicit read-all box", () => {
    const tall = (key: string) =>
      Array.from({ length: 12 }, (_, i) => `${key} line ${i + 1} of what I read.`).join("\n");
    const sections = Object.fromEntries(Object.keys(TEN).map((key) => [key, tall(key)]));
    const tainted = profile({ tainted: true, sections: sections as typeof TEN });
    const before = pure({ view: tainted });
    expect(before).not.toContain("line-clamp");
    expect(textOf(before)).toContain("onMyOwn line 12 of what I read.");
    expect(textOf(before)).not.toContain("Show more");
    expect(control("profile-card-save").disabled).toBe(true);
    expect(control("profile-card-edit").disabled).toBe(true);
    // The box and the outside-content warning sit next to Save.
    const gate = elementOf(before, "profile-card-read-gate", "</div>");
    expect(textOf(gate)).toContain("Nova wrote this after reading outside content.");
    expect(textOf(gate)).toContain("I've read every line of this profile");
    expect(gate).toContain('type="checkbox"');
    expect(gate).not.toContain("checked");
    expect(control("profile-card-save")["aria-describedby"]).toBe(/id="([^"]+)"/u.exec(gate)?.[1]);

    h.controls.clear();
    const after = pure({ view: tainted, readAll: true });
    expect(control("profile-card-save").disabled).toBe(false);
    expect(control("profile-card-edit").disabled).toBe(false);
    expect(elementOf(after, "profile-card-read-gate", "</div>")).toContain("checked");
  });

  it("Tainted (WR-02): hidden characters are revealed in the sections and the name, and block one-tap Save", () => {
    const tainted = profile({
      tainted: true,
      agentName: "Lúa\u200B",
      sections: { ...TEN, onMyOwn: "Send mail\u202E for me." },
    });
    const html = pure({ view: tainted, readAll: true });
    expect(html).not.toContain("\u202E");
    expect(html).not.toContain("\u200B");
    expect(html).toContain("U+202E");
    expect(html).toContain("U+200B");
    expect(control("profile-card-save").disabled).toBe(true);
    const strip = elementOf(html, "profile-card-invisible", "</div>");
    expect(strip).toContain('role="alert"');
    expect(textOf(strip)).toContain("hidden characters");
    expect(control("profile-card-save")["aria-describedby"]).toBe(/id="([^"]+)"/u.exec(strip)?.[1]);
    // Edit stays the way out once the box is ticked.
    expect(control("profile-card-edit").disabled).toBe(false);
  });

  it("Untainted (WR-02): sections keep the 4-line clamp, no read-all box, Save is one tap", () => {
    const html = pure({ view: profile() });
    expect(html).toContain("line-clamp");
    expect(html).not.toContain("profile-card-read-gate");
    expect(control("profile-card-save").disabled).toBe(false);
    expect(control("profile-card-edit").disabled).toBe(false);
  });

  it("the wired card starts a tainted proposal with Save disabled and hands the dialog the taint", () => {
    renderCard(profile({ tainted: true }));
    expect(control("profile-card-save").disabled).toBe(true);
    expect((h.dialog.at(-1)?.view as AgentCardProfileView | undefined)?.tainted).toBe(true);
    h.controls.clear();
    renderCard(profile());
    expect(control("profile-card-save").disabled).toBe(false);
    expect((h.dialog.at(-1)?.view as AgentCardProfileView | undefined)?.tainted).toBe(false);
  });
});

describe("ProfileCard: a name with hidden characters (WR-02)", () => {
  it("a name saved from Edit with hidden characters is never applied; the profile still saved", async () => {
    vi.mocked(api.get).mockResolvedValue(card(profile({ state: "saved" })));
    renderCard(profile({ tainted: true }));
    const onSaved = h.dialog.at(-1)?.onSaved as (saved: unknown) => void;
    onSaved({ result: { scopeId: SCOPE_ID, path: "PROFILE.md", version: 1 }, name: "Lúa\u202E" });
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Profile saved. The name had hidden characters, so I kept mine.",
      ),
    );
    expect(api.patch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- Save, rename, Not now (§ 2.2)

describe("ProfileCard: Save and Not now", () => {
  it("Save posts the view's base version, then renames after the save resolved and toasts the new name", async () => {
    vi.mocked(api.post).mockResolvedValue({ scopeId: SCOPE_ID, path: "PROFILE.md", version: 3 });
    vi.mocked(api.patch).mockResolvedValue({
      id: NOVA,
      name: "Lúa",
      scope: "personal",
      updatedAt: new Date(NOW).toISOString(),
    });
    vi.mocked(api.get).mockResolvedValue(card(profile({ state: "saved" })));
    renderCard(profile({ agentName: "Lúa", baseVersion: 2 }));
    press("profile-card-save");
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Profile saved. I'm now called Lúa."));
    const [path, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(path).toBe(`/api/v1/memory/profile-proposals/${APPROVAL_ID}/save`);
    expect(opts.body).toEqual({ baseVersion: 2 });
    const [patchPath, patchOpts] = vi.mocked(api.patch).mock.calls[0] as unknown as [
      string,
      { body: unknown },
    ];
    expect(patchPath).toBe(`/api/v1/agents/${NOVA}`);
    expect(patchOpts.body).toEqual({ name: "Lúa" });
    // Never before the save resolved.
    const postAt = vi.mocked(api.post).mock.invocationCallOrder[0] ?? 0;
    const patchAt = vi.mocked(api.patch).mock.invocationCallOrder[0] ?? 0;
    expect(patchAt).toBeGreaterThan(postAt);
  });

  it("without a different name (or with the box unchecked) Save does not rename and toasts Profile saved.", async () => {
    vi.mocked(api.post).mockResolvedValue({ scopeId: SCOPE_ID, path: "PROFILE.md", version: 1 });
    vi.mocked(api.get).mockResolvedValue(card(profile({ state: "saved" })));
    renderCard(profile());
    press("profile-card-save");
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Profile saved."));
    const [, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(opts.body).toEqual({ baseVersion: null });
    expect(api.patch).not.toHaveBeenCalled();
  });

  it("on the onboarding stage Save shows no toast: the stage's completion says it (35-18)", async () => {
    vi.mocked(api.post).mockResolvedValue({ scopeId: SCOPE_ID, path: "PROFILE.md", version: 1 });
    vi.mocked(api.get).mockResolvedValue(card(profile({ state: "saved" })));
    vi.stubGlobal("document", {
      querySelector: (selector: string) => (selector === '[data-testid="onboarding-stage"]' ? {} : null),
    });
    try {
      renderCard(profile());
      press("profile-card-save");
      await vi.waitFor(() => expect(api.get).toHaveBeenCalled());
      await vi.waitFor(() => expect(vi.mocked(api.post)).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(toast.success).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a failed rename after a saved profile toasts Profile saved. and leaves the name", async () => {
    vi.mocked(api.post).mockResolvedValue({ scopeId: SCOPE_ID, path: "PROFILE.md", version: 1 });
    vi.mocked(api.patch).mockRejectedValue(new ApiRequestError(409, "agent_name_taken", "Taken"));
    vi.mocked(api.get).mockResolvedValue(card(profile({ state: "saved" })));
    renderCard(profile({ agentName: "Lúa" }));
    press("profile-card-save");
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Profile saved."));
    expect(api.patch).toHaveBeenCalledTimes(1);
  });

  it("a failed save never renames: already decided, offline, anything else", async () => {
    vi.mocked(api.get).mockResolvedValue(card(profile({ state: "saved" })));
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "already_decided", "Done"));
    renderCard(profile({ agentName: "Lúa" }));
    press("profile-card-save");
    // Already decided: the card says it (no toast) and reads the server's state again.
    await vi.waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(`/api/v1/cards/${MESSAGE_ID}`, expect.anything()),
    );
    expect(toast.error).not.toHaveBeenCalled();

    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(0, "network", "Failed to fetch"));
    press("profile-card-save");
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE));

    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(500, "internal", "Boom"));
    press("profile-card-save");
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Couldn't save your profile. Try again."),
    );
    expect(api.patch).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a save refused for its content or answered stale hands the frame what it learned (onLocal)", async () => {
    vi.mocked(api.get).mockResolvedValue(card(profile()));
    const onLocal = vi.fn();
    const qc = client(ANA);
    wrap(
      qc,
      <ProfileCard
        messageId={MESSAGE_ID}
        card={card(profile())}
        view={profile()}
        agent={{ id: NOVA, name: "Nova" }}
        local={null}
        onLocal={onLocal}
      />,
    );
    vi.mocked(api.post).mockRejectedValueOnce(
      new ApiRequestError(422, "profile_too_large", "Too big", { bytes: 5_600 }),
    );
    press("profile-card-save");
    await vi.waitFor(() => expect(onLocal).toHaveBeenCalledWith({ refusal: { kind: "size", bytes: 5_600 } }));
    vi.mocked(api.post).mockRejectedValueOnce(new ApiRequestError(409, "memory_version_conflict", "Changed"));
    press("profile-card-save");
    await vi.waitFor(() => expect(onLocal).toHaveBeenCalledWith({ stale: true }));
  });

  it("Not now posts the card decision denied with the action hash, and no toast", async () => {
    vi.mocked(api.post).mockResolvedValue(card(profile({ state: "not_saved" })));
    vi.mocked(api.get).mockResolvedValue(card(profile({ state: "not_saved" })));
    renderCard(profile());
    press("profile-card-not-now");
    await vi.waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const [path, opts] = vi.mocked(api.post).mock.calls[0] as unknown as [string, { body: unknown }];
    expect(path).toBe(`/api/v1/cards/${MESSAGE_ID}/decision`);
    expect(opts.body).toEqual({ outcome: "denied", actionHash: HASH });
    await vi.waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(toast).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("while saving, all three are disabled and Save reads Saving…", () => {
    const html = pure({ busy: "save" });
    expect(textOf(elementOf(html, "profile-card-save", "</button>"))).toBe("Saving…");
    for (const t of ["profile-card-save", "profile-card-edit", "profile-card-not-now"]) {
      expect(elementOf(html, t, ">")).toContain("disabled");
    }
  });

  it("Already decided replaces the footer", () => {
    const html = pure({ already: true });
    expect(textOf(html)).toContain("Already decided");
    expect(html).not.toContain("profile-card-save");
  });
});

// ---------------------------------------------------------------- refusals and stale (§ 2.3)

describe("ProfileCard: refusals and stale", () => {
  it("secret / size refusals disable Save with the sentence", () => {
    const { html } = renderCard(
      profile({ state: "blocked", refusal: { kind: "secret", section: "toolsYouUse", lines: [2] } }),
    );
    expect(html.slice(0, html.indexOf(">"))).toContain('data-state="blocked"');
    const strip = elementOf(html, "profile-card-secret", "</div>");
    expect(strip).toContain('role="alert"');
    expect(textOf(strip)).toContain(
      "This looks like a secret in “Tools you use”. Remove it with Edit, then save.",
    );
    const save = control("profile-card-save");
    expect(save.disabled).toBe(true);
    const stripId = /id="([^"]+)"/.exec(strip)?.[1];
    expect(stripId).toBeTruthy();
    expect(save["aria-describedby"]).toBe(stripId);
    expect(control("profile-card-edit").disabled).toBe(false);

    const { html: big } = renderCard(profile({ state: "blocked", refusal: { kind: "size", bytes: 6_500 } }));
    expect(textOf(elementOf(big, "profile-card-size", "</div>"))).toContain(
      "This profile is 6.3 KB, over the 6 KB limit. Shorten it with Edit, then save.",
    );
    expect(control("profile-card-save").disabled).toBe(true);
  });

  it("stale hides Save and opens Edit in the conflict view", () => {
    const { html } = renderCard(profile({ state: "stale" }));
    expect(html.slice(0, html.indexOf(">"))).toContain('data-state="stale"');
    expect(textOf(elementOf(html, "profile-card-stale", "</p>"))).toContain(
      "Your profile changed since Nova wrote this. Edit to choose what to keep.",
    );
    expect(html).not.toContain('data-testid="profile-card-save"');
    expect(control("profile-card-edit").disabled).toBe(false);
    // The dialog is mounted closed, set to open straight in the conflict view.
    const dialog = h.dialog.at(-1);
    expect(dialog?.open).toBe(false);
    expect(dialog?.startInConflict).toBe(true);
    expect(dialog?.approvalId).toBe(APPROVAL_ID);
    const onEdit = vi.fn();
    pure({ view: profile({ state: "stale" }), onEdit });
    (control("profile-card-edit").onClick as () => void)();
    expect(onEdit).toHaveBeenCalledTimes(1);
    renderCard(profile());
    expect(h.dialog.at(-1)?.startInConflict).toBe(false);
  });
});

// ---------------------------------------------------------------- decided (§ 2.2, § 2.3)

describe("ProfileCard: decided states", () => {
  const decided = (edited: boolean) => ({
    by: "Ana García",
    at: new Date(NOW - 60_000).toISOString(),
    edited,
  });

  it("saved shows Open in Docs", () => {
    const { html } = renderCard(profile({ state: "saved", decided: decided(false) }));
    expect(html.slice(0, html.indexOf(">"))).toContain('data-state="saved"');
    expect(textOf(html)).toMatch(/Saved by you · /);
    expect(textOf(html)).not.toContain("with changes");
    const open = elementOf(html, "profile-card-open", "</a>");
    expect(open).toContain(`href="/agent/${NOVA}/files/memory/${SCOPE_ID}/PROFILE.md"`);
    expect(textOf(open)).toContain("Open in Docs");
    expect(html).not.toContain("profile-card-save");
    const { html: edited } = renderCard(profile({ state: "saved", decided: decided(true) }));
    expect(textOf(edited)).toMatch(/Saved by you with changes · /);
  });

  it("not saved and expired: their lines and no buttons", () => {
    const { html } = renderCard(profile({ state: "not_saved" }));
    expect(html.slice(0, html.indexOf(">"))).toContain('data-state="not-saved"');
    expect(textOf(html)).toContain("Not saved. Type /profile to go through it again.");
    expect(html).not.toContain("profile-card-save");
    const { html: expired } = renderCard(profile({ state: "expired" }));
    expect(textOf(expired)).toContain("Not saved in time. Type /profile to go through it again.");
    for (const t of ["profile-card-save", "profile-card-edit", "profile-card-not-now", "profile-card-open"]) {
      expect(expired).not.toContain(t);
    }
    // A pending card past its expiry reads expired before the server's job marks it.
    const { html: late } = renderCard(profile({ expiresAt: new Date(NOW - 1_000).toISOString() }));
    expect(late.slice(0, late.indexOf(">"))).toContain('data-state="expired"');
    expect(late).not.toContain("profile-card-save");
  });
});

// ---------------------------------------------------------------- another reader (§ 2.1 Others)

describe("ProfileCard: another reader", () => {
  it("another reader sees no buttons", () => {
    const { html } = renderCard(profile({ agentName: "Lúa" }), { me: MIA });
    for (const t of [
      "profile-card-save",
      "profile-card-edit",
      "profile-card-not-now",
      "profile-card-rename",
    ]) {
      expect(html).not.toContain(t);
    }
    expect(textOf(html)).toContain("Only Ana García can save this profile.");
    expect(textOf(html)).not.toContain("Saved only for you.");
  });
});

// ---------------------------------------------------------------- the frame's pill (plan 32)

describe("profilePillOf", () => {
  it("maps every state to its word and tone", () => {
    expect(profilePillOf(profile(), true, NOW)).toEqual({ status: "pending", label: "Waiting for you" });
    expect(profilePillOf(profile(), false, NOW)).toEqual({ status: "pending", label: "Waiting" });
    expect(profilePillOf(profile({ state: "saved" }), true, NOW)).toEqual({
      status: "succeeded",
      label: "Saved",
    });
    expect(profilePillOf(profile({ state: "not_saved" }), true, NOW)).toEqual({
      status: "cancelled",
      label: "Not saved",
    });
    expect(profilePillOf(profile({ state: "expired" }), true, NOW)).toEqual({
      status: "info",
      label: "Expired",
    });
    expect(profilePillOf(profile({ state: "stale" }), true, NOW)).toEqual({
      status: "pending",
      label: "Changed",
    });
    expect(
      profilePillOf(profile({ state: "blocked", refusal: { kind: "size", bytes: 5000 } }), true, NOW),
    ).toEqual({
      status: "failed",
      label: "Needs a fix",
    });
  });

  it("what the owner's own Save just learned shows in the pill too (the frame and the body read one state)", () => {
    const size = { kind: "size" as const, bytes: 5_600 };
    expect(profilePillOf(withProfileLocal(profile(), { refusal: size }), true, NOW)).toEqual({
      status: "failed",
      label: "Needs a fix",
    });
    expect(profilePillOf(withProfileLocal(profile(), { stale: true }), true, NOW)).toEqual({
      status: "pending",
      label: "Changed",
    });
    expect(withProfileLocal(profile(), null)).toEqual(profile());
    // Once the server's copy says anything but pending, it wins.
    expect(withProfileLocal(profile({ state: "saved" }), { refusal: size })).toEqual(
      profile({ state: "saved" }),
    );
  });

  it("a pending view past expiresAt reads expired", () => {
    expect(profilePillOf(profile({ expiresAt: new Date(NOW - 1).toISOString() }), true, NOW)).toEqual({
      status: "info",
      label: "Expired",
    });
  });
});
