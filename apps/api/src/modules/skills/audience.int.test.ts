import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, SKILL_SENTENCES, type SkillRefusalCode } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { finishFixtureTurns, TestClient } from "../../testing";
import { type FakeModel, startFakeModel, withoutTitles } from "../../testing-ai";
import { eventually, FakeDevice } from "../../testing-device";
import {
  type CanarySkills,
  canaryTokenOf,
  type Json,
  ok,
  type Res,
  type SkillsStack,
  seedCanarySkills,
  seedMembership,
  seedSkill,
  seedUnit,
  startSkillsStack,
} from "../../testing-skills";
import { CLAUDE_CATALOG, grantWorkHost, pairDevice, shareDevice } from "../../testing-workzone";
import { inflateEntry, readZipEntries } from "../assistant-import/zip-core.mjs";

/**
 * 07.27-29 Task 1 (D-06, D-21, D-22, D-37; SKL-05, SKL-08): the audience canary matrix. A skill reaches a turn only when
 * every reader of that turn may read it, on every delivery surface: the bot's listing (`turn.skills`) and its
 * `ocw_skill_read` answers, the AI chat's `available_skills` block and `read_skill` answers, and the Work Zone session's
 * bundle (names and files). Each canary's `SKILL.md` carries a fixed token (`canaryTokenOf`), so presence and absence
 * are asserted by token. A refused bot read answers `skill_audience_too_wide` only when the turn's human may read the
 * skill (`skillAccess`), else `skill_not_found`, so existence never leaks. A final scan proves no token reached an audit
 * row, a tool-call ledger row or a stream event outside the conversation allowed to see it.
 *
 * Real PostgreSQL, Redis, Garage and pg-boss; the in-process fake model; the cell through its bearer token; a fake
 * device whose hello announces skills.
 *
 * Cast (testing-skills): organization A: Sam (admin, in no Sales unit; an admin maintains team and company skills, D-05,
 * so he reads canary-team), Ana and Mia (standard, Sales; developers here so they can pair devices), Lia (lead of
 * Sales), Pia (standard, in no unit); organization B: Leo. Nova is Ana's personal agent (its skills are Ana's, D-22);
 * Herald is a team bot of Sales (company and Sales mandatory skills). Canaries (`seedCanarySkills`): canary-personal
 * (Ana's, installed for Ana), canary-team (Sales, required for Sales), canary-company (company, required for all).
 */

const CELL_TOKEN = "ocw-test-cell-token-audience-0123456789abcdef";
const CANARIES = ["canary-company", "canary-personal", "canary-team"] as const;
type Canary = (typeof CANARIES)[number];

let fake: FakeModel;
let s: SkillsStack;
let canaries: CanarySkills;

let piaId: string;
let novaId: string;
let novaDm: string;
let novaChat: string;
let heraldId: string;
let heraldHandle: string;
let withMia: string;
let publicRoom: string;
let withPia: string;
let withSam: string;
let tokenB: string;
let miaDevice: FakeDevice | null = null;

const q = async (text: string, values: unknown[] = []) => (await s.su.query(text, values)).rows as Json[];
const refusalOf = (code: SkillRefusalCode) => ({ ok: false, code, sentence: SKILL_SENTENCES[code] });

/** POST to the Agent Channel with a cell token (organization A's by default). */
async function cell(path: string, body: unknown, token = CELL_TOKEN): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

/** `who` writes `body` in `conversationId`; answers `agentId`'s delivered turn (its `agent.mention.v1` payload). */
async function turnIn(
  who: TestClient,
  conversationId: string,
  agentId: string,
  body = `which skill? ${randomUUID().slice(0, 6)}`,
  org = s.orgA,
): Promise<Json> {
  await s.su.query("delete from app.agent_usage_daily");
  await finishFixtureTurns(s.stack, s.su, conversationId);
  const msg = await ok(
    who.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body }) as Promise<Res>,
  );
  const rows = await q(
    "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
    [`cell:${org}`, msg.id, agentId],
  );
  expect(rows, `one delivered turn of ${agentId}`).toHaveLength(1);
  return rows[0]!.payload as Json;
}

const read = (ev: Json, name: string, token?: string) =>
  cell("/skills/read", { eventId: ev.eventId, name }, ...(token ? [token] : []));
const listedCanaries = (ev: Json): string[] =>
  ((ev.turn.skills ?? []) as Json[]).map((x) => x.name as string).filter((n) => n.startsWith("canary-"));

/** A member of organization A who joins through Sam's invitation (standard role, no unit). */
async function join(email: string, name: string): Promise<[TestClient, string]> {
  const inv = await ok(
    s.sam.request("POST", "/api/v1/invitations", { email, role: "standard" }) as Promise<Res>,
  );
  const c = new TestClient(s.stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
      name,
      password: "another-long-password",
    }) as Promise<Res>,
  );
  return [c, acc.user.id as string];
}

/** A private channel Sam creates with `users` and Herald as members. */
async function channel(visibility: "private" | "public", users: string[]): Promise<string> {
  const id = (
    await ok(
      s.sam.request("POST", "/api/v1/channels", {
        name: `aud-${randomUUID().slice(0, 6)}`,
        visibility,
      }) as Promise<Res>,
    )
  ).id as string;
  for (const [kind, member] of [...users.map((u) => ["user", u] as const), ["agent", heraldId] as const]) {
    const res = await s.sam.request("POST", `/api/v1/channels/${id}/members`, { kind, id: member });
    // Sam created the channel, so he is already its member.
    if (!(kind === "user" && member === s.samId)) expect(res.status, JSON.stringify(res.body)).toBe(200);
  }
  return id;
}

beforeAll(async () => {
  fake = await startFakeModel();
  s = await startSkillsStack({
    storage: true,
    env: {
      OCW_CELL_TOKEN: CELL_TOKEN,
      OCW_CHATGPT_API_BASE_URL: `${fake.baseUrl}/v1`,
      OCW_CHATGPT_AUTH_BASE_URL: `${fake.baseUrl}/siwc`,
      OCW_AI_MOCK_BASE_URL: `${fake.baseUrl}/v1`,
      OCW_AI_SEARXNG_URL: fake.baseUrl,
      OCW_AI_SEND_RATE_LIMIT_PER_MINUTE: "600",
    },
  });
  canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  // Pairing a device is developer and up (`device.pair`); Ana and Mia join as standard members.
  await s.su.query(
    "update app.org_members set role = 'developer' where organization_id = $1 and user_id = any($2)",
    [s.orgA, [s.anaId, s.miaId]],
  );
  [, piaId] = await join("pia-skills@example.test", "Pia Ops");

  // Nova: Ana's personal agent, ready, with its DM and one agent chat.
  const nova = await ok(s.ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>);
  novaId = nova.agent.id as string;
  novaDm = nova.dmId as string;
  expect((await cell(`/agents/${novaId}/status`, { status: "ready" })).status).toBe(200);
  await s.su.query("delete from app.agent_usage_daily");
  novaChat = (
    await ok(s.ana.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "Let's work" }) as Promise<Res>)
  ).chat.id as string;

  // Herald: a team bot of Sales. A personal skill installed on it by a direct write never loads (D-22, the DB rule).
  heraldHandle = `herald${randomUUID().slice(0, 6)}`;
  heraldId = (
    await ok(
      s.sam.request("POST", "/api/v1/agents", {
        name: "Herald",
        username: heraldHandle,
        instructions: "You are Herald.",
        modelProvider: "mock",
        modelId: "mock-1",
        unitId: s.sales,
      }) as Promise<Res>,
    )
  ).id as string;
  await s.su.query(
    `insert into app.skill_installs (organization_id, skill_id, subject, subject_id, channel, mandatory, installed_by)
     values ($1, $2, 'agent', $3, 'stable', false, $4)`,
    [s.orgA, canaries.personal.skillId, heraldId, s.anaId],
  );

  withMia = await channel("private", [s.anaId, s.miaId]);
  publicRoom = await channel("public", [s.anaId]);
  withPia = await channel("private", [s.anaId, piaId]);
  withSam = await channel("private", [s.anaId, s.samId]);

  // Organization B: its own cell token, Sales and the same canary names.
  tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
  await s.su.query(
    "insert into app.agent_credentials (organization_id, kind, token_hash) values ($1, 'channel_plugin', $2)",
    [s.orgB, sha256Hex(tokenB)],
  );
  const salesB = await seedUnit(s.su, { org: s.orgB, name: "Sales", createdBy: s.leoId });
  await seedMembership(s.su, { org: s.orgB, unitId: salesB, userId: s.leoId });
  await seedSkill(s.su, {
    org: s.orgB,
    ownerUserId: s.leoId,
    scope: "org",
    name: "leo-company",
    install: { subject: "org", subjectId: null, mandatory: true },
  });
}, 300_000);

afterAll(async () => {
  await miaDevice?.close().catch(() => {});
  await s?.stop();
  await fake?.stop();
});

/** The bot conversations of the matrix and the canaries every one of their readers may read. */
const BOT_CASES: Array<{
  label: string;
  conv: () => string;
  agent: () => string;
  mention: boolean;
  expected: Canary[];
}> = [
  {
    label: "Ana's 1:1 DM with Nova",
    conv: () => novaDm,
    agent: () => novaId,
    mention: false,
    expected: ["canary-company", "canary-personal", "canary-team"],
  },
  {
    label: "Ana's agent chat with Nova",
    conv: () => novaChat,
    agent: () => novaId,
    mention: false,
    expected: ["canary-company", "canary-personal", "canary-team"],
  },
  {
    label: "a private channel with Mia",
    conv: () => withMia,
    agent: () => heraldId,
    mention: true,
    expected: ["canary-company", "canary-team"],
  },
  {
    label: "a public channel",
    conv: () => publicRoom,
    agent: () => heraldId,
    mention: true,
    expected: ["canary-company"],
  },
  {
    label: "a private channel with Pia (in no Sales unit)",
    conv: () => withPia,
    agent: () => heraldId,
    mention: true,
    expected: ["canary-company"],
  },
  {
    label: "a private channel with Sam (an admin maintains team skills, D-05)",
    conv: () => withSam,
    agent: () => heraldId,
    mention: true,
    expected: ["canary-company", "canary-team"],
  },
];

describe("the canary matrix: each token appears exactly where every reader may read the skill (D-06, D-21, D-22)", () => {
  for (const c of BOT_CASES) {
    it(`bot turn in ${c.label}: lists and reads ${c.expected.join(", ")}; every other canary is refused as too wide`, async () => {
      const body = c.mention ? `@${heraldHandle} which skill?` : "which skill?";
      const ev = await turnIn(s.ana, c.conv(), c.agent(), body);
      expect(listedCanaries(ev).sort()).toEqual([...c.expected].sort());
      for (const name of CANARIES) {
        const res = await read(ev, name);
        expect(res.status, name).toBe(200);
        if (c.expected.includes(name)) {
          expect(res.body, name).toMatchObject({ ok: true, name });
          expect(String(res.body?.text), name).toContain(canaryTokenOf(name));
        } else {
          // Ana reads every canary, so the refusal may say why; the text never comes back.
          expect(res.body, name).toEqual(refusalOf("skill_audience_too_wide"));
        }
      }
      // A name nobody has answers not found on every conversation.
      expect((await read(ev, `no-such-${randomUUID().slice(0, 6)}`)).body).toEqual(
        refusalOf("skill_not_found"),
      );
    });
  }

  it("a shared AI chat with Mia lists and reads canary-team and canary-company, never canary-personal", async () => {
    const created = await ok(
      s.ana.request("POST", "/api/v1/ai-chats", {
        clientMessageId: `cm-${randomUUID()}`,
        body: "Plan the week",
        model: { backend: "mock", provider: "mock", modelId: "mock-1" },
        settings: { tools: { web: false, skills: true } },
      }) as Promise<Res>,
      201,
    );
    const chatId = created.chat.id as string;
    aiChatId = chatId;
    await idle(chatId);
    await ok(
      s.ana.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "user", id: s.miaId },
        level: "chat",
      }) as Promise<Res>,
      201,
    );
    const before = withoutTitles(fake.requests("openai")).length;
    const calls = CANARIES.map((name) => `[[call read_skill ${JSON.stringify({ name })}]]`).join(" ");
    await ok(
      s.ana.request("POST", `/api/v1/ai-chats/${chatId}/messages`, {
        clientMessageId: `cm-${randomUUID()}`,
        body: `Read them ${calls}`,
        model: { backend: "mock", provider: "mock", modelId: "mock-1" },
      }) as Promise<Res>,
      201,
    );
    await idle(chatId);
    const requests = withoutTitles(fake.requests("openai"))
      .slice(before)
      .map((r) => r.body as Json);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    const block = blockNames(requests[0] as Json);
    expect(block.filter((n) => n.startsWith("canary-")).sort()).toEqual(["canary-company", "canary-team"]);
    const outputs = toolOutputs(requests.at(-1) as Json);
    expect(outputs).toHaveLength(3);
    const byName = Object.fromEntries(CANARIES.map((n, i) => [n, outputs[i] ?? ""]));
    expect(byName["canary-personal"]).not.toContain(canaryTokenOf("canary-personal"));
    expect(byName["canary-team"]).toContain(canaryTokenOf("canary-team"));
    expect(byName["canary-company"]).toContain(canaryTokenOf("canary-company"));
    expect(JSON.stringify(requests)).not.toContain(canaryTokenOf("canary-personal"));
  });

  it("a Work Zone session Mia views (Ana's session on Mia's shared device) bundles canary-team and canary-company only", async () => {
    const paired = await pairDevice(s.stack, s.mia, "Mia's Mac");
    miaDevice = await FakeDevice.openPaired(s.stack.baseUrl, paired.token);
    miaDevice.send({
      type: "hello",
      protocolVersion: 1,
      device: { name: "Test Mac", platform: "darwin", daemonVersion: "0.0.0-test" },
      runtimes: [{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }],
      skills: 1,
    });
    await miaDevice.next((f) => f.type === "welcome");
    miaDevice.send({
      type: "projects.sync",
      projects: [{ localId: "mia-notes", name: "mia-notes", gitRemote: null, defaultBranch: "main" }],
    });
    await miaDevice.next((f) => f.type === "projects.ack");
    miaDevice.capabilities([CLAUDE_CATALOG], false);
    await eventually(async () => {
      const r = await q("select runtime_catalog from app.devices where id = $1", [paired.deviceId]);
      return ((r[0]?.runtime_catalog as unknown[] | null) ?? []).length === 1;
    });
    const projectId = (await q("select id from app.projects where device_id = $1", [paired.deviceId]))[0]!
      .id as string;
    await shareDevice(s.mia, paired.deviceId, s.anaId);
    await grantWorkHost(s.stack, s.mia, {
      deviceId: paired.deviceId,
      projectId,
      runtime: "claude-code",
      maxMode: "default",
    });

    const started = await ok(s.ana.request("POST", "/api/v1/work-sessions", { projectId }) as Promise<Res>);
    const frame = (await miaDevice.command("session.start", started.id as string)) as Json;
    miaDevice.ack(frame.id as string);
    const skills = frame.payload.skills as { bundleId: string; names: string[] };
    expect(skills.names.filter((n) => n.startsWith("canary-"))).toEqual(["canary-company", "canary-team"]);

    const [bundle] = await q("select object_key from app.skill_bundles where id = $1", [skills.bundleId]);
    const storage = s.stack.built.storage!;
    const head = await storage.head(bundle!.object_key as string);
    const data = Buffer.from(await storage.rangeGet(bundle!.object_key as string, head!.size));
    const files = new Map<string, string>();
    for (const entry of readZipEntries(data, { entries: 10_000 })) {
      files.set(entry.name, inflateEntry(data, entry).toString("utf8"));
    }
    const all = [...files.values()].join("\n");
    expect(all).not.toContain(canaryTokenOf("canary-personal"));
    expect([...files.keys()].some((n) => n.includes("canary-personal"))).toBe(false);
    expect(files.get("ocw/skills/canary-team/SKILL.md")).toContain(canaryTokenOf("canary-team"));
    expect(files.get("ocw/skills/canary-company/SKILL.md")).toContain(canaryTokenOf("canary-company"));
  });
});

describe("a refused read says too wide only to someone who may read the skill (D-21)", () => {
  it("Ana's turn in the private channel with Mia: canary-personal is too wide, a random name is not found", async () => {
    const ev = await turnIn(s.ana, withMia, heraldId, `@${heraldHandle} which?`);
    expect((await read(ev, "canary-personal")).body).toEqual(refusalOf("skill_audience_too_wide"));
    expect((await read(ev, "made-up-skill")).body).toEqual(refusalOf("skill_not_found"));
  });

  it("Mia's turn with the team bot reading canary-personal answers skill_not_found (she may not read it)", async () => {
    const ev = await turnIn(s.mia, withMia, heraldId, `@${heraldHandle} which?`);
    expect((await read(ev, "canary-personal")).body).toEqual(refusalOf("skill_not_found"));
    expect((await read(ev, "canary-team")).body).toMatchObject({ ok: true, name: "canary-team" });
  });

  it("Leo's turn in organization B reading canary-company by name answers skill_not_found", async () => {
    const lex = await ok(s.leo.request("POST", "/api/v1/agents/personal", { name: "Lex" }) as Promise<Res>);
    await s.su.query("update app.agents set status = 'ready' where id = $1", [lex.agent.id]);
    const ev = await turnIn(s.leo, lex.dmId as string, lex.agent.id as string, "skills?", s.orgB);
    expect(listedCanaries(ev)).toEqual([]);
    for (const name of CANARIES) {
      expect((await read(ev, name, tokenB)).body, name).toEqual(refusalOf("skill_not_found"));
    }
    expect((await read(ev, "leo-company", tokenB)).body).toMatchObject({ ok: true, name: "leo-company" });
  });

  it("refused reads are ledger rows with ids only: no store name, no skill id of a refused skill", async () => {
    const ev = await turnIn(s.ana, publicRoom, heraldId, `@${heraldHandle} which?`);
    expect((await read(ev, "canary-personal")).body).toEqual(refusalOf("skill_audience_too_wide"));
    const rows = await q(
      "select decision, reason from app.agent_tool_calls where event_id = $1 and tool = $2 order by created_at, id",
      [ev.eventId, BUILTIN_TOOLS.skillRead],
    );
    expect(rows).toEqual([{ decision: "denied", reason: "skill_audience_too_wide" }]);
    const [audit] = await q(
      "select metadata from app.audit_events where action = 'bot.tool_call' and metadata->>'eventId' = $1",
      [ev.eventId],
    );
    expect(audit!.metadata.reason).toBe("skill_audience_too_wide");
    expect(JSON.stringify(audit)).not.toContain("canary-personal");
    expect(JSON.stringify(audit)).not.toContain(canaries.personal.skillId);
  });
});

describe("toSandbox on an API without sandboxd (07.27-29 Task 2, D-22)", () => {
  it("a bot without a sandbox answers sandbox_unavailable: no sandbox tool on the turn, and none configured even when the stored turn names one", async () => {
    const ev = await turnIn(s.ana, novaDm, novaId);
    expect(ev.turn.tools).not.toContain(BUILTIN_TOOLS.sandboxWrite);
    const copy = () =>
      cell("/skills/read", { eventId: ev.eventId, name: "canary-personal", toSandbox: true });
    expect((await copy()).body).toEqual(refusalOf("sandbox_unavailable"));
    // The stored turn names the sandbox tool, but this API has no sandboxd client.
    await s.su.query("update app.agent_turns set tools = array_append(tools, $2) where event_id = $1", [
      ev.eventId,
      BUILTIN_TOOLS.sandboxWrite,
    ]);
    expect((await copy()).body).toEqual(refusalOf("sandbox_unavailable"));
    // Refusals are recorded, never counted, and the plain read still answers.
    const rows = await q(
      "select decision, reason from app.agent_tool_calls where event_id = $1 order by created_at, id",
      [ev.eventId],
    );
    expect(rows).toEqual([
      { decision: "denied", reason: "sandbox_unavailable" },
      { decision: "denied", reason: "sandbox_unavailable" },
    ]);
    expect((await read(ev, "canary-personal")).body).toMatchObject({ ok: true, name: "canary-personal" });
    const [turn] = await q("select tool_calls, sandbox_calls from app.agent_turns where event_id = $1", [
      ev.eventId,
    ]);
    expect(turn).toEqual({ tool_calls: 0, sandbox_calls: 0 });
  });
});

describe("no canary token leaves its audience through records (SKL-08)", () => {
  it("no token appears in any audit row or tool-call ledger row, and none in a stream event outside the shared AI chat", async () => {
    for (const name of CANARIES) {
      const token = canaryTokenOf(name);
      const audits = await q("select id from app.audit_events where metadata::text like $1", [`%${token}%`]);
      expect(audits, `${name} in audit_events`).toEqual([]);
      const ledger = await q(
        "select id from app.agent_tool_calls where row_to_json(agent_tool_calls)::text like $1",
        [`%${token}%`],
      );
      expect(ledger, `${name} in agent_tool_calls`).toEqual([]);
      const events = await q(
        "select stream_id, payload::text as payload from app.stream_events where payload::text like $1",
        [`%${token}%`],
      );
      if (name === "canary-personal") {
        expect(events, `${name} in stream_events`).toEqual([]);
      } else {
        // The shared AI chat's answer quotes what its readers may read; nothing else carries a token.
        for (const e of events) expect(String(e.payload), `${name} in ${e.stream_id}`).toContain(aiChatId);
      }
    }
  });
});

// ---------------------------------------------------------------- AI chat helpers

let aiChatId = "";

async function idle(chatId: string, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  await new Promise((r) => setTimeout(r, 50));
  for (;;) {
    const rows = await q(
      "select count(*)::int as n from app.ai_generations where conversation_id = $1 and status = 'running'",
      [chatId],
    );
    if (rows[0]!.n === 0) return;
    if (Date.now() > until) throw new Error(`chat ${chatId} still generating`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Json[]).map((p) => (typeof p.text === "string" ? p.text : JSON.stringify(p))).join("")
      : JSON.stringify(content ?? "");

function blockNames(body: Json): string[] {
  const text = (body.messages as Json[])
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => textOf(m.content))
    .join("\n");
  const m = /<available_skills>\n([\s\S]*?)\n<\/available_skills>/u.exec(text);
  return (m?.[1] ?? "")
    .split("\n")
    .filter((l) => l.includes(" — "))
    .map((l) => l.split(" — ")[0] as string);
}

const toolOutputs = (body: Json): string[] =>
  (body.messages as Json[]).filter((m) => m.role === "tool").map((m) => textOf(m.content));
