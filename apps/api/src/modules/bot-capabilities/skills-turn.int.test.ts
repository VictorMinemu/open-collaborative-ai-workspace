import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  BOOTSTRAP_TOOL_NAMES,
  BUILTIN_TOOLS,
  PERSONAL_WORK_TOOL_NAMES,
  TURN_CATALOG_TOOLS_MAX,
  TURN_PLATFORM_RESERVE,
  TURN_TOOLS_MAX,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { onboardingEventId } from "../agent-channel/onboarding-turns";

/**
 * 07.26-27 Task 1 (AGS4-03; D-21, D-22, D-36): every bot turn that offers `ocw_skill_read` names OCW's listed system
 * skills (`turn.skills`, the plugin's `available_skills` block): a personal agent's DM turn, a team bot's channel turn,
 * an automation run turn and the consulted bot's turn of a consult hop. The internal `onboarding` skill is never listed
 * (an interview turn carries it only in `turn.onboarding`), the HR agent's locked turn carries no listing, and on a full
 * catalog the platform tools keep their reserved slots (`TURN_PLATFORM_RESERVE`, `TURN_CATALOG_TOOLS_MAX`,
 * pinned here where turns are built). Real PostgreSQL, Redis and pg-boss; jobs drained by hand.
 *
 * Cast (on `startSandboxStack`): Ana = `s.sam` (standard member) with her personal agent Nova; Sam (admin) = `s.victor`,
 * who creates the team bot Finanzas; Scout (the stack's team bot) is the bot Finanzas consults.
 */

let s: SandboxStack;
let novaId: string;
let novaDm: string;
let finanzasId: string;
let financeId: string;
let aboutDescription: string;

const core = () => s.stack.built.core;
const ana = () => s.sam;
const sam = () => s.victor;
const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];

/** A shipped SKILL.md's own description line (read from the file, not through the loader). */
function shippedDescription(name: string): string {
  const text = readFileSync(new URL(`../skills/system/${name}/SKILL.md`, import.meta.url), "utf8");
  const line = /^description:\s*(.+)$/mu.exec(text)?.[1]?.trim();
  if (!line) throw new Error(`${name} has no description`);
  return line;
}

const listing = () => [
  { name: "about-ocw", description: aboutDescription },
  { name: "ocw-memory", description: shippedDescription("ocw-memory") },
];

/**
 * The tools `assemble` adds before the catalog on some turns only (an asker who may start Work Zone sessions or propose
 * automations, a one-person DM's memory writes, a board channel): the bot sheet's `toolsOverLimit` counts against a
 * channel turn without them, so each takes one more catalog slot on the turns that carry it.
 */
const TURN_SCOPED_CATALOG_SLOTS: string[] = [
  BUILTIN_TOOLS.memorySave,
  BUILTIN_TOOLS.memoryWrite,
  BUILTIN_TOOLS.workZoneProjects,
  BUILTIN_TOOLS.startWorkZone,
  BUILTIN_TOOLS.automationPropose,
  BUILTIN_TOOLS.boardCard,
  BUILTIN_TOOLS.recordUpdate,
];

/** `agentId`'s one `agent.mention.v1` for one message. */
async function deliveryOf(messageId: string, agentId: string): Promise<Json> {
  const rows = await q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
    [`cell:${s.orgA}`, messageId, agentId],
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.payload as Json;
}

/** `who` mentions `botId` in a channel (in a thread when `threadRootId`); the delivered turn. */
async function mentionIn(
  who: TestClient,
  conversationId: string,
  botId: string,
  threadRootId?: string,
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
      body: `@finanzas how are the books? ${randomUUID().slice(0, 6)}`,
      mentions: [{ kind: "agent", id: botId }],
      ...(threadRootId ? { threadRootId } : {}),
    }) as Promise<Res>,
  );
  return deliveryOf(msg.id as string, botId);
}

/** Ana's DM turn with Nova. */
async function novaTurn(): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  return s.turnOf(ana(), novaDm, novaId);
}

/** Every `agent.mention.v1` and `agent.automation_run.v1` payload on organization A's cell stream. */
const allTurnEvents = async () =>
  (
    await q(
      "select payload from app.stream_events where stream_id = $1 and type in ('agent.mention.v1', 'agent.automation_run.v1') order by seq",
      [`cell:${s.orgA}`],
    )
  ).map((r) => r.payload as Json);

beforeAll(async () => {
  s = await startSandboxStack();
  aboutDescription = shippedDescription("about-ocw");

  const nova = await ok(ana().request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;

  finanzasId = (
    await ok(
      sam().request("POST", "/api/v1/agents", {
        name: "Finanzas",
        username: "finanzas",
        instructions: "You keep the books.",
        modelProvider: "mock",
        modelId: "mock-1",
      }) as Promise<Res>,
    )
  ).id as string;
  await s.su.query("update app.agents set status = 'ready' where id = any($1::uuid[])", [
    [novaId, finanzasId, s.scoutId],
  ]);

  // #finanzas: Finanzas and Scout (the bot it consults); Ana joins it.
  financeId = (
    await ok(
      sam().request("POST", "/api/v1/channels", { name: "finanzas", visibility: "public" }) as Promise<Res>,
    )
  ).id as string;
  for (const id of [finanzasId, s.scoutId]) {
    await ok(
      sam().request("POST", `/api/v1/channels/${financeId}/members`, { kind: "agent", id }) as Promise<Res>,
    );
  }
  await ok(ana().request("POST", `/api/v1/channels/${financeId}/join`) as Promise<Res>);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

describe("every bot turn lists about-ocw and offers ocw_skill_read (D-21, D-22)", () => {
  it("the description is the shipped SKILL.md's", () => {
    expect(aboutDescription.length).toBeGreaterThan(20);
    expect(aboutDescription.length).toBeLessThanOrEqual(300);
  });

  it("a personal agent's DM turn (Ana with Nova)", async () => {
    const ev = await novaTurn();
    expect(ev.turn.skills).toEqual(listing());
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.skillRead);
  });

  it("a team bot's channel turn (Ana with Finanzas in #finanzas)", async () => {
    const ev = await mentionIn(ana(), financeId, finanzasId);
    expect(ev.turn.skills).toEqual(listing());
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.skillRead);
  });

  it("an automation run turn of Finanzas (Run now, drained)", async () => {
    const automation = (
      await ok(
        sam().request("POST", "/api/v1/automations", {
          name: "Month close",
          agentId: finanzasId,
          instructions: "Summarise the month's open invoices.",
          trigger: { kind: "schedule", schedule: { cron: "0 9 1 * *", timeZone: "Europe/Madrid" } },
          target: { kind: "channel", conversationId: financeId },
        }) as Promise<Res>,
        201,
      )
    ).automation as Json;
    await s.su.query("delete from app.agent_usage_daily");
    const runId = (
      await ok(sam().request("POST", `/api/v1/automations/${automation.id}/run`) as Promise<Res>, 202)
    ).runId as string;
    await core().jobs.drain("automation.fire");
    const events = await q(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.automation_run.v1' and payload->'automationRun'->>'runId' = $2",
      [`cell:${s.orgA}`, runId],
    );
    expect(events).toHaveLength(1);
    const ev = events[0]!.payload as Json;
    expect(ev.agent.id).toBe(finanzasId);
    expect(ev.turn.skills).toEqual(listing());
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.skillRead);
  });

  it("the consulted bot's turn of a consult hop (Finanzas asks Scout for Ana)", async () => {
    // The organization switch "Bots may consult each other" (one `everyone` allow row).
    const rule = await ok(
      sam().request("POST", "/api/v1/permission-rules", {
        permission: "agent.message",
        subjectKind: "everyone",
        subjectId: null,
        effect: "allow",
      }) as Promise<Res>,
    );
    try {
      const rootId = (
        await ok(
          ana().request("POST", `/api/v1/conversations/${financeId}/messages`, {
            body: "Supplier invoices",
          }) as Promise<Res>,
        )
      ).id as string;
      const asker = await mentionIn(ana(), financeId, finanzasId, rootId);
      expect(asker.turn.tools).toContain(BUILTIN_TOOLS.consultAgent);
      const r = await s.cell("/consultations", {
        eventId: asker.eventId,
        agentId: finanzasId,
        target: s.scoutId,
        question: "Did the supplier invoice arrive?",
        idempotencyKey: `${asker.eventId}:consult:0`,
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const consulted = await deliveryOf(r.body?.questionMessageId as string, s.scoutId);
      expect(consulted.origin).toMatchObject({ agent: { id: finanzasId }, mode: "consult" });
      expect(consulted.turn.skills).toEqual(listing());
      expect(consulted.turn.tools).toContain(BUILTIN_TOOLS.skillRead);
    } finally {
      await ok(sam().request("DELETE", `/api/v1/permission-rules/${rule.id}`) as Promise<Res>);
    }
  });

  it("the HR agent's locked turn carries neither the listing nor the tool", async () => {
    await s.su.query(
      `insert into app.hr_settings (organization_id, agent_id) values ($1, $2)
       on conflict (organization_id) do update set agent_id = excluded.agent_id`,
      [s.orgA, finanzasId],
    );
    try {
      const ev = await mentionIn(ana(), financeId, finanzasId);
      expect(ev.turn.tools).not.toContain(BUILTIN_TOOLS.skillRead);
      expect(ev.turn.skills).toBeUndefined();
      for (const name of PERSONAL_WORK_TOOL_NAMES) expect(ev.turn.tools).not.toContain(name);
    } finally {
      await s.su.query("update app.hr_settings set agent_id = null where organization_id = $1", [s.orgA]);
    }
  });
});

describe("the onboarding skill is never listed (D-21, T-0726-27-T)", () => {
  it("Nova's interview turn carries onboarding only in turn.onboarding; its listing is about-ocw alone", async () => {
    const [row] = await q("select id, runs from app.agent_onboarding where agent_id = $1", [novaId]);
    expect(row).toBeDefined();
    // The real start: the job delivers the first interview turn on its anchor. Ana's earlier DM turns in this file
    // already counted as interview turns, and the job anchors only a run nobody has written in yet (meeting
    // 2026-12-28), so the run reads as untouched first.
    await s.su.query("update app.agent_onboarding set turns = 0 where id = $1", [row!.id]);
    await s.su.query(
      "update pgboss.job set start_after = now() where name = 'agent.onboarding_start' and state in ('created', 'retry')",
    );
    await core().jobs.drain("agent.onboarding_start");
    const [start] = await q(
      "select payload from app.stream_events where stream_id = $1 and payload->>'eventId' = $2",
      [`cell:${s.orgA}`, onboardingEventId(row!.id as string, Number(row!.runs))],
    );
    expect(start).toBeDefined();
    const ev = start!.payload as Json;
    expect(ev.turn.onboarding.skill.name).toBe("onboarding");
    for (const name of PERSONAL_WORK_TOOL_NAMES) expect(ev.turn.tools).not.toContain(name);
    expect(ev.turn.skills).toEqual(listing());
    expect(ev.turn.tools).toContain(BUILTIN_TOOLS.skillRead);
  });

  it("no turn delivered in this file names onboarding in its listing", async () => {
    const events = await allTurnEvents();
    expect(events.length).toBeGreaterThanOrEqual(6);
    for (const ev of events) {
      const names = ((ev.turn?.skills ?? []) as Json[]).map((x) => x.name);
      expect(names).not.toContain("onboarding");
      // A listing never comes without its tool.
      if (names.length > 0) expect(ev.turn.tools).toContain(BUILTIN_TOOLS.skillRead);
    }
  });
});

describe("ocw_skill_find only on a personal agent's private turns for its owner (07.45-18; D-23, D-35)", () => {
  const FIND = BUILTIN_TOOLS.skillFind;
  const offered = (ev: Json) => {
    expect(ev.turn.tools).toContain(FIND);
    expect(ev.turn.skillCatalogHint).toBe(true);
  };
  const notOffered = (ev: Json) => {
    expect(ev.turn.tools).not.toContain(FIND);
    expect(ev.turn.skillCatalogHint).toBeUndefined();
  };
  /** A new agent chat of Ana with Nova (its first turn is delivered on creation). */
  const newChat = async (): Promise<string> => {
    await s.su.query("delete from app.agent_usage_daily");
    return (
      await ok(
        ana().request("POST", `/api/v1/agents/${novaId}/chats`, {
          body: `a new topic ${randomUUID().slice(0, 6)}`,
        }) as Promise<Res>,
      )
    ).chat.id as string;
  };

  it("Ana's DM with Nova offers it and marks the listing", async () => {
    offered(await novaTurn());
  });

  it("Ana's agent chat with Nova offers it", async () => {
    const chat = await newChat();
    await s.su.query("delete from app.agent_usage_daily");
    offered(await s.turnOf(ana(), chat, novaId));
  });

  it("a tainted agent chat of Ana keeps it (the route decides)", async () => {
    const chat = await newChat();
    await s.su.query("update app.agent_chats set tainted = true where conversation_id = $1", [chat]);
    await s.su.query("delete from app.agent_usage_daily");
    const ev = await s.turnOf(ana(), chat, novaId);
    expect(ev.turn.tainted).toBe(true);
    offered(ev);
  });

  it("a team bot's channel turn and a team bot's one-person DM never carry it", async () => {
    notOffered(await mentionIn(ana(), financeId, finanzasId));
    await s.su.query("delete from app.agent_usage_daily");
    notOffered(await s.turnOf(ana(), s.samDm, s.scoutId));
  });

  it("a shared chat (Ana's group DM with Alex and Nova) never carries it", async () => {
    const res = (await ana().request("POST", "/api/v1/dms", {
      participants: [
        { kind: "user", id: s.alexId },
        { kind: "agent", id: novaId },
      ],
    })) as Res;
    // A personal agent never joins a shared chat (structural); forced in by hand, its turn there is still not offered it.
    expect(res.status).toBe(409);
    const chat = novaDm;
    await s.su.query(
      `insert into app.conversation_members (organization_id, conversation_id, member_kind, member_id)
       values ($1, $2, 'user', $3)`,
      [s.orgA, chat, s.alexId],
    );
    try {
      await s.su.query("delete from app.agent_usage_daily");
      notOffered(await s.turnOf(ana(), chat, novaId));
    } finally {
      await s.su.query("delete from app.conversation_members where conversation_id = $1 and member_id = $2", [
        chat,
        s.alexId,
      ]);
    }
  });

  it("a member whose module access denies skill.use is not offered it", async () => {
    const setSkills = (enabled: boolean) =>
      ok(
        sam().request("PUT", "/api/v1/module-access", {
          module: "skills",
          scopeUnitId: null,
          subject: { kind: "user", userId: s.samId },
          enabled,
        }) as Promise<Res>,
      );
    await setSkills(false);
    try {
      notOffered(await novaTurn());
    } finally {
      await setSkills(true);
    }
    offered(await novaTurn());
  });
});

describe("the catalog ceiling equals the pinned TURN_CATALOG_TOOLS_MAX (D-36, T-0726-27-D)", () => {
  // 07.27-03 reserved one more slot for `ocw_skill_draft` (D-11), which 07.27-10 offers on every bot's turn; 07.41-07
  // reserved two more for `ocw_connect` and `ocw_connections` (D-01). 07.44 adds `ocw_api_draft`. The four personal
  // work tools keep their own slots (six with ADR-0150's and ADR-0161's). 07.45 (D-23, D-36) reserves `ocw_skill_find`;
  // ADR-0151 `ocw_teammate`; Phase 34 (D-03) the two personal WhatsApp tools;
  // ADR-0173 the two for made apps; ADR-0185 `ocw_computer`.
  it("the reserve is 78 and the catalog ceiling 50 of the provider's 128", () => {
    expect(TURN_PLATFORM_RESERVE).toBe(78);
    expect(TURN_CATALOG_TOOLS_MAX).toBe(50);
    expect(TURN_TOOLS_MAX).toBe(128);
  });

  it("with 140 catalog tools, Finanzas's and Nova's turns keep the 07.26 tools; every granted tool is offered or counted", async () => {
    const bulkId = randomUUID();
    const safe = `bulk${randomUUID().slice(0, 6)}`;
    await s.su.query(
      `insert into app.mcp_servers (id, organization_id, name, safe_name, transport, url, status, auth_mode, personal_allowed)
       values ($1, $2, 'Bulk', $3, 'streamable-http', $4, 'ready', 'org_secret', true)`,
      [bulkId, s.orgA, safe, `https://${safe}.example.test/mcp`],
    );
    const names = Array.from({ length: 140 }, (_, i) => `${safe}__t${String(i).padStart(3, "0")}`);
    try {
      for (const name of names) {
        await s.su.query(
          "insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name, read_only) values ($1, $2, $3, $4, true)",
          [s.orgA, bulkId, name.slice(safe.length + 2), name],
        );
      }
      const grants = names.map((tool) => ({ sourceKind: "mcp", sourceId: bulkId, tool }));

      /** The full turn keeps the reserved tools and accounts for every granted catalog tool. */
      const expectFull = async (ev: Json, client: TestClient, botId: string, reserved: string[]) => {
        const tools = ev.turn.tools as string[];
        expect(tools.length).toBeLessThanOrEqual(TURN_TOOLS_MAX);
        for (const name of reserved) expect(tools).toContain(name);
        const withheld = (ev.turn.withheld ?? []) as Json[];
        for (const name of BOOTSTRAP_TOOL_NAMES) {
          expect(withheld.map((w) => w.tool)).not.toContain(name);
        }
        expect(ev.turn.skills).toEqual(listing());
        // The catalog fills its share in order; the 07.26 tools sit in reserved slots, so none was evicted for them.
        const kept = names.filter((n) => tools.includes(n));
        expect(kept.length).toBeGreaterThan(0);
        expect(kept.length).toBeLessThanOrEqual(TURN_CATALOG_TOOLS_MAX);
        expect(kept).toEqual(names.slice(0, kept.length));
        const full = withheld.filter((w) => w.reason === "turn_full" && names.includes(w.tool)).length;
        expect(full).toBe(0);
        // Never silently lost: offered, withheld as turn_full, or counted by the bot sheet (`toolsOverLimit`). The
        // sheet counts against a channel turn's baseline; the turn-scoped tools `assemble` adds before the catalog on
        // this asker's turn (Work Zone and automation proposals, a DM's memory writes, a board's tools) each take one
        // more catalog slot, exactly.
        const view = await ok(client.request("GET", `/api/v1/agents/${botId}/capabilities`) as Promise<Res>);
        expect(view.toolsOverLimit).toBeGreaterThanOrEqual(names.length - TURN_CATALOG_TOOLS_MAX);
        const turnScoped = tools.filter((t) => TURN_SCOPED_CATALOG_SLOTS.includes(t)).length;
        expect(kept.length + full + (view.toolsOverLimit as number) + turnScoped).toBe(names.length);
      };

      await ok(
        sam().request("PATCH", `/api/v1/agents/${finanzasId}/capabilities`, {
          tools: grants,
        }) as Promise<Res>,
      );
      const team = await mentionIn(ana(), financeId, finanzasId);
      await expectFull(team, sam(), finanzasId, [BUILTIN_TOOLS.skillRead, BUILTIN_TOOLS.connectorFind]);
      // The profile tool is a personal agent's, for its owner only.
      expect(team.turn.tools).not.toContain(BUILTIN_TOOLS.profilePropose);
      for (const name of PERSONAL_WORK_TOOL_NAMES) expect(team.turn.tools).not.toContain(name);

      await ok(
        ana().request("PATCH", `/api/v1/agents/${novaId}/capabilities`, { tools: grants }) as Promise<Res>,
      );
      const personal = await novaTurn();
      await expectFull(personal, ana(), novaId, [
        BUILTIN_TOOLS.skillRead,
        BUILTIN_TOOLS.connectorFind,
        BUILTIN_TOOLS.profilePropose,
        ...PERSONAL_WORK_TOOL_NAMES,
        // 07.45-18 (D-23): the catalog find keeps its reserved slot on a full owner turn.
        BUILTIN_TOOLS.skillFind,
      ]);
      expect(team.turn.tools).not.toContain(BUILTIN_TOOLS.skillFind);
    } finally {
      await s.su.query("delete from app.mcp_servers where id = $1", [bulkId]);
    }
  });
});
