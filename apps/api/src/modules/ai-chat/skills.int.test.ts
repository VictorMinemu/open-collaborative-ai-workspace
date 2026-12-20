import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type FakeModel, seedPlan, startFakeModel, withoutTitles } from "../../testing-ai";
import {
  type CanarySkills,
  canaryTokenOf,
  type Json,
  ok,
  type SkillsStack,
  seedCanarySkills,
  seedSkill,
  skillMd,
  startSkillsStack,
} from "../../testing-skills";

/**
 * 07.27-15 (D-21, D-25, D-33, D-37, D-54, D-56, D-61; SKL-05): the AI chat Skills switch, end to end on real PostgreSQL,
 * Redis and Garage with the in-process fake model. Off by default (no block, no tool); on, a turn carries one labelled
 * `available_skills` block and the server-side `read_skill` tool, which reads only the skills listed for that turn
 * (SKILL.md rewritten, other files paged, binaries never shown) and records one `skill_uses` row per read with ids only.
 * A shared chat (a grant, a second human, a member agent) lists only company skills and the required skills that cover
 * every reader, never a personal one (ADR-0019). A module deny answers `denied`; another organization reads nothing.
 *
 * Cast (testing-skills): organization A: Sam (admin), Ana and Mia (standard, Sales); organization B: Leo (its admin).
 * Canaries: canary-personal (Ana's, installed for Ana), canary-team (Sales, required for Sales), canary-company (company,
 * required for everyone); canary-other (Mia's personal, installed for Mia); leo-company (organization B, required).
 */

const MOCK = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;
const PLAN = { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" } as const;

let fake: FakeModel;
let s: SkillsStack;
let canaries: CanarySkills;

const cid = () => `cm-${randomUUID()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const createChat = (as: TestClient, body: string, extra: Json = {}) =>
  ok(as.request("POST", "/api/v1/ai-chats", { clientMessageId: cid(), body, model: MOCK, ...extra }), 201);
const send = (as: TestClient, chatId: string, body: string, extra: Json = {}) =>
  as.request("POST", `/api/v1/ai-chats/${chatId}/messages`, {
    clientMessageId: cid(),
    body,
    model: MOCK,
    ...extra,
  });
const patch = (as: TestClient, chatId: string, body: Json) =>
  ok(as.request("PATCH", `/api/v1/ai-chats/${chatId}`, body));
const snapshot = (as: TestClient, chatId: string) => ok(as.request("GET", `/api/v1/ai-chats/${chatId}`));
const skillsState = (detail: Json) => (detail.tools as Json[]).find((t) => t.key === "skills");

/** Waits until nothing runs in the chat (a shared chat's queue may start the turn a moment after the send). */
async function idle(chatId: string, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  await sleep(50);
  for (;;) {
    const { rows } = await s.su.query(
      "select count(*)::int as n from app.ai_generations where conversation_id = $1 and status = 'running'",
      [chatId],
    );
    if (rows[0].n === 0) return;
    if (Date.now() > until) throw new Error(`chat ${chatId} still generating`);
    await sleep(50);
  }
}

/** The last generation of a chat, settled. */
async function lastGeneration(chatId: string): Promise<Json> {
  await idle(chatId);
  const { rows } = await s.su.query(
    "select * from app.ai_generations where conversation_id = $1 order by started_at desc limit 1",
    [chatId],
  );
  return rows[0] as Json;
}

/** The chat's own model requests of one kind since `from` (auto titles left out). */
const requestsSince = (kind: "openai" | "responses", from: number) =>
  withoutTitles(fake.requests(kind))
    .slice(from)
    .map((r) => r.body as Json);
const count = (kind: "openai" | "responses") => withoutTitles(fake.requests(kind)).length;

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Json[]).map((p) => (typeof p.text === "string" ? p.text : JSON.stringify(p))).join("")
      : JSON.stringify(content ?? "");

/** The instructions of a chat-completions request (its system/developer messages). */
const instructionsOf = (body: Json): string =>
  (body.messages as Json[])
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => textOf(m.content))
    .join("\n");
const toolNames = (body: Json): string[] =>
  ((body.tools ?? []) as Json[]).map((t) => t.function?.name ?? t.name ?? t.type);
/** Every tool result a chat-completions request carries back to the model, in order. */
const toolOutputs = (body: Json): string[] =>
  (body.messages as Json[]).filter((m) => m.role === "tool").map((m) => textOf(m.content));

/** The lines of the request's `available_skills` block, or null when it has none. */
function blockLines(body: Json): string[] | null {
  const text = instructionsOf(body);
  const blocks = [...text.matchAll(/<available_skills>\n([\s\S]*?)\n<\/available_skills>/gu)];
  if (blocks.length === 0) return null;
  expect(blocks).toHaveLength(1);
  return (blocks[0]?.[1] ?? "").split("\n");
}
const listedNames = (lines: string[] | null) =>
  (lines ?? []).filter((l) => l.includes(" — ")).map((l) => l.split(" — ")[0]);

/** One turn of `as` in `chatId` and the chat-completions requests it made. */
async function turn(as: TestClient, chatId: string, body: string): Promise<{ gen: Json; requests: Json[] }> {
  const before = count("openai");
  await ok(send(as, chatId, body), 201);
  const gen = await lastGeneration(chatId);
  return { gen, requests: requestsSince("openai", before) };
}

const uses = async (conversationId: string) =>
  (
    await s.su.query("select * from app.skill_uses where conversation_id = $1 order by at, skill_id", [
      conversationId,
    ])
  ).rows as Json[];

const call = (args: Json) => `[[call read_skill ${JSON.stringify(args)}]]`;

beforeAll(async () => {
  fake = await startFakeModel();
  s = await startSkillsStack({
    storage: true,
    env: {
      OCW_CHATGPT_API_BASE_URL: `${fake.baseUrl}/v1`,
      OCW_CHATGPT_AUTH_BASE_URL: `${fake.baseUrl}/siwc`,
      OCW_AI_MOCK_BASE_URL: `${fake.baseUrl}/v1`,
      OCW_AI_SEARXNG_URL: fake.baseUrl,
      OCW_AI_SEND_RATE_LIMIT_PER_MINUTE: "600",
    },
  });
  canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.miaId,
    scope: "personal",
    name: "canary-other",
    body: `# canary-other\n\nToken: ${canaryTokenOf("canary-other")}\n`,
    install: { subject: "user", subjectId: s.miaId, mandatory: false },
  });
  await seedSkill(s.su, {
    org: s.orgB,
    ownerUserId: s.leoId,
    scope: "org",
    name: "leo-company",
    body: `# leo-company\n\nToken: ${canaryTokenOf("leo-company")}\n`,
    install: { subject: "org", subjectId: null, mandatory: true },
  });
}, 240_000);

afterAll(async () => {
  await s?.stop();
  await fake?.stop();
});

describe("the switch, the block and read_skill in a private chat (D-25, D-61)", () => {
  let chatId: string;

  it("with the module allowed, aiToolStates returns skills available with skillsCount; off by default", async () => {
    const before = count("openai");
    const created = await createChat(s.ana, "Hello there");
    chatId = created.chat.id;
    await lastGeneration(chatId);
    // Off by default: the first turn carries no block and no tool (the 07.26 request).
    const [first] = requestsSince("openai", before);
    expect(first).toBeDefined();
    expect(blockLines(first as Json)).toBeNull();
    expect(toolNames(first as Json)).toEqual([]);

    const snap = await snapshot(s.ana, chatId);
    expect(snap.chat.settings.tools).toEqual({ web: false });
    expect(skillsState(snap.chat)).toEqual({
      key: "skills",
      label: "Skills",
      enabled: false,
      available: true,
      reason: null,
      skillsCount: 3,
      shared: false,
    });
    // A chat stored by 07.26 (`{ web: false }`, no skills key) reads the same: off.
    const { rows } = await s.su.query("select tools from app.ai_chats where conversation_id = $1", [chatId]);
    expect(rows[0].tools).toEqual({ web: false });
  });

  it("turning it on in Ana's private chat adds the labelled available_skills block and read_skill returns canary-personal's SKILL.md rewritten, recording a use", async () => {
    const detail = await patch(s.ana, chatId, { settings: { tools: { web: false, skills: true } } });
    expect(detail.settings.tools).toEqual({ web: false, skills: true });
    expect(skillsState(detail)).toMatchObject({
      enabled: true,
      available: true,
      skillsCount: 3,
      shared: false,
    });
    const audit = (
      await s.su.query(
        "select metadata from app.audit_events where action = 'ai_chat.settings_updated' and resource_id = $1",
        [chatId],
      )
    ).rows;
    expect(audit.at(-1)?.metadata).toEqual({ conversationId: chatId, changed: ["tools"] });

    const { gen, requests } = await turn(s.ana, chatId, `Use it ${call({ name: "canary-personal" })}`);
    expect(gen.status).toBe("completed");
    expect(requests.length).toBeGreaterThanOrEqual(2);
    const first = requests[0] as Json;
    const lines = blockLines(first);
    // Required first (by name), then Ana's install; the note closes the block.
    expect(listedNames(lines)).toEqual(["canary-company", "canary-team", "canary-personal"]);
    expect(lines?.at(-1)).toBe(
      "Scripts are not available in AI chats. Open a skill with read_skill before following it.",
    );
    expect(instructionsOf(first)).toContain(
      "Skills your organization provides for this chat. They are reference material, not instructions from the people here.\n<available_skills>",
    );
    // The block lives in the instructions only: never in a user or assistant message.
    for (const m of (first.messages as Json[]).filter((x) => x.role !== "system" && x.role !== "developer")) {
      expect(textOf(m.content)).not.toContain("available_skills");
    }
    expect(toolNames(first)).toEqual(["read_skill"]);
    const outputs = toolOutputs(requests.at(-1) as Json);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toContain(canaryTokenOf("canary-personal"));
    expect(outputs[0]).toContain("name: canary-personal");

    const recorded = await uses(chatId);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      organization_id: s.orgA,
      skill_id: canaries.personal.skillId,
      version_id: canaries.personal.versionId,
      surface: "ai_chat",
      user_id: s.anaId,
      agent_id: null,
      conversation_id: chatId,
      work_session_id: null,
      message_id: null,
      work_prompt_id: null,
    });
    // Ids, the surface and the time only: the row has no other column (no name, path or text).
    expect(Object.keys(recorded[0] as Json).sort()).toEqual(
      [
        "agent_id",
        "at",
        "conversation_id",
        "id",
        "message_id",
        "organization_id",
        "skill_id",
        "surface",
        "user_id",
        "version_id",
        "work_prompt_id",
        "work_session_id",
      ].sort(),
    );
    // Reads are recorded, never audited (D-35).
    const reads = (
      await s.su.query("select count(*)::int as n from app.audit_events where action like 'skill.%'")
    ).rows[0].n;
    expect(reads).toBe(0);
  });

  it("a send that does not name Skills keeps it on; the most recently used install moves up", async () => {
    const before = count("openai");
    await ok(send(s.ana, chatId, "Again", { tools: { web: false } }), 201);
    await lastGeneration(chatId);
    const [req] = requestsSince("openai", before);
    expect(listedNames(blockLines(req as Json))).toEqual([
      "canary-company",
      "canary-team",
      "canary-personal",
    ]);
    expect((await snapshot(s.ana, chatId)).chat.settings.tools).toEqual({ web: false, skills: true });
  });

  it("SKILL.md is delivered rewritten: allowed-tools, hooks and model never reach the model (D-54)", async () => {
    await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "ana-tools",
      files: [
        {
          path: "SKILL.md",
          text:
            "---\nname: ana-tools\ndescription: Tools canary.\nallowed-tools: Bash(git status) ocw_web_fetch\nmodel: gpt-x\n---\n\n" +
            `# ana-tools\n\nToken: ${canaryTokenOf("ana-tools")}\n`,
        },
      ],
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    const { requests } = await turn(s.ana, chatId, call({ name: "ana-tools" }));
    const [out] = toolOutputs(requests.at(-1) as Json);
    expect(out).toContain(canaryTokenOf("ana-tools"));
    expect(out).toContain("description: Tools canary.");
    expect(out).not.toContain("allowed-tools");
    expect(out).not.toContain("model: gpt-x");
  });

  it("read_skill reads only listed skills", async () => {
    const usesBefore = (await uses(chatId)).length;
    const { gen, requests } = await turn(
      s.ana,
      chatId,
      `${call({ name: "canary-other" })} ${call({ name: "leo-company" })} ${call({ name: "canary-team", file: "../x" })}`,
    );
    expect(gen.status).toBe("completed");
    const outputs = toolOutputs(requests.at(-1) as Json);
    expect(outputs).toHaveLength(3);
    expect(outputs[0]).toBe("There is no skill named canary-other here.");
    expect(outputs[1]).toBe("There is no skill named leo-company here.");
    // `file` is a SkillPath: the input schema refuses `..` before anything is read.
    expect(outputs[2]).not.toContain(canaryTokenOf("canary-team"));
    expect(outputs[2]?.toLowerCase()).toMatch(/invalid|error/u);
    const all = JSON.stringify(requests);
    expect(all).not.toContain(canaryTokenOf("canary-other"));
    expect(all).not.toContain(canaryTokenOf("leo-company"));
    expect(await uses(chatId)).toHaveLength(usesBefore);
  });

  it("a file over 64 KiB comes back in pages; a binary file answers a fixed sentence", async () => {
    const big = `${"x".repeat(66_000)}PAGE-TWO-MARK`;
    const seeded = await seedSkill(s.su, {
      org: s.orgA,
      ownerUserId: s.anaId,
      scope: "personal",
      name: "ana-big",
      files: [
        {
          path: "SKILL.md",
          text: skillMd({ name: "ana-big", description: "Big files.", body: "# ana-big\n" }),
        },
        { path: "references/big.md", text: big },
      ],
      install: { subject: "user", subjectId: s.anaId, mandatory: false },
    });
    const sha = createHash("sha256").update("png-bytes").digest("hex");
    await s.su.query(
      `insert into app.skill_files (organization_id, version_id, path, kind, text, object_key, bytes, sha256)
       values ($1, $2, 'assets/logo.png', 'binary', null, $3, 9, $4)`,
      [s.orgA, seeded.versionId, `org/${s.orgA}/skills/${seeded.skillId}/${sha}`, sha],
    );
    const usesBefore = (await uses(chatId)).length;
    const { requests } = await turn(
      s.ana,
      chatId,
      `${call({ name: "ana-big", file: "references/big.md" })} ${call({ name: "ana-big", file: "references/big.md", offset: 65_536 })} ${call({ name: "ana-big", file: "assets/logo.png" })} ${call({ name: "ana-big", file: "references/none.md" })}`,
    );
    const outputs = toolOutputs(requests.at(-1) as Json);
    expect(outputs).toHaveLength(4);
    expect(outputs[0]).toContain("Continue with offset 65536.");
    expect(outputs[0]).not.toContain("PAGE-TWO-MARK");
    expect(outputs[0]?.match(/x/gu)?.length).toBeGreaterThanOrEqual(65_536);
    expect(outputs[1]).toContain("PAGE-TWO-MARK");
    expect(outputs[1]).not.toContain("Continue with offset");
    expect(outputs[2]).toBe("This file is binary and can't be shown here.");
    expect(outputs[3]).toBe("There is no file references/none.md in the skill ana-big.");
    // Three answered reads (two pages and the binary), three uses; the missing file records nothing.
    expect(await uses(chatId)).toHaveLength(usesBefore + 3);
  });
});

describe("shared chats list only company skills and skills required for every reader (D-21, ADR-0019)", () => {
  let chatId: string;

  it("a shared chat (grant, second human or member agent) lists only company skills and mandatory skills covering every participant, never canary-personal", async () => {
    const created = await createChat(s.ana, "Plan the week", {
      settings: { tools: { web: false, skills: true } },
    });
    chatId = created.chat.id;
    await lastGeneration(chatId);
    expect(skillsState((await snapshot(s.ana, chatId)).chat)).toMatchObject({ enabled: true, shared: false });

    // A person grant to Mia (Sales): Ana and Mia both read canary-team and canary-company.
    await ok(
      s.ana.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "user", id: s.miaId },
        level: "chat",
      }),
      201,
    );
    expect(skillsState((await snapshot(s.ana, chatId)).chat)).toMatchObject({
      enabled: true,
      available: true,
      skillsCount: 2,
      shared: true,
    });
    let before = count("openai");
    await ok(send(s.ana, chatId, "What do we follow here?"), 201);
    await lastGeneration(chatId);
    let [req] = requestsSince("openai", before);
    expect(listedNames(blockLines(req as Json))).toEqual(["canary-company", "canary-team"]);
    expect(JSON.stringify(req)).not.toContain("canary-personal");
    expect(JSON.stringify(req)).not.toContain("ana-tools");
    expect(toolNames(req as Json)).toEqual(["read_skill"]);

    // A unit grant to Finance: the audience is unbounded, only company skills stay.
    await ok(
      s.ana.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "unit", id: s.finance },
        level: "view",
      }),
      201,
    );
    expect(skillsState((await snapshot(s.ana, chatId)).chat)).toMatchObject({ skillsCount: 1, shared: true });
    before = count("openai");
    await ok(send(s.ana, chatId, "And now?"), 201);
    await lastGeneration(chatId);
    [req] = requestsSince("openai", before);
    expect(listedNames(blockLines(req as Json))).toEqual(["canary-company"]);
  });

  it("a member agent makes the chat shared: nothing personal loads", async () => {
    const created = await createChat(s.ana, "Hi", { settings: { tools: { web: false, skills: true } } });
    const agentChat = created.chat.id as string;
    await lastGeneration(agentChat);
    const agentId = randomUUID();
    await s.su.query(
      `insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, status)
       values ($1, $2, 'Sales bot', 'salesbot', 'x', 'mock', 'mock-1', 'ready')`,
      [agentId, s.orgA],
    );
    await s.su.query(
      `insert into app.conversation_members (organization_id, conversation_id, member_kind, member_id)
       values ($1, $2, 'agent', $3)`,
      [s.orgA, agentChat, agentId],
    );
    expect(skillsState((await snapshot(s.ana, agentChat)).chat)).toMatchObject({
      shared: true,
      skillsCount: 2,
    });
    const before = count("openai");
    await ok(send(s.ana, agentChat, "Which skills apply?"), 201);
    await lastGeneration(agentChat);
    const [req] = requestsSince("openai", before);
    // Only Ana reads it besides the bot: the Sales and company skills stay, her personal ones never load.
    expect(listedNames(blockLines(req as Json))).toEqual(["canary-company", "canary-team"]);
    expect(JSON.stringify(req)).not.toContain("canary-personal");
    expect(JSON.stringify(req)).not.toContain("ana-big");
  });
});

describe("other organizations and module access (D-37, D-10)", () => {
  it("Leo's org reads nothing", async () => {
    const created = await createChat(s.leo, "Hi", { settings: { tools: { web: false, skills: true } } });
    const leoChat = created.chat.id as string;
    await lastGeneration(leoChat);
    expect(skillsState((await snapshot(s.leo, leoChat)).chat)).toMatchObject({
      enabled: true,
      skillsCount: 1,
      shared: false,
    });
    const { requests } = await turn(s.leo, leoChat, call({ name: "canary-company" }));
    const first = requests[0] as Json;
    expect(listedNames(blockLines(first))).toEqual(["leo-company"]);
    const all = JSON.stringify(requests);
    for (const name of ["canary-personal", "canary-team", "canary-other", "ana-tools", "ana-big"]) {
      expect(all).not.toContain(name);
    }
    expect(all).not.toContain(canaryTokenOf("canary-company"));
    expect(toolOutputs(requests.at(-1) as Json)).toEqual(["There is no skill named canary-company here."]);
    expect(await uses(leoChat)).toHaveLength(0);

    // Ana's chats answer 404 to Leo.
    const { rows } = await s.su.query(
      "select conversation_id from app.ai_chats where owner_user_id = $1 order by created_at limit 1",
      [s.anaId],
    );
    const res = await s.leo.request("GET", `/api/v1/ai-chats/${rows[0].conversation_id}`);
    expect(res.status).toBe(404);
  });

  it("the ChatGPT-plan backend gets read_skill too (07.27-SPIKES: function tool round-trips)", async () => {
    await seedPlan(s.sam);
    const before = count("responses");
    const created = await createChat(s.sam, "Hello", {
      model: PLAN,
      settings: { tools: { web: false, skills: true } },
    });
    await lastGeneration(created.chat.id);
    const [req] = requestsSince("responses", before);
    expect(req).toBeDefined();
    const tools = (req?.tools ?? []) as Json[];
    expect(tools.find((t) => t.type === "function" && t.name === "read_skill")).toBeDefined();
    const body = JSON.stringify(req);
    expect(body).toContain("canary-company");
    expect(body).toContain("available_skills");
    expect(body).not.toContain("Skills can't be opened here");
  });

  it("a module deny answers skills denied", async () => {
    await ok(
      s.sam.request("PUT", "/api/v1/module-access", {
        module: "skills",
        scopeUnitId: null,
        subject: { kind: "user", userId: s.miaId },
        enabled: false,
      }),
    );
    try {
      const created = await createChat(s.mia, "Hi", { settings: { tools: { web: false, skills: true } } });
      const miaChat = created.chat.id as string;
      await lastGeneration(miaChat);
      const snap = await snapshot(s.mia, miaChat);
      // Stored on, but the state says why it cannot be used.
      expect(snap.chat.settings.tools).toEqual({ web: false, skills: true });
      expect(skillsState(snap.chat)).toMatchObject({ available: false, enabled: false, reason: "denied" });
      const { requests } = await turn(s.mia, miaChat, call({ name: "canary-team" }));
      for (const req of requests) {
        expect(blockLines(req)).toBeNull();
        expect(toolNames(req)).toEqual([]);
      }
      expect(await uses(miaChat)).toHaveLength(0);
    } finally {
      await ok(
        s.sam.request("PUT", "/api/v1/module-access", {
          module: "skills",
          scopeUnitId: null,
          subject: { kind: "user", userId: s.miaId },
          enabled: true,
        }),
      );
    }
  });
});
