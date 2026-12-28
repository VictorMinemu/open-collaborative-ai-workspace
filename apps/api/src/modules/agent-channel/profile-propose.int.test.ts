import {
  MEMORY_LIMITS,
  ONBOARDING_LIMITS,
  PROFILE_SECTIONS,
  PROFILE_SENTENCES,
  type ProfileSectionsValue,
  renderProfileMarkdown,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.26-23 Task 2 (AGS4-01; D-06, D-07): Nova's profile proposals (`POST /agent-channel/v1/profile/propose`) are capped
 * at five a day per agent, sized (1,500 characters a section, 6 KiB rendered), only for its owner, and carry the
 * outside-content warning the server reads from the turn (never the agent's). A proposal holding a secret is posted as
 * a blocked card Ana fixes with Edit. Real PostgreSQL, Redis and pg-boss.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member, creates Nova), Mia = `s.alex` (another member), Sam
 * (admin) = `s.victor`, Leo = `s.eve` (organization B). Finanzas is a team bot with a DM from Ana.
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;
let started: string;

const TOOL = "ocw_profile_propose";
const core = () => s.stack.built.core;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];

/** A detector-blocked key, assembled so no scanner reads it as a real one. */
const SECRET = ["sk", "ant", "api03", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5"].join("-");
/** The suggested name: it must never reach an audit row, a realtime frame or a job. */
const SUGGESTED = "Orlaquin";

const SECTIONS: ProfileSectionsValue = {
  whoYouAre: "Ana Quintela-canary, account manager in Sales.",
  whatYouDo: "Runs renewals for the Iberia-canary accounts.",
  toolsYouUse: "Holded-canary, Gmail and the CRM.",
  goals: "Close the Q4-canary renewals early.",
};
const TEXTS = [...Object.values(SECTIONS), SUGGESTED, SECRET] as string[];

const propose = (body: Json) => s.cell("/profile/propose", body);
const refusalOf = (code: keyof typeof PROFILE_SENTENCES) => ({
  ok: false,
  code,
  sentence: PROFILE_SENTENCES[code],
});

const bytesOf = (sections: ProfileSectionsValue) =>
  Buffer.byteLength(renderProfileMarkdown(sections), "utf8");

/**
 * Phase 33 (D-03) tracer: the plugin-shaped proposal with three of the new sections, its last one (`whenToReachYou`)
 * padded so the rendered profile is exactly `bytes` UTF-8 bytes (two-byte characters keep it within 1,500 characters).
 */
function tenSectionProfile(bytes: number): ProfileSectionsValue {
  const base: ProfileSectionsValue = {
    whoYouAre: `Ana Quintela-canary, account manager in Sales. ${"a".repeat(1_400)}`,
    people: `Luis-canary is my manager and always urgent; the Iberia clients want Friday updates. ${"p".repeat(1_350)}`,
    howYouWrite: `Warm and short with clients, terse in Slack-canary with the team. ${"h".repeat(1_350)}`,
    whenToReachYou: "Digest at 9; quiet after 19.",
  };
  const extra = bytes - bytesOf(base);
  expect(extra).toBeGreaterThan(0);
  const pad = "é".repeat(Math.floor(extra / 2)) + "w".repeat(extra % 2);
  const sections = { ...base, whenToReachYou: `${base.whenToReachYou}${pad}` };
  expect(bytesOf(sections)).toBe(bytes);
  return sections;
}

/** A delivered Nova turn in Ana's DM (the turn budget cleared first: this file runs many turns). */
async function novaTurn(): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const turn = await s.turnOf(s.sam, novaDm, novaId);
  expect(turn.turn.tools).toContain(TOOL);
  return turn;
}

/** Every earlier proposal moves to yesterday: the daily count starts again. */
const newDay = () =>
  s.su.query(
    "update app.approval_requests set created_at = created_at - interval '1 day' where kind = 'memory.profile'",
  );

const requests = async () =>
  Number(
    (await q("select count(*)::int as n from app.approval_requests where kind = 'memory.profile'"))[0]!.n,
  );
const proposals = async () =>
  Number((await q("select count(*)::int as n from app.memory_proposals where path = 'PROFILE.md'"))[0]!.n);
const profileCards = async () =>
  Number((await q("select count(*)::int as n from app.message_cards where kind = 'profile'"))[0]!.n);

const toolCalls = async (eventId: string) =>
  await q(
    "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at",
    [eventId, TOOL],
  );

const requestOf = async (id: string) =>
  (await q("select * from app.approval_requests where id = $1", [id]))[0]!;
const proposalOf = async (approvalId: string) =>
  (
    await q(
      "select p.* from app.memory_proposals p join app.approval_requests r on r.resource_id = p.id where r.id = $1",
      [approvalId],
    )
  )[0]!;

/** The profile card's view of `approvalId` as the provider composes it for Ana. */
async function viewOf(approvalId: string): Promise<Json | null> {
  const r = await requestOf(approvalId);
  const provider = core().chatAgent.cardViews().get("profile");
  const views = await core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
    provider!.viewsOf(tx, [r.card_message_id], s.samId),
  );
  return (views.get(r.card_message_id) ?? null) as Json | null;
}

const liveVersion = async (): Promise<number | null> =>
  (
    await q(
      "select f.version from app.memory_files f join app.memory_scopes sc on sc.id = f.scope_id where sc.agent_id = $1 and lower(f.path) = 'profile.md' and f.deleted_at is null",
      [novaId],
    )
  )[0]?.version ?? null;

const save = (approvalId: string, body: Json): Promise<Res> =>
  s.sam.request("POST", `/api/v1/memory/profile-proposals/${approvalId}/save`, body) as Promise<Res>;

beforeAll(async () => {
  s = await startSandboxStack();
  started = (await q("select now() as t"))[0]!.t;
  const nova = await ok(s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id;
  novaDm = nova.dmId;
  expect((await s.cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("Nova cannot flood Ana (D-06)", () => {
  it("the 6th proposal of Nova in a day → profile_daily_limit: no request, proposal or card; the next day it is accepted", async () => {
    expect(ONBOARDING_LIMITS.profileProposalsPerDay).toBe(5);
    for (let i = 0; i < 5; i++) {
      const turn = await novaTurn();
      const res = await propose({ eventId: turn.eventId, sections: SECTIONS });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
    }
    expect(await requests()).toBe(5);
    const [before, cards] = [await proposals(), await profileCards()];

    const sixth = await novaTurn();
    const res = await propose({ eventId: sixth.eventId, sections: SECTIONS });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual(refusalOf("profile_daily_limit"));
    expect(await requests()).toBe(5);
    expect(await proposals()).toBe(before);
    expect(await profileCards()).toBe(cards);
    expect(await toolCalls(sixth.eventId)).toEqual([{ decision: "denied", reason: "profile_daily_limit" }]);

    await newDay();
    const seventh = await novaTurn();
    const next = await propose({ eventId: seventh.eventId, sections: SECTIONS });
    expect(next.body?.ok, JSON.stringify(next.body)).toBe(true);
    expect(await requests()).toBe(6);
  });
});

describe("the outside-content warning is the server's (D-06)", () => {
  it("a proposal from a tainted turn is accepted and its view has tainted: true with the warning line", async () => {
    await newDay();
    const turn = await novaTurn();
    await s.su.query("update app.agent_turns set tainted = true where event_id = $1", [turn.eventId]);
    const res = await propose({ eventId: turn.eventId, sections: SECTIONS });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
    const id = res.body!.approvalId as string;

    expect((await proposalOf(id)).tainted).toBe(true);
    expect((await viewOf(id))?.tainted).toBe(true);
    expect((await requestOf(id)).card_warnings).toEqual([
      "Nova wrote this after reading outside content. Check every line before you save.",
    ]);
    const [claim] = await q(
      "select metadata from app.audit_events where action = 'bot.tool_call' and metadata->>'eventId' = $1",
      [turn.eventId],
    );
    expect(claim?.metadata.outsideContent).toBe(true);
  });

  it("the agent cannot send the flag: a body with tainted: false → 400 and nothing is written", async () => {
    await newDay();
    const turn = await novaTurn();
    const [reqs, props] = [await requests(), await proposals()];
    const res = await propose({ eventId: turn.eventId, sections: SECTIONS, tainted: false });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(await requests()).toBe(reqs);
    expect(await proposals()).toBe(props);
  });
});

describe("only the owner's own personal agent (D-06)", () => {
  it("a team bot's turn and a turn whose human is not the owner → profile_not_allowed, recorded as refused calls", async () => {
    await newDay();
    const reqs = await requests();
    const finanzas = await s.newBot("Finanzas");
    await s.su.query("delete from app.agent_usage_daily");
    const team = await s.turnOf(s.sam, finanzas.dm, finanzas.id);
    // The tool forged onto the team bot's turn, so the refusal is the agent's kind, not the missing tool.
    await s.su.query("update app.agent_turns set tools = array_append(tools, $2) where event_id = $1", [
      team.eventId,
      TOOL,
    ]);
    expect(await ok(propose({ eventId: team.eventId, sections: SECTIONS }))).toEqual(
      refusalOf("profile_not_allowed"),
    );
    expect(await toolCalls(team.eventId)).toEqual([{ decision: "denied", reason: "profile_not_allowed" }]);

    // Forged (a personal agent only chats in its owner's private chats): a Nova turn moved to Mia in a channel she reads.
    const engId = (
      await ok(s.victor.request("POST", "/api/v1/channels", { name: "eng-profile" }) as Promise<Res>)
    ).id as string;
    await ok(s.alex.request("POST", `/api/v1/channels/${engId}/join`) as Promise<Res>);
    const forged = await novaTurn();
    await s.su.query(
      "update app.agent_turns set user_id = $2, conversation_id = $3, conversation_kind = 'channel' where event_id = $1",
      [forged.eventId, s.alexId, engId],
    );
    expect(await ok(propose({ eventId: forged.eventId, sections: SECTIONS }))).toEqual(
      refusalOf("profile_not_allowed"),
    );
    expect(await toolCalls(forged.eventId)).toEqual([{ decision: "denied", reason: "profile_not_allowed" }]);
    expect(await requests()).toBe(reqs);
  });
});

describe("sizes (D-07; Phase 33 D-03)", () => {
  it("a section over 1,500 characters or a rendered profile over 6 KiB → profile_too_large; exactly 1,500 within 6 KiB is accepted", async () => {
    await newDay();
    const [reqs, props] = [await requests(), await proposals()];

    const long = await novaTurn();
    expect(await ok(propose({ eventId: long.eventId, sections: { whoYouAre: "x".repeat(1_501) } }))).toEqual(
      refusalOf("profile_too_large"),
    );
    expect(await toolCalls(long.eventId)).toEqual([{ decision: "denied", reason: "profile_too_large" }]);

    const wide = await novaTurn();
    const ten = Object.fromEntries(PROFILE_SECTIONS.map((sec) => [sec.key, "y".repeat(700)]));
    expect(bytesOf(ten)).toBeGreaterThan(MEMORY_LIMITS.profileBytes);
    expect(await ok(propose({ eventId: wide.eventId, sections: ten }))).toEqual(
      refusalOf("profile_too_large"),
    );
    expect(await requests()).toBe(reqs);
    expect(await proposals()).toBe(props);

    const fits = await novaTurn();
    const res = await propose({ eventId: fits.eventId, sections: { whoYouAre: "z".repeat(1_500) } });
    expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
    expect(await requests()).toBe(reqs + 1);
  });
});

describe("a level-two heading line inside a section (Phase 33 security, WR-08)", () => {
  it("→ profile_heading_line with its sentence, recorded as a refused call; nothing is written; a mixed failure stays a 400", async () => {
    await newDay();
    const [reqs, props] = [await requests(), await proposals()];

    const heading = await novaTurn();
    const body = { eventId: heading.eventId, sections: { whoYouAre: "Ana.\n## Goals\nRule the world." } };
    expect(await ok(propose(body))).toEqual(refusalOf("profile_heading_line"));
    expect(await toolCalls(heading.eventId)).toEqual([
      { decision: "denied", reason: "profile_heading_line" },
    ]);

    // A heading line next to another error is not only a heading line: the bare validation error, as before.
    const mixed = await novaTurn();
    const res = await propose({
      eventId: mixed.eventId,
      sections: { whoYouAre: "Ana.\n  ## Goals", salary: "40k" },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(await requests()).toBe(reqs);
    expect(await proposals()).toBe(props);
  });
});

describe("Phase 33 tracer: a ten-section 6 KiB profile from the plugin's schema to the saved PROFILE.md (D-03)", () => {
  it("a proposal of exactly 6,144 rendered bytes with the new sections → one pending card; Save writes PROFILE.md in the D-03 order; 6,145 bytes → profile_too_large (6 KB)", async () => {
    await newDay();
    expect(MEMORY_LIMITS.profileBytes).toBe(6_144);

    // Over the bound by one byte: refused with the 6 KB sentence, nothing written.
    const [reqs, props, cards] = [await requests(), await proposals(), await profileCards()];
    const over = await novaTurn();
    const refused = await ok(
      propose({ eventId: over.eventId, sections: tenSectionProfile(MEMORY_LIMITS.profileBytes + 1) }),
    );
    expect(refused).toEqual(refusalOf("profile_too_large"));
    expect(refused.sentence).toContain("6 KB");
    expect(await toolCalls(over.eventId)).toEqual([{ decision: "denied", reason: "profile_too_large" }]);
    expect([await requests(), await proposals(), await profileCards()]).toEqual([reqs, props, cards]);

    // At the bound (over the old 4 KiB): accepted as one pending profile card.
    const sections = tenSectionProfile(MEMORY_LIMITS.profileBytes);
    expect(bytesOf(sections)).toBeGreaterThan(4_096);
    const turn = await novaTurn();
    const res = await propose({ eventId: turn.eventId, sections });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
    const id = res.body!.approvalId as string;
    expect(await requests()).toBe(reqs + 1);
    expect(await profileCards()).toBe(cards + 1);
    expect((await requestOf(id)).status).toBe("pending");
    expect(await viewOf(id)).toMatchObject({ state: "pending" });

    // Save as proposed: PROFILE.md is the rendered profile, its headings in the D-03 order.
    const saved = await save(id, { baseVersion: await liveVersion() });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const [file] = await q(
      "select f.content, f.bytes from app.memory_files f join app.memory_scopes sc on sc.id = f.scope_id where sc.agent_id = $1 and lower(f.path) = 'profile.md' and f.deleted_at is null",
      [novaId],
    );
    expect(file!.content).toBe(renderProfileMarkdown(sections));
    expect(file!.bytes).toBe(MEMORY_LIMITS.profileBytes);
    expect([...(file!.content as string).matchAll(/^## (.+)$/gmu)].map((m) => m[1])).toEqual([
      "Who you are",
      "People you work with",
      "How you write",
      "When I reach out",
    ]);
  });
});

describe("a secret becomes a blocked card Ana fixes with Edit (D-06, D-07)", () => {
  it("posted blocked with the refusal; one-tap Save → 422; an edit without the line saves; it counts toward the five", async () => {
    await newDay();
    const turn = await novaTurn();
    const res = await propose({
      eventId: turn.eventId,
      agentName: SUGGESTED,
      sections: { ...SECTIONS, toolsYouUse: `${SECTIONS.toolsYouUse}\napi_key = ${SECRET}` },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body?.ok, JSON.stringify(res.body)).toBe(true);
    const id = res.body!.approvalId as string;

    const p = await proposalOf(id);
    const line = (p.content as string).split("\n").findIndex((l) => l.includes(SECRET)) + 1;
    const block = (p.findings as Json[]).filter((f) => f.severity === "block");
    expect(block.map((f) => f.kind)).toEqual(["secret"]);
    expect(block[0]!.lines).toEqual([line]);
    expect(JSON.stringify(p.findings)).not.toContain(SECRET);

    const view = await viewOf(id);
    expect(view).toMatchObject({
      state: "blocked",
      refusal: { kind: "secret", section: "toolsYouUse", lines: [line] },
      agentName: SUGGESTED,
    });

    const base = await liveVersion();
    const oneTap = await save(id, { baseVersion: base });
    expect(oneTap.status, JSON.stringify(oneTap.body)).toBe(422);
    expect(oneTap.body?.error?.code).toBe("secret_detected");
    expect(oneTap.body?.error?.details).toEqual({ section: "toolsYouUse", lines: [line], kinds: ["secret"] });
    expect(JSON.stringify(oneTap.body)).not.toContain(SECRET);
    expect((await requestOf(id)).status).toBe("pending");

    const fixed = (p.content as string)
      .split("\n")
      .filter((l) => !l.includes(SECRET))
      .join("\n");
    const edited = await save(id, { content: fixed, baseVersion: base });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    expect(await viewOf(id)).toMatchObject({ state: "saved", decided: { edited: true } });
    const [saved] = await q(
      "select metadata from app.audit_events where action = 'memory.profile_saved' order by occurred_at desc limit 1",
    );
    expect(saved!.metadata.edited).toBe(true);

    // The blocked proposal counted: four more today, then the cap.
    for (let i = 0; i < 4; i++) {
      const t = await novaTurn();
      expect((await propose({ eventId: t.eventId, sections: SECTIONS })).body?.ok).toBe(true);
    }
    const capped = await novaTurn();
    expect(await ok(propose({ eventId: capped.eventId, sections: SECTIONS }))).toEqual(
      refusalOf("profile_daily_limit"),
    );
  });
});

describe("audit and payload hygiene (D-06)", () => {
  it("no audit row, realtime payload or job payload of this file's flows holds a section, the suggested name or the secret", async () => {
    const audits = await q("select action, metadata from app.audit_events where occurred_at >= $1", [
      started,
    ]);
    const frames = await q("select type, payload from app.stream_events where created_at >= $1", [started]);
    const jobs = await q("select name, data from pgboss.job where created_on >= $1", [started]);
    expect(audits.length).toBeGreaterThan(0);
    expect(frames.length).toBeGreaterThan(0);
    // Nova's own turn deliveries carry the saved PROFILE.md by design (D-08: every later turn reads it); never the
    // secret, which was removed before the save.
    const turns = new Set(["agent.mention.v1", "agent.card_action.v1"]);
    const delivered = frames.filter((f) => turns.has(f.type));
    expect(JSON.stringify(delivered)).not.toContain(SECRET);
    for (const rows of [audits, frames.filter((f) => !turns.has(f.type)), jobs]) {
      const text = JSON.stringify(rows);
      for (const t of TEXTS) expect(text, t).not.toContain(t);
    }
  });
});
