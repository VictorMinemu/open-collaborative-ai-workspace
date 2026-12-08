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

const audits = (action: string, personId: string) =>
  rows(
    "select metadata, result from app.audit_events where organization_id = $1 and action = $2 and metadata->>'personId' = $3 order by occurred_at, id",
    [s.orgId, action, personId],
  );

/** A linked hire whose welcome step already ran. */
async function welcomed(name: string, email: string) {
  const p = await linkedHire(s, name, email);
  expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
  return p;
}

const patchSettings = async (body: Json) => {
  const res = await s.admin.request("PATCH", "/api/v1/hr/settings", body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

const setBots = async (userId: string, enabled: boolean) => {
  const res = await s.admin.request("PUT", "/api/v1/module-access", {
    module: "bots",
    scopeUnitId: null,
    subject: { kind: "user", userId },
    enabled,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

describe("managers hear about every confirmation, in words for who reads them (D-01, D-22, PD-08, PD-09)", () => {
  it("panel saves: missing labels, then complete; a manager's edit posts nothing", async () => {
    const rafa = await welcomed("Rafa Dune", "rafa.dune@example.test");
    const adaDm = await s.dmWith(s.admin, s.agentId);
    const before = (await agentPosts(s, adaDm)).length;

    const partial = await rafa.client.request("PUT", "/api/v1/hr/me/profile", {
      values: { legal_name: "Rafa Dune", id_number: "Y7654321", country: "ES", birth_date: "1992-01-30" },
    });
    expect(partial.status, JSON.stringify(partial.body)).toBe(200);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect((await agentPosts(s, adaDm)).slice(before)).toEqual([
      "Rafa Dune's profile is missing: Address, Phone.",
    ]);

    const rest = await rafa.client.request("PUT", "/api/v1/hr/me/profile", {
      values: { address: "Avenida Ficticia 7", phone: "+34 611 000 000" },
    });
    expect(rest.status, JSON.stringify(rest.body)).toBe(200);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
    expect((await agentPosts(s, adaDm)).slice(before)).toEqual([
      "Rafa Dune's profile is missing: Address, Phone.",
      "Rafa Dune's profile is complete.",
    ]);

    // A manager's edit is confirmed at once and enqueues nothing (D-22).
    const edit = await s.admin.request("PUT", `/api/v1/hr/people/${rafa.personId}/profile`, {
      values: { emergency_contact: "Noa Dune +34 622 000 000" },
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(await core().jobs.drain("hr.onboarding_notify")).toBe(0);
    expect((await agentPosts(s, adaDm)).slice(before)).toHaveLength(2);
    const posted = (await agentPosts(s, adaDm)).join("\n");
    for (const v of ["Y7654321", "1992-01-30", "Avenida Ficticia", "+34 611", "Noa Dune"]) {
      expect(posted).not.toContain(v);
    }
  });

  it("a managers' conversation a non-manager also reads gets only the pointer (no name, no label)", async () => {
    const tess = await welcomed("Tess Moor", "tess.moor@example.test");
    const ch = await s.admin.request("POST", "/api/v1/channels", {
      name: "people-leads",
      visibility: "private",
    });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    const leads = (ch.body as Json).id as string;
    for (const m of [
      { kind: "agent", id: s.agentId },
      { kind: "user", id: s.xaviId },
    ]) {
      const add = await s.admin.request("POST", `/api/v1/channels/${leads}/members`, m);
      expect(add.status, JSON.stringify(add.body)).toBe(200);
    }
    await patchSettings({ managersConversationId: leads });
    try {
      const saved = await tess.client.request("PUT", "/api/v1/hr/me/profile", {
        values: { legal_name: "Tess Moor" },
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
      expect(await agentPosts(s, leads)).toEqual(["A new person's profile changed. Open HR › People."]);
    } finally {
      await patchSettings({ managersConversationId: null });
    }
  });

  it("no field configured: no welcome; the managers learn the person joined", async () => {
    const fields = ((await s.admin.request("GET", "/api/v1/hr/settings")).body as Json)
      .profileFields as Json[];
    await patchSettings({ profileFields: [] });
    try {
      const adaDm = await s.dmWith(s.admin, s.agentId);
      const before = (await agentPosts(s, adaDm)).length;
      const vera = await welcomed("Vera Lynd", "vera.lynd@example.test");
      expect(await agentPosts(s, await s.dmWith(vera.client, s.agentId))).toEqual([]);
      // Ada's DM also holds the invite step's notice (07.21-03), then the joined notice.
      expect((await agentPosts(s, adaDm)).slice(before).filter((p) => !p.includes(" is invited."))).toEqual([
        "Vera Lynd joined and is linked. There are no profile fields to collect.",
      ]);
    } finally {
      await patchSettings({ profileFields: fields });
    }
  });

  it("with the Bots module off the welcome is refused and audited; the job succeeds; the panel still tells the managers", async () => {
    const uri = await linkedHire(s, "Uri Fenn", "uri.fenn@example.test");
    await setBots(uri.userId, false);
    try {
      expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
      const [job] = await rows(
        "select state from pgboss.job where name = 'hr.onboarding_notify' and data->>'personId' = $1 and data->>'step' = 'profile_ask'",
        [uri.personId],
      );
      expect(job!.state).toBe("completed");
      expect(await audits("hr.onboarding_unposted", uri.personId)).toEqual([
        {
          metadata: { personId: uri.personId, step: "profile_ask", code: "bot_not_readable" },
          result: "error",
        },
      ]);

      const adaDm = await s.dmWith(s.admin, s.agentId);
      const before = (await agentPosts(s, adaDm)).length;
      const saved = await uri.client.request("PUT", "/api/v1/hr/me/profile", {
        values: { legal_name: "Uri Fenn", phone: "+34 633 000 000" },
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(await core().jobs.drain("hr.onboarding_notify")).toBe(1);
      expect((await agentPosts(s, adaDm)).slice(before)).toEqual([
        "Uri Fenn's profile is missing: ID document number, Address, Country, Birth date.",
      ]);
    } finally {
      await setBots(uri.userId, true);
    }
  });

  it("the flow's audit rows carry ids, steps, vias, states and codes only: never a value or a label", async () => {
    const people = await rows("select id from app.hr_people where organization_id = $1", [s.orgId]);
    const hrAudit = await rows(
      "select action, metadata from app.audit_events where organization_id = $1 and action like 'hr.%' and metadata->>'personId' = any($2)",
      [s.orgId, people.map((p) => p.id)],
    );
    const saved = hrAudit.filter((a) => a.action === "hr.profile_saved");
    expect(saved.length).toBeGreaterThan(0);
    for (const a of saved) expect(Object.keys(a.metadata).sort()).toEqual(["personId", "state", "via"]);
    for (const a of hrAudit.filter((x) => x.action === "hr.profile_proposed")) {
      expect(Object.keys(a.metadata).sort()).toEqual(["personId", "versionId"]);
    }
    const text = JSON.stringify(hrAudit.map((a) => a.metadata));
    for (const leak of [
      ...Object.values(LINA_VALUES).filter((v) => v !== "Lina Sol"),
      "Y7654321",
      "Avenida Ficticia",
      "+34 633",
      "Noa Dune",
      ...PRESET_LABELS,
    ]) {
      expect(text, leak).not.toContain(leak);
    }
  });
});
