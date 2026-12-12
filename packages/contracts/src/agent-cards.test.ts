import { describe, expect, it } from "vitest";
import {
  AgentCard,
  AgentCardConnectorOffer,
  AgentCardConnectorSetup,
  AgentCardInput,
  AgentCardKind,
  AgentCardProfileView,
  CONNECTOR_OFFER_STATES,
  ConnectorOfferCandidate,
  PLATFORM_OWNED_CARD_KINDS,
  PROFILE_CARD_STATES,
  QuestionCardPayload,
} from "./agent-cards";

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
    "profile",
    "connector_offer",
    "connector_setup",
    "skill_draft",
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
    // 07.27 appended skill_draft after the three 07.26 kinds.
    expect(AgentCardKind.options.slice(-4, -1)).toEqual(["profile", "connector_offer", "connector_setup"]);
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
    expect(AgentCardKind.options.at(-1)).toBe("skill_draft");
    expect(PLATFORM_OWNED_CARD_KINDS).toContain("skill_draft");
    expect(PLATFORM_OWNED_CARD_KINDS.at(-1)).toBe("skill_draft");
    expect(AgentCardInput.safeParse({ ...input, kind: "skill_draft" }).success).toBe(false);
    expect(AgentCardInput.safeParse(input).success).toBe(true);
  });
});
