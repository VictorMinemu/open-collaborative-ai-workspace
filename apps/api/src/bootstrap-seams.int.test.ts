import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
// The agent module first (07.26-22): the onboarding routes import the agent module's own graph, so loading them first
// would make the agent module bind the unmocked registrars while their mock is still being built.
import "./modules/agent";
import * as agentOnboardingRoutes from "./modules/agent/onboarding-routes";
import * as connectorCards from "./modules/agent-channel/connector-cards";
import * as connectorFind from "./modules/agent-channel/connector-find";
import * as importTurns from "./modules/agent-channel/import-turns";
import * as onboardingTurns from "./modules/agent-channel/onboarding-turns";
import * as profilePropose from "./modules/agent-channel/profile-propose";
import * as skillFind from "./modules/agent-channel/skill-find";
import * as skills from "./modules/agent-channel/skills";
import { importReviewFor } from "./modules/assistant-import";
import * as botAccountRoutes from "./modules/connectors/bot-account-routes";
import * as proposalRoutes from "./modules/connectors/proposal-routes";
import * as proposals from "./modules/connectors/proposals";
import * as profile from "./modules/memory/profile";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";

/**
 * Phase 07.26-07 (D-34, D-36, D-37, D-45, D-57; outline § 3.7): every API seam later plans of the phase fill exists in its
 * final file with its final signature, is called exactly once at boot, and serves nothing yet. The API boots on real
 * PostgreSQL + Redis, its existing routes answer as before, the new routes are 404, the `assistant-import` module is
 * mounted and answers no review, and the card view registry holds only the kinds a later plan already filled.
 *
 * `vi.mock` only spies on the registrar modules: every exported `register*` keeps its real (empty) implementation.
 */

const { spyRegistrars } = vi.hoisted(() => ({
  /** The module with every exported `register*` function wrapped in a spy that calls the original. */
  spyRegistrars: (mod: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(mod).map(([name, value]) => [
        name,
        name.startsWith("register") && typeof value === "function"
          ? vi.fn(value as (...args: unknown[]) => unknown).mockName(name)
          : value,
      ]),
    ),
}));

vi.mock("./modules/agent-channel/profile-propose", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/agent-channel/skills", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/agent-channel/connector-find", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/agent-channel/skill-find", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/agent-channel/connector-cards", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/agent-channel/onboarding-turns", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/agent-channel/import-turns", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/connectors/proposals", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/connectors/proposal-routes", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/connectors/bot-account-routes", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/memory/profile", async (orig) => spyRegistrars(await orig()));
vi.mock("./modules/agent/onboarding-routes", async (orig) => spyRegistrars(await orig()));

const CELL_TOKEN = "ocw-test-cell-token-bootstrap-seams-0123456789";

let stack: TestStack;
let admin: TestClient;
let member: TestClient;
let organizationId: string;

/** A cell call with the bootstrap token (Agent Channel scope only). */
async function cell(
  path: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const res = await fetch(`${stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

const spied = (fn: unknown) => vi.mocked(fn as (...args: unknown[]) => unknown);

beforeAll(async () => {
  // The registrars run once, at boot (here); Vitest clears every mock's calls before each test by default, which would
  // erase exactly what this file proves. Restored in afterAll.
  vi.setConfig({ clearMocks: false });
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Ana Admin",
    email: "ana-seams@example.test",
    password: "correct-horse-battery",
    orgName: "Seams",
  });
  expect(setup.status).toBe(200);
  organizationId = (setup.body as { organization: { id: string } }).organization.id;
  const invited = await admin.request("POST", "/api/v1/invitations", {
    email: "mia-seams@example.test",
    role: "standard",
  });
  expect(invited.status).toBe(200);
  member = new TestClient(stack.baseUrl);
  const accepted = await member.request(
    "POST",
    `/api/v1/invitations/${(invited.body as { id: string }).id}/accept`,
    { name: "Mia Member", password: "a-long-enough-password" },
  );
  expect(accepted.status).toBe(200);
}, 240_000);

afterAll(async () => {
  vi.resetConfig();
  await stack?.stop();
});

describe("07.26 bootstrap seams (07.26-07)", () => {
  it("every registrar is called exactly once at boot", () => {
    const spies = [
      // agent-channel: three at module creation, three in the cell scope, two user routes
      onboardingTurns.registerOnboardingTurns,
      importTurns.registerImportTurns,
      connectorCards.registerConnectorCards,
      profilePropose.registerProfileProposeRoutes,
      skills.registerSkillRoutes,
      connectorFind.registerConnectorFindRoutes,
      connectorFind.registerConnectorFindUserRoutes,
      connectorCards.registerConnectorCardRoutes,
      // 07.45-18 (D-24): the skill find cell route
      skillFind.registerSkillFindRoutes,
      // connectors
      proposals.registerProposals,
      proposalRoutes.registerProposalRoutes,
      botAccountRoutes.registerBotAccountRoutes,
      // memory
      profile.registerProfile,
      profile.registerProfileRoutes,
      // agent
      agentOnboardingRoutes.registerOnboardingRoutes,
      agentOnboardingRoutes.registerOnboardingJobs,
    ].map(spied);
    expect(spies).toHaveLength(16);
    for (const spy of spies) {
      expect(vi.isMockFunction(spy), spy.getMockName()).toBe(true);
      expect(spy, spy.getMockName()).toHaveBeenCalledTimes(1);
    }

    // The cell tools register inside the cell scope (under /agent-channel/v1), not on the module's /api/v1 app.
    const userApp = spied(connectorFind.registerConnectorFindUserRoutes).mock.calls[0]?.[0];
    const cellScope = spied(skills.registerSkillRoutes).mock.calls[0]?.[0];
    expect(userApp).toBeDefined();
    expect(cellScope).toBeDefined();
    expect(cellScope).not.toBe(userApp);
    expect(spied(profilePropose.registerProfileProposeRoutes).mock.calls[0]?.[0]).toBe(cellScope);
    expect(spied(connectorFind.registerConnectorFindRoutes).mock.calls[0]?.[0]).toBe(cellScope);
    expect(spied(skillFind.registerSkillFindRoutes).mock.calls[0]?.[0]).toBe(cellScope);
    expect(spied(connectorCards.registerConnectorCardRoutes).mock.calls[0]?.[0]).toBe(userApp);

    // The connectors module's proposals reach the agent channel's connector cards (the same object).
    const made = spied(proposals.registerProposals).mock.results[0];
    expect(made?.type).toBe("return");
    const theProposals = made?.value as object;
    expect(theProposals).toBeTruthy();
    const cardsDeps = spied(connectorCards.registerConnectorCards).mock.calls[0]?.[1] as {
      proposals: unknown;
    };
    const routesDeps = spied(connectorCards.registerConnectorCardRoutes).mock.calls[0]?.[2] as {
      proposals: unknown;
    };
    expect(cardsDeps.proposals).toBe(theProposals);
    expect(routesDeps.proposals).toBe(theProposals);

    // The memory service's profile is the object registerProfile returned.
    expect(spied(profile.registerProfile).mock.results[0]?.value).toBe(stack.built.memory.profile);
  });

  it("the API boots and the old routes are unchanged", async () => {
    expect((await admin.request("GET", "/health")).status).toBe(200);
    const notice = await cell("/notices", { eventId: randomUUID(), agentId: randomUUID(), text: "hello" });
    expect(notice.status).toBe(404);
    expect((notice.body?.error as { code?: string } | undefined)?.code).toBe("unknown_turn");
  });

  it("the new routes are not served yet", async () => {
    const eventId = randomUUID();
    // 07.26-12 serves /skills/read and 07.26-14 the connector find (cell and person routes); their own int tests
    // cover them. 07.26-10 filled `/profile/propose`: served now, an unknown turn is its 404.
    const proposed = await cell("/profile/propose", { eventId, sections: { goals: "Ship it." } });
    expect(proposed.status).toBe(404);
    expect((proposed.body?.error as { code?: string } | undefined)?.code).toBe("unknown_turn");
    // 07.26-22 serves `/agents/:id/onboarding` (its own int test covers it): an unknown agent is its 404.
    const onboarding = await member.request("GET", `/api/v1/agents/${randomUUID()}/onboarding`);
    expect(onboarding.status).toBe(404);
    expect((onboarding.body?.error as { code?: string } | undefined)?.code).toBe("not_found");
  });

  it("assistant-import is mounted and answers no review yet", async () => {
    expect(stack.built.moduleNames).toContain("assistant-import");
    const review = await stack.built.core.db.withTenant({ organizationId, userId: null }, (tx) =>
      importReviewFor(tx, { agentId: randomUUID(), userId: randomUUID(), importId: randomUUID() }),
    );
    expect(review).toBeNull();
  });

  it("the card view registry holds only the kinds whose plans filled them", () => {
    // Every registered projection is included exactly once, including those supplied by downstream modules.
    expect([...stack.built.core.chatAgent.cardViews().keys()].sort()).toEqual([
      "automation",
      // ADR-0185: the card that connects a computer or chooses a folder on it.
      "computer",
      // 07.41-05: the connect card (sign-in, choice, secret, confirm, receipt) projects per viewer.
      "connect",
      "connector_offer",
      "connector_setup",
      "mini_app",
      "mini_app_draft",
      // ADR-0151: the request card a teammate sent through the agents.
      "person_request",
      // ADR-0151: the receipt of a change of trust.
      "person_trust",
      "profile",
      "skill_draft",
      // 07.45-16: the skill suggestion card projects each item's live state per viewer.
      "skill_suggestion",
      // Phase 34 (ADR-0145): the personal WhatsApp card projects its live state for the owner only.
      "whatsapp",
      "work_project",
      "work_project_update",
    ]);
    expect(stack.built.memory.profile).toBeDefined();
  });
});
