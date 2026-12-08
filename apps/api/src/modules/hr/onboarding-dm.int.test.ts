import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  agentPosts,
  type HrAgentStack,
  type Json,
  linkedHire,
  startHrAgentStack,
} from "../../testing-hr-agent";

/**
 * 07.21-07 (HRO-01; D-01, D-06, D-22, PD-07 … PD-09, PD-17; ADR-0056): the onboarding conversation on real PostgreSQL
 * and pg-boss. A hire's account is linked → the HR agent welcomes the new member in their 1:1 DM (labels only, the
 * panel as the private way) → the member answers, the agent proposes ONE summary card → the member confirms → the
 * managers are told what is complete or missing, never a value. Every name and value is fictional.
 */

let s: HrAgentStack;

const rows = async (q: string, params: unknown[] = []) => (await s.su.query(q, params)).rows as Json[];
const core = () => s.stack.built.core;

const PRESET_LABELS = [
  "Full legal name",
  "ID document number",
  "Address",
  "Country",
  "Phone",
  "Birth date",
  "Emergency contact (name and phone)",
];

const welcomeFor = (first: string, labels = PRESET_LABELS) =>
  `Welcome, ${first}! I'm the HR agent. To finish your record I need: ${labels.join(", ")}. ` +
  "You can answer here one at a time, or fill them in privately in My HR › Profile (/hr/me/profile).";

const LINA_VALUES = {
  legal_name: "Lina Sol",
  id_number: "X1234567",
  address: "Calle Falsa 1",
  country: "ES",
  phone: "+34 600 000 000",
  birth_date: "1990-04-12",
};

const queuedSteps = (personId: string) =>
  rows(
    "select data->>'step' as step, state from pgboss.job where name = 'hr.onboarding_notify' and data->>'personId' = $1 order by created_on",
    [personId],
  );

/** Enqueues one onboarding step for `personId` again, as a retried job would. */
async function sendStep(step: "profile_ask" | "profile_status", personId: string, userId: string | null) {
  await core().db.withTenant({ organizationId: s.orgId, userId: null }, (tx) =>
    core().jobs.sendInTx(tx, "hr.onboarding_notify", {
      organizationId: s.orgId,
      step,
      personId,
      proposalId: null,
      userId,
    }),
  );
}

/** Decides `approvalId` approved as `who` with its stored hash. */
async function approve(who: TestClient, approvalId: string) {
  const [a] = await rows("select action_hash from app.approval_requests where id = $1", [approvalId]);
  return who.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
    outcome: "approved",
    actionHash: a!.action_hash,
  });
}

beforeAll(async () => {
  s = await startHrAgentStack();
  // The fixture's own members joined through invitations: their accept hooks find no HR person (no-ops).
  await core().jobs.drain("hr.onboarding_start");
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("tracer: linked → welcome → the agent's summary → confirmed → managers told (D-01, D-22, PD-08, PD-09)", () => {
  it("Lina is welcomed in her DM, confirms the agent's summary, and Ada learns her profile is complete", async () => {
    const lina = await linkedHire(s);
    expect((await queuedSteps(lina.personId)).map((j) => j.step)).toEqual(["invite", "profile_ask"]);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);

    // ONE welcome in Lina's 1:1 DM with the HR agent: the configured labels, the panel as the private way.
    const linaDm = await s.dmWith(lina.client, s.agentId);
    expect(await agentPosts(s, linaDm)).toEqual([welcomeFor("Lina")]);
    // A rerun posts nothing new (`hr:profile_ask:<personId>`).
    await sendStep("profile_ask", lina.personId, lina.userId);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect(await agentPosts(s, linaDm)).toEqual([welcomeFor("Lina")]);

    // Lina answers; the agent proposes one summary she confirms.
    const turn = await s.turnOf(lina.client, linaDm, s.agentId);
    const proposed = await s.cell("/hr/profile", {
      eventId: turn.eventId,
      agentId: s.agentId,
      propose: LINA_VALUES,
    });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(200);
    expect(proposed.body).toMatchObject({ ok: true, personal: true });
    expect(proposed.body!.text).toContain("summary");
    const cards = await rows(
      `select a.id, m.conversation_id from app.approval_requests a join app.messages m on m.id = a.card_message_id
        where a.kind = 'hr.profile_confirm' and a.requested_for_user_id = $1`,
      [lina.userId],
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]!.conversation_id).toBe(linaDm);
    expect(proposed.body!.approvalId).toBe(cards[0]!.id);

    const decided = await approve(lina.client, cards[0]!.id as string);
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    const mine = await lina.client.request("GET", "/api/v1/hr/me/profile");
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ state: "complete", missing: [] });

    // The managers' conversation (Ada alone reads it) is told, labels only.
    expect((await queuedSteps(lina.personId)).map((j) => j.step)).toContain("profile_status");
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    const adaDm = await s.dmWith(s.admin, s.agentId);
    const told = await agentPosts(s, adaDm);
    expect(told.at(-1)).toBe("Lina Sol's profile is complete.");
    for (const v of Object.values(LINA_VALUES).filter((v) => v !== "Lina Sol")) {
      expect(told.join("\n")).not.toContain(v);
    }
  });
});
