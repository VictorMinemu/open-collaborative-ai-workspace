import { describe, expect, it } from "vitest";
import {
  AgentCard,
  AgentCardConnectorOffer,
  AgentCardConnectorSetup,
  AgentCardInput,
  AgentCardKind,
  AgentCardPatch,
  AgentCardProfileView,
  AgentCardSkillSuggestion,
  CONNECTOR_OFFER_STATES,
  ConnectorOfferCandidate,
  PLATFORM_OWNED_CARD_KINDS,
  PROFILE_CARD_STATES,
  QuestionCardPayload,
  WHATSAPP_CARD_STATES,
  WhatsAppCardView,
  WorkCardInvalidation,
} from "./agent-cards";
import { WHATSAPP_LIMITS } from "./agent-channel";

const QUESTION = "8f14e45f-ceea-4e67-a0b2-1c2d3e4f5a6b";

/** A card an agent may post; only `kind` varies between the cases below. */
const input = {
  kind: "report",
  title: "Weekly report",
  fields: [],
  status: "info",
  actions: [],
  summary: "The weekly report.",
};

describe("the question card (07.24 D-10)", () => {
  it("comes right after the platform-owned hr card (07.26's three platform kinds follow it)", () => {
    expect(AgentCardKind.options.indexOf("question")).toBe(AgentCardKind.options.indexOf("hr") + 1);
  });

  it("is platform-owned: the agent card input refuses it like browser, task and hr", () => {
    expect(AgentCardInput.safeParse(input).success).toBe(true);
    for (const kind of ["question", "browser", "task", "hr"]) {
      expect(AgentCardInput.safeParse({ ...input, kind }).success, kind).toBe(false);
    }
  });

  it("stores only the question's id as its payload", () => {
    expect(QuestionCardPayload.parse({ questionId: QUESTION })).toEqual({ questionId: QUESTION });
    expect(QuestionCardPayload.safeParse({ questionId: QUESTION, question: "Which one?" }).success).toBe(
      false,
    );
    expect(QuestionCardPayload.safeParse({ questionId: "not-an-id" }).success).toBe(false);
    expect(QuestionCardPayload.safeParse({}).success).toBe(false);
  });
});

describe("07.26 platform cards (D-34, D-55)", () => {
  const ID = "8f14e45f-ceea-4e67-a0b2-1c2d3e4f5a6c";
  const AT = "2026-12-11T10:00:00.000Z";
  // 07.27 (D-11, D-47): the skill_draft card joins the platform-owned set.
  const PLATFORM = [
    "browser",
    "task",
    "hr",
    "question",
    "computer",
    "profile",
    "connector_offer",
    "connector_setup",
    "skill_draft",
    "work_project",
    "work_project_update",
    "mini_app_draft",
    "mini_app",
    // 07.41 (D-03): the connect card (five widgets in one kind) joins at the end.
    "connect",
    // 07.45 (D-25): the skill suggestion card joins after it.
    "skill_suggestion",
    // Phase 34 (D-03, D-05): the personal WhatsApp card joins after it.
    "whatsapp",
    // ADR-0151: a colleague's request and the line about trust join last.
    "person_request",
    "person_trust",
  ];
  const POSTABLE = [
    "work_zone",
    "approval",
    "report",
    "artifact",
    "automation",
    "deployment",
    "pr",
    "generic",
  ];

  const profile = {
    sections: { whoYouAre: "Ana, sales lead.", goals: "Close Q4." },
    agentName: "Nova",
    state: "pending",
    tainted: false,
    baseVersion: null,
    expiresAt: AT,
  };
  const candidate = {
    source: "registry",
    name: "io.github.acme/holded",
    description: "Holded accounting tools.",
    host: "mcp.acme.example",
    auth: "oauth",
    checked: false,
  };
  const offer = {
    serviceName: "Holded",
    variant: "propose",
    candidates: [candidate],
    selectedIndex: 0,
    state: "ready",
    askerName: "Ana Pérez",
  };
  const setup = {
    agentId: ID,
    serverId: ID,
    serverName: "Holded",
    host: "mcp.holded.com",
    authLabel: "OAuth",
    toolCount: 12,
    state: "not_set_up",
    canSetUp: true,
  };
  const card = {
    kind: "connector_offer",
    title: "Holded",
    fields: [],
    status: "info",
    actions: [],
    version: 1,
    decision: null,
    updatedAt: AT,
  };

  it("PLATFORM_OWNED_CARD_KINDS is exactly the platform-owned set the insert guard refuses", () => {
    expect([...PLATFORM_OWNED_CARD_KINDS]).toEqual(PLATFORM);
  });

  it("every platform-owned kind — browser, task, hr, question, profile, connector_offer, connector_setup — is excluded from AgentCardInput", () => {
    // 07.27 appended skill_draft after the three 07.26 kinds; 07.41 appended connect, 07.45 skill_suggestion after it,
    // Phase 34 whatsapp, then ADR-0151 person_request and person_trust last.
    expect(AgentCardKind.options.slice(-13, -10)).toEqual(["profile", "connector_offer", "connector_setup"]);
    expect(AgentCardKind.options.slice(-5)).toEqual([
      "connect",
      "skill_suggestion",
      "whatsapp",
      "person_request",
      "person_trust",
    ]);
    expect(PLATFORM_OWNED_CARD_KINDS.slice(-5)).toEqual([
      "connect",
      "skill_suggestion",
      "whatsapp",
      "person_request",
      "person_trust",
    ]);
    expect([...AgentCardKind.options].sort()).toEqual([...PLATFORM, ...POSTABLE].sort());
    for (const kind of PLATFORM) {
      expect(AgentCardInput.safeParse({ ...input, kind }).success, kind).toBe(false);
    }
    for (const kind of POSTABLE) {
      expect(AgentCardInput.safeParse({ ...input, kind }).success, kind).toBe(true);
    }
  });

  it("an AgentCardConnectorOffer candidate has no field an agent can post: it parses only on AgentCard, never on AgentCardInput", () => {
    const withViews = { ...card, connectorOffer: offer, profile, connectorSetup: setup };
    const parsed = AgentCard.parse(withViews);
    expect(parsed.connectorOffer).toEqual(offer);
    expect(parsed.profile).toEqual(profile);
    expect(parsed.connectorSetup).toEqual(setup);
    expect(AgentCard.parse({ ...card, connectorOffer: null }).connectorOffer).toBeNull();
    // An agent's postable card carrying the views: the input strips them, so only the API composes them.
    const posted = AgentCardInput.parse({ ...input, connectorOffer: offer, profile, connectorSetup: setup });
    expect(posted).not.toHaveProperty("connectorOffer");
    expect(posted).not.toHaveProperty("profile");
    expect(posted).not.toHaveProperty("connectorSetup");
  });

  it("only the server view marks the writing-style source, and only on the style section", () => {
    expect(AgentCardProfileView.parse(profile)).not.toHaveProperty("origin");
    const learned = {
      ...profile,
      origin: "memory_review",
      agentName: null,
      sections: { howToTalkToYou: "Briefly." },
    };
    expect(AgentCardProfileView.parse(learned)).toEqual(learned);
    for (const invalid of [
      { ...learned, origin: "turn" },
      { ...learned, agentName: "Rename" },
      { ...learned, sections: profile.sections },
      { ...learned, tainted: true },
    ]) {
      expect(AgentCardProfileView.safeParse(invalid).success).toBe(false);
    }
  });
  it("a profile view refusal is either {kind:'secret', section, lines} or {kind:'size', bytes} and never carries text", () => {
    const secret = { kind: "secret", section: "toolsYouUse", lines: [2, 3] };
    const size = { kind: "size", bytes: 4_300 };
    expect(AgentCardProfileView.parse({ ...profile, state: "blocked", refusal: secret }).refusal).toEqual(
      secret,
    );
    expect(AgentCardProfileView.parse({ ...profile, state: "blocked", refusal: size }).refusal).toEqual(size);
    for (const key of ["text", "content", "excerpt"]) {
      expect(
        AgentCardProfileView.safeParse({ ...profile, refusal: { ...secret, [key]: "pw" } }).success,
        key,
      ).toBe(false);
      expect(
        AgentCardProfileView.safeParse({ ...profile, refusal: { ...size, [key]: "pw" } }).success,
        key,
      ).toBe(false);
    }
    expect(
      AgentCardProfileView.safeParse({ ...profile, refusal: { ...secret, section: "hobbies" } }).success,
    ).toBe(false);
    expect(AgentCardProfileView.safeParse({ ...profile, refusal: { ...secret, lines: [] } }).success).toBe(
      false,
    );
    expect(AgentCardProfileView.safeParse({ ...profile, refusal: { ...secret, lines: [0] } }).success).toBe(
      false,
    );
    expect(AgentCardProfileView.safeParse({ ...profile, refusal: { ...secret, lines: [1.5] } }).success).toBe(
      false,
    );
    const fifty = Array.from({ length: 50 }, (_, i) => i + 1);
    expect(AgentCardProfileView.safeParse({ ...profile, refusal: { ...secret, lines: fifty } }).success).toBe(
      true,
    );
    expect(
      AgentCardProfileView.safeParse({ ...profile, refusal: { ...secret, lines: [...fifty, 51] } }).success,
    ).toBe(false);
    expect(AgentCardProfileView.safeParse({ ...profile, refusal: { kind: "size", bytes: -1 } }).success).toBe(
      false,
    );
    // The view itself is strict, and the name is at most 40 characters.
    expect(AgentCardProfileView.safeParse({ ...profile, note: "x" }).success).toBe(false);
    expect(AgentCardProfileView.safeParse({ ...profile, agentName: "x".repeat(41) }).success).toBe(false);
    expect(AgentCardProfileView.safeParse({ ...profile, agentName: null }).success).toBe(true);
    const decided = { by: "Ana Pérez", at: AT, edited: true };
    expect(
      AgentCardProfileView.parse({ ...profile, state: "saved", baseVersion: 3, decided }).decided,
    ).toEqual(decided);
  });

  it("the views' states, candidates, selection and setup states are closed", () => {
    expect([...PROFILE_CARD_STATES]).toEqual([
      "pending",
      "saved",
      "not_saved",
      "expired",
      "stale",
      "blocked",
    ]);
    expect([...CONNECTOR_OFFER_STATES]).toEqual([
      "ready",
      "proposed",
      "approved",
      "not_approved",
      "expired",
      "added",
      "key_added",
      "read_only",
    ]);
    expect(AgentCardProfileView.safeParse({ ...profile, state: "draft" }).success).toBe(false);
    expect(ConnectorOfferCandidate.parse(candidate)).toEqual(candidate);
    expect(
      ConnectorOfferCandidate.parse({
        ...candidate,
        docsUrl: "https://holded.com/docs",
        repository: "acme/holded",
      }),
    ).toMatchObject({ docsUrl: "https://holded.com/docs" });
    expect(ConnectorOfferCandidate.safeParse({ ...candidate, auth: "basic" }).success).toBe(false);
    expect(ConnectorOfferCandidate.safeParse({ ...candidate, source: "web" }).success).toBe(false);
    expect(
      ConnectorOfferCandidate.safeParse({ ...candidate, docsUrl: "http://holded.com/docs" }).success,
    ).toBe(false);
    expect(ConnectorOfferCandidate.safeParse({ ...candidate, title: "x" }).success).toBe(false);
    expect(ConnectorOfferCandidate.safeParse({ ...candidate, description: "x".repeat(501) }).success).toBe(
      false,
    );
    expect(AgentCardConnectorOffer.parse(offer)).toEqual(offer);
    expect(
      AgentCardConnectorOffer.parse({ ...offer, candidates: [], selectedIndex: null }).candidates,
    ).toEqual([]);
    expect(AgentCardConnectorOffer.safeParse({ ...offer, selectedIndex: 1 }).success).toBe(false);
    expect(AgentCardConnectorOffer.safeParse({ ...offer, candidates: [], selectedIndex: 0 }).success).toBe(
      false,
    );
    expect(AgentCardConnectorOffer.safeParse({ ...offer, state: "done" }).success).toBe(false);
    expect(AgentCardConnectorOffer.safeParse({ ...offer, variant: "connect" }).success).toBe(false);
    expect(AgentCardConnectorOffer.safeParse({ ...offer, reason: "x".repeat(281) }).success).toBe(false);
    expect(
      AgentCardConnectorOffer.parse({
        ...offer,
        variant: "key",
        key: { label: "Holded API", botAllowed: true },
      }).key,
    ).toEqual({ label: "Holded API", botAllowed: true });
    expect(
      AgentCardConnectorOffer.safeParse({ ...offer, candidates: Array.from({ length: 21 }, () => candidate) })
        .success,
    ).toBe(false);
    expect(AgentCardConnectorSetup.parse(setup)).toEqual(setup);
    expect(AgentCardConnectorSetup.safeParse({ ...setup, state: "connected" }).success).toBe(false);
    expect(AgentCardConnectorSetup.safeParse({ ...setup, toolCount: -1 }).success).toBe(false);
  });
});

describe("07.27 skill_draft card (D-11, D-47)", () => {
  it("skill_draft is platform-owned and excluded from AgentCardInput", () => {
    // 07.41 appended connect after it, 07.45 skill_suggestion, Phase 34 whatsapp and ADR-0151 two more, so
    // skill_draft is tenth from the end.
    expect(AgentCardKind.options.at(-10)).toBe("skill_draft");
    expect(PLATFORM_OWNED_CARD_KINDS).toContain("skill_draft");
    expect(PLATFORM_OWNED_CARD_KINDS.at(-10)).toBe("skill_draft");
    expect(AgentCardInput.safeParse({ ...input, kind: "skill_draft" }).success).toBe(false);
    expect(AgentCardInput.safeParse(input).success).toBe(true);
  });
});

it("refuses agent-authored project approvals", () => {
  for (const kind of ["work_project", "work_project_update"]) {
    expect(AgentCardKind.options).toContain(kind);
    expect(AgentCardInput.safeParse({ ...input, kind }).success).toBe(false);
  }
});

describe("a projected human Work Zone notice", () => {
  const identity = {
    initiatorId: QUESTION,
    generation: "8f14e45f-ceea-4e67-a0b2-1c2d3e4f5a6c",
    sessionId: "8f14e45f-ceea-4e67-a0b2-1c2d3e4f5a6d",
  };
  const launch = { ...identity, kind: "launch" };
  const result = { ...identity, kind: "result", artifactId: QUESTION, artifactVersion: 1 };
  const card = {
    kind: "work_zone",
    title: "Session",
    actions: [],
    status: "running",
    fields: [],
    version: 1,
    updatedAt: "2026-12-16T10:00:00.000Z",
    decision: null,
    platformOwned: true,
    workCard: launch,
  };

  it("accepts only the matching platform-owned response and closed binding", () => {
    expect(AgentCard.parse(card).workCard).toEqual(launch);
    expect(AgentCard.parse({ ...card, kind: "artifact", workCard: result }).workCard).toEqual(result);
    for (const fields of [
      { platformOwned: false },
      { platformOwned: undefined },
      { kind: "artifact" },
      { kind: "report" },
      { workCard: { ...launch, kind: "unknown" } },
      { workCard: { ...launch, generation: undefined } },
      { workCard: { ...launch, url: "not a reference" } },
      { workCard: { ...launch, initiatorId: null } },
      { kind: "artifact", workCard: { ...result, artifactVersion: 0 } },
      { kind: "artifact", workCard: { ...result, artifactId: undefined } },
      { actions: [{ kind: "approve", label: "Approve" }] },
    ])
      expect(AgentCard.safeParse({ ...card, ...fields }).success).toBe(false);
  });

  it("limits the shared invalidation to a message identifier", () => {
    expect(WorkCardInvalidation.parse({ messageId: QUESTION })).toEqual({ messageId: QUESTION });
    for (const extra of [launch, result, { status: "running" }, { title: "A label" }])
      expect(WorkCardInvalidation.safeParse({ messageId: QUESTION, ...extra }).success).toBe(false);
  });

  it("never accepts a binding from a new agent card or its patch", () => {
    for (const [kind, workCard] of [
      ["work_zone", launch],
      ["artifact", result],
    ] as const) {
      const posted = AgentCardInput.parse({ ...input, kind, platformOwned: true, workCard });
      expect(posted).toEqual({ ...input, kind });
      expect(
        AgentCardPatch.parse({ expectedVersion: 1, status: "running", workCard, platformOwned: true }),
      ).toEqual({ expectedVersion: 1, status: "running" });
      expect(AgentCardPatch.safeParse({ expectedVersion: 1, workCard }).success).toBe(false);
    }
  });
});

describe("07.41 connect card (D-03)", () => {
  const AT = "2026-12-23T10:00:00.000Z";
  const card = {
    kind: "connect",
    title: "Notion",
    fields: [],
    status: "pending",
    actions: [],
    version: 1,
    decision: null,
    updatedAt: AT,
    platformOwned: true,
  };
  const reader = {
    viewerIsAsker: false,
    widget: "sign_in",
    state: "idle",
    askerName: "Ana Pérez",
    service: "Notion",
  };

  it("is platform-owned: an agent can never post it", () => {
    expect(PLATFORM_OWNED_CARD_KINDS).toContain("connect");
    expect(AgentCardInput.safeParse({ ...input, kind: "connect" }).success).toBe(false);
  });

  it("carries the per-viewer view only on AgentCard, never on the agent's input", () => {
    expect(AgentCard.parse({ ...card, connect: reader }).connect).toEqual(reader);
    expect(AgentCard.parse({ ...card, connect: null }).connect).toBeNull();
    expect(AgentCard.parse(card)).not.toHaveProperty("connect");
    expect(AgentCard.safeParse({ ...card, connect: { ...reader, actionHash: "a".repeat(64) } }).success).toBe(
      false,
    );
    expect(AgentCardInput.parse({ ...input, connect: reader })).not.toHaveProperty("connect");
  });
});

describe("07.45 skill suggestion card (D-25)", () => {
  const SKILL = "8f14e45f-ceea-4e67-a0b2-1c2d3e4f5a6d";
  const ASKER = "8f14e45f-ceea-4e67-a0b2-1c2d3e4f5a6e";
  const AT = "2026-12-25T10:00:00.000Z";
  const skillItem = {
    itemKey: `s:${SKILL}`,
    kind: "skill",
    title: "Press release",
    description: "Write a press release.",
    reason: "You asked for a launch announcement.",
    state: "installable",
    skillId: SKILL,
  };
  const packItem = {
    itemKey: "p:everyday-work",
    kind: "pack",
    title: "Everyday work",
    description: "Meetings, email and planning.",
    reason: "Useful for everyone.",
    state: "installed",
    packId: "everyday-work",
    skillCount: 6,
  };
  const view = { askerId: ASKER, items: [skillItem, packItem], viewerIsAsker: true };
  const card = {
    kind: "skill_suggestion",
    title: "Skills for this",
    fields: [],
    status: "info",
    actions: [],
    version: 1,
    decision: null,
    updatedAt: AT,
    platformOwned: true,
  };

  it("is platform-owned: an agent can never post it", () => {
    expect(AgentCardKind.options).toContain("skill_suggestion");
    expect(PLATFORM_OWNED_CARD_KINDS).toContain("skill_suggestion");
    expect(AgentCardInput.safeParse({ ...input, kind: "skill_suggestion" }).success).toBe(false);
  });

  it("parses a view of at most three skill or pack items with the four live states", () => {
    expect(AgentCardSkillSuggestion.parse(view)).toEqual(view);
    for (const state of ["installable", "installed", "dismissed", "gone"]) {
      expect(
        AgentCardSkillSuggestion.safeParse({ ...view, items: [{ ...skillItem, state }] }).success,
        state,
      ).toBe(true);
    }
    expect(AgentCardSkillSuggestion.parse({ ...view, items: [] }).items).toEqual([]);
    expect(
      AgentCardSkillSuggestion.safeParse({ ...view, items: [skillItem, packItem, skillItem, packItem] })
        .success,
    ).toBe(false);
  });

  it("refuses an unknown state or kind, a bad item key, a long reason and any extra key", () => {
    for (const bad of [
      { ...skillItem, state: "pending" },
      { ...skillItem, kind: "agent" },
      { ...skillItem, itemKey: "x:1" },
      { ...skillItem, itemKey: `s:${SKILL}`, kind: "pack" },
      { ...packItem, itemKey: "p:Not A Pack" },
      { ...skillItem, reason: "r".repeat(161) },
      { ...skillItem, query: "the model's query" },
    ]) {
      expect(AgentCardSkillSuggestion.safeParse({ ...view, items: [bad] }).success, JSON.stringify(bad)).toBe(
        false,
      );
    }
    expect(AgentCardSkillSuggestion.safeParse({ ...view, extra: true }).success).toBe(false);
  });

  it("carries the view only on AgentCard, never on the agent's input", () => {
    expect(AgentCard.parse({ ...card, skillSuggestion: view }).skillSuggestion).toEqual(view);
    expect(AgentCard.parse({ ...card, skillSuggestion: null }).skillSuggestion).toBeNull();
    expect(AgentCardInput.parse({ ...input, skillSuggestion: view })).not.toHaveProperty("skillSuggestion");
  });
});

describe("Phase 34 whatsapp card (D-03, D-05)", () => {
  const AT = "2026-12-28T10:00:00.000Z";
  const REF = (n: number) => `0199a1b2-c3d4-7e5f-8a9b-${String(n).padStart(12, "0")}`;
  const card = {
    kind: "whatsapp",
    title: "Connect WhatsApp",
    fields: [],
    status: "info",
    actions: [],
    version: 1,
    decision: null,
    updatedAt: AT,
    platformOwned: true,
  };

  it("is a platform-owned kind, before ADR-0151's two: an agent can never post or forge it", () => {
    expect(AgentCardKind.options).toContain("whatsapp");
    expect(AgentCardKind.options.at(-3)).toBe("whatsapp");
    expect(PLATFORM_OWNED_CARD_KINDS).toContain("whatsapp");
    expect(AgentCardInput.safeParse({ ...input, kind: "whatsapp" }).success).toBe(false);
  });

  it("the view accepts the eight states, suggested refs and a history summary of counts", () => {
    expect([...WHATSAPP_CARD_STATES]).toEqual([
      "offer",
      "linking",
      "choosing",
      "syncing",
      "done",
      "declined",
      "failed",
      "off",
    ]);
    for (const state of WHATSAPP_CARD_STATES) {
      expect(WhatsAppCardView.safeParse({ state }).success, state).toBe(true);
    }
    const full = {
      state: "done",
      suggested: [REF(1), REF(2)],
      history: { chats: 3, messages: 120, days: 14 },
    };
    expect(WhatsAppCardView.parse(full)).toEqual(full);
    const max = Array.from({ length: WHATSAPP_LIMITS.scopeChatsMax }, (_, i) => REF(i));
    expect(WhatsAppCardView.safeParse({ state: "choosing", suggested: max }).success).toBe(true);
  });

  it("refuses an unknown state, more than 500 suggestions, non-ref suggestions and any extra key (never a QR, JID or number)", () => {
    const max = Array.from({ length: WHATSAPP_LIMITS.scopeChatsMax + 1 }, (_, i) => REF(i));
    for (const bad of [
      { state: "connected" },
      { state: "choosing", suggested: max },
      { state: "choosing", suggested: ["34600111222@s.whatsapp.net"] },
      { state: "linking", qr: "2@abcdef" },
      { state: "done", phone: "+34600111222" },
      { state: "done", jid: "34600111222@s.whatsapp.net" },
      { state: "done", history: { chats: 1, messages: 2, days: 14, text: "hola" } },
      { state: "done", history: { chats: -1, messages: 2, days: 14 } },
      { state: "done", history: { chats: 1, messages: 2, days: 31 } },
    ]) {
      expect(WhatsAppCardView.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
  });

  it("carries the view only on AgentCard, never on the agent's input", () => {
    const view = { state: "offer" };
    expect(AgentCard.parse({ ...card, whatsapp: view }).whatsapp).toEqual(view);
    expect(AgentCard.parse({ ...card, whatsapp: null }).whatsapp).toBeNull();
    expect(AgentCardInput.parse({ ...input, whatsapp: view })).not.toHaveProperty("whatsapp");
  });
});
