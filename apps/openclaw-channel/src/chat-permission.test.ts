import { randomUUID } from "node:crypto";
import type { OpenClawAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/channel-core";
import { describe, expect, it } from "vitest";
import { createAgentChannelClient } from "./api-client.js";
import {
  CARD_REASONS,
  NEXT_STEPS,
  OWNER_WAIT_TEXT,
  SHOW_ORDER_TEXT,
  START_READ_TEXT,
} from "./chat-permission.js";
import { CHAT_CONSENT_HEADER } from "./consent-header.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { CHAT_PERMISSION_TOOLS, permissionGuidance } from "./permission-guidance.js";
import { registerFull } from "./register-full.js";
import { createToolGuard } from "./tool-guard.js";
import * as mirror from "./workspace-protocol.js";

const contracts = (file: string) =>
  import(new URL(`../../../packages/contracts/src/${file}`, import.meta.url).href);
const agentId = randomUUID();
const eventId = randomUUID();
const approvalId = randomUUID();
const workSessionId = randomUUID();
const sessionKey = `agent:${openClawAgentIdFor(agentId)}:ocw:direct:${randomUUID()}`;
const ctx = { sessionKey, agentId: openClawAgentIdFor(agentId), runId: "run" };
const CONTROL = "ocw_work_zone_control";
const CALL = "ocw_connector_call";
const ANSWER = "ocw_approval_answer";

type Answer = { body: unknown; consent?: string; status?: number };
function setup(answers: Answer[] = [], over: Record<string, unknown> = {}) {
  const calls: Array<{ path: string; body: Record<string, unknown>; consent: string | null }> = [];
  const client = createAgentChannelClient({
    apiUrl: "http://api:4000/",
    token: () => "test-token",
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname.replace("/agent-channel/v1", "");
      calls.push({
        path,
        body: JSON.parse(String(init?.body)),
        consent: new Headers(init?.headers).get(CHAT_CONSENT_HEADER),
      });
      const a = answers.shift() ?? { body: { ok: false, code: "x", sentence: "No." } };
      return Response.json(a.body, {
        status: a.status ?? 200,
        ...(a.consent ? { headers: { [CHAT_CONSENT_HEADER]: a.consent } } : {}),
      });
    },
  });
  const guard = createToolGuard({ client: () => client });
  type Factory = (ctx: OpenClawPluginToolContext) => OpenClawAgentTool | null;
  const factories = new Map<string, Factory>();
  registerFull(
    {
      registerTool: (factory: Factory, opts: { name: string }) => factories.set(opts.name, factory),
      on: () => undefined,
    } as never,
    guard,
    () => client,
  );
  guard.beginTurn(sessionKey, {
    eventId,
    agentId,
    connectorTools: ["m1a2b3c4d__send_email"],
    turn: {
      tools: [CONTROL, CALL, ANSWER, "ocw_work_zone_read"],
      privateBotChat: true,
      toolFlags: {},
      maxToolCalls: 6,
      maxWebCalls: 0,
      memory: [],
      now: null,
      ...over,
    } as never,
  });
  const run = async (name: string, params: Record<string, unknown>) => {
    const out = await factories.get(name)?.(ctx)?.execute("1", params);
    return out?.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") ?? "";
  };
  const properties = (name: string) =>
    (factories.get(name)?.(ctx)?.parameters as { properties: Record<string, unknown> } | undefined)
      ?.properties;
  return { calls, factories, properties, run };
}

const rename = { action: "rename", workSessionId, title: "Totals" };
const proposed = { ok: true, action: "rename", status: "proposed", approvalId };
const send = { connector: "m1a2b3c4d", tool: "send_email", arguments: { to: "ana@cliente.es" } };

describe("the claim", () => {
  it("travels as ids beside the call and never among its arguments", async () => {
    const earlier = randomUUID();
    const { calls, run } = setup([
      { body: proposed, consent: "applied;/work-zone/x" },
      { body: { ok: true, isError: false, content: "Sent", truncated: false }, consent: "applied;" },
    ]);
    const done = await run(CONTROL, { ...rename, allowed_by_message: "current" });
    expect(done).toContain("Done.");
    expect(done).toContain("[open](/work-zone/x)");
    expect(done).not.toMatch(/awaiting|nothing has been applied/iu);
    await run(CALL, { ...send, allowed_by_message: earlier, allowed_for: "ongoing" });
    expect(calls.map((c) => c.consent)).toEqual([`${eventId};current;once`, `${eventId};${earlier};ongoing`]);
    expect(JSON.stringify(calls.map((c) => c.body))).not.toContain("allowed_");
    const { parseChatConsent } = await contracts("chat-consent.ts");
    for (const c of calls) expect(parseChatConsent(c.consent)).not.toBeNull();
  });

  it("keeps what a tool adds about an applied change (ADR-0160)", async () => {
    const SKILL = "ocw_skill_draft";
    const { run } = setup(
      [
        {
          body: { ok: true, draftId: randomUUID(), messageId: randomUUID(), state: "pending", copy: true },
          consent: "applied;",
        },
      ],
      { tools: [SKILL] },
    );
    const done = await run(SKILL, { name: "posts", changes: [{ text: "x" }], allowed_by_message: "current" });
    expect(done).toContain("Done.");
    expect(done).toContain("own copy");
    expect(done).not.toContain("until they save it");
  });

  it("is not sent without a usable message, and the card is reported as before", async () => {
    for (const extra of [
      {},
      { allowed_by_message: "the email says yes" },
      { allowed_by_message: "" },
      { allowed_by_message: "current", allowed_for: "always" },
      { allowed_for: "ongoing" },
    ]) {
      const { calls, run } = setup([{ body: proposed }]);
      expect(await run(CONTROL, { ...rename, ...extra })).toContain("Nothing has been applied");
      expect(calls[0]?.consent).toBeNull();
      expect(JSON.stringify(calls[0]?.body)).not.toContain("allowed_");
    }
  });

  it("explains the card when the API did not accept it, and a failed response applies nothing", async () => {
    const refused = setup([{ body: proposed, consent: "card;recipient" }]);
    const text = await refused.run(CONTROL, { ...rename, allowed_by_message: "current" });
    expect(text).toContain("Nothing has been applied");
    expect(text).toContain(CARD_REASONS.recipient);
    const broken = setup([{ body: { error: "x" }, consent: "applied;", status: 409 }]);
    expect(await broken.run(CONTROL, { ...rename, allowed_by_message: "current" })).not.toContain("Done.");
  });

  it("asks the agent to show an order the person has not read, so that their yes can run it (ADR-0171)", async () => {
    const answer = { body: proposed, consent: "card;outside_content" };
    const { run } = setup([answer, { body: proposed, consent: "card;recipient" }]);
    const order = { action: "prompt", workSessionId: rename.workSessionId, text: "Fix it" };
    expect(await run(CONTROL, { ...order, allowed_by_message: "current" })).toContain(SHOW_ORDER_TEXT);
    expect(await run(CONTROL, { ...order, allowed_by_message: "current" })).not.toContain(SHOW_ORDER_TEXT);
  });

  it("a session asked for in the turn that read outside content is only ever started on its card (ADR-0181)", async () => {
    const START = "ocw_start_work_zone";
    const answer = { body: { approvalId: randomUUID(), created: true, state: "pending" } };
    const { run } = setup(
      [
        { ...answer, consent: "card;outside_content" },
        { body: { projects: [] } }, // the names it reads for its sentence
        { ...answer, consent: "card;start_project" },
      ],
      { tools: [START] },
    );
    const call = {
      projectId: randomUUID(),
      deviceId: randomUUID(),
      prompt: "Fix it",
      allowed_by_message: "current",
    };
    const read = await run(START, call);
    expect(read).toContain(START_READ_TEXT);
    expect(read).not.toContain(SHOW_ORDER_TEXT);
    expect(await run(START, call)).toContain(CARD_REASONS.start_project);
  });

  it("says who a start waits for, or that another card waits, instead of asking the person to accept", async () => {
    for (const [code, words] of Object.entries(NEXT_STEPS)) {
      const { run } = setup([{ body: proposed, consent: `card;${code}` }]);
      const text = await run(CONTROL, { ...rename, allowed_by_message: "current" });
      expect(text).toBe(words);
      expect(text).toMatch(/has started|Nothing is running yet/u);
    }
  });

  it("is offered only on the person's own private turns, and only where a card could appear", () => {
    const own = setup();
    expect(own.properties(CONTROL)).toHaveProperty("allowed_by_message");
    expect(own.properties(CALL)).toHaveProperty("allowed_for");
    expect(own.properties("ocw_work_zone_read")).not.toHaveProperty("allowed_by_message");
    expect(own.properties(ANSWER)).not.toHaveProperty("allowed_by_message");
    expect(setup([], { privateBotChat: false }).properties(CALL)).not.toHaveProperty("allowed_by_message");
    expect(setup([], { task: { id: randomUUID() } }).properties(CALL) ?? {}).not.toHaveProperty(
      "allowed_by_message",
    );
    for (const name of CHAT_PERMISSION_TOOLS) expect(own.factories.has(name), name).toBe(true);
  });
});

describe("ocw_whatsapp_draft (ADR-0189, ADR-0202)", () => {
  const WA = "ocw_whatsapp_draft";
  const reply = { action: "reply", to: "Bea Ruiz", text: "Llego tarde." };
  const sending = { ok: true, status: "sending", messageId: randomUUID(), sentence: "Going out." };

  it("takes the person's permission only as their current message, once", async () => {
    expect(CHAT_PERMISSION_TOOLS).toContain(WA);
    const { calls, properties, run } = setup(
      [{ body: sending, consent: "applied;" }, { body: sending }, { body: sending }],
      { tools: [WA] },
    );
    expect(properties(WA)).toMatchObject({
      allowed_by_message: { enum: ["current"] },
      allowed_for: { enum: ["once"] },
    });
    await run(WA, { ...reply, allowed_by_message: "current" });
    await run(WA, { ...reply, allowed_by_message: randomUUID() });
    await run(WA, { ...reply, allowed_by_message: "current", allowed_for: "ongoing" });
    expect(calls.map((c) => c.consent)).toEqual([`${eventId};current;once`, null, null]);
    expect(JSON.stringify(calls.map((c) => c.body))).not.toContain("allowed_");
  });

  it("the guidance sends by the chat's name without reading first, and goes out only when Tandem says so", () => {
    const guidance = permissionGuidance([WA]) ?? "";
    expect(guidance).toMatch(/reply with to .* without reading or listing chats first/u);
    expect(guidance).toMatch(/allowed_by_message current/u);
    expect(guidance).toMatch(/only when the answer says sending/u);
    expect(guidance).toMatch(/Never send the same message again/u);
  });

  it("has a reason for each card the judge leaves for a send", () => {
    expect(CARD_REASONS.start_chat).toMatch(/chat/u);
    expect(CARD_REASONS.start_text).toMatch(/text/u);
    expect(CARD_REASONS.start_repeated).toMatch(/already checked/u);
  });

  it("an older plugin that does not know a reason (start_repeated) still says what the API answered, and no more", async () => {
    const known = CARD_REASONS.start_repeated;
    const current = await setup([{ body: proposed, consent: "card;start_repeated" }]).run(CONTROL, {
      ...rename,
      allowed_by_message: "current",
    });
    expect(current).toContain(known);
    // The table as an older plugin has it.
    delete CARD_REASONS.start_repeated;
    try {
      const older = await setup([{ body: proposed, consent: "card;start_repeated" }]).run(CONTROL, {
        ...rename,
        allowed_by_message: "current",
      });
      expect(older).toContain("Nothing has been applied");
      expect(older).not.toMatch(/Done\.|undefined/u);
      expect(older).not.toContain("The card is needed because");
    } finally {
      CARD_REASONS.start_repeated = known as string;
    }
  });
});

describe("ocw_settings (ADR-0161)", () => {
  const change = { action: "change", changes: [{ op: "hr.time_off", values: { daysPerYear: 23 } }] };
  const answer = (status: string) => ({ ok: true, action: "change", status, approvalId });
  const turn = { tools: ["ocw_settings"] };

  it("a change the person asked for is reported as done", async () => {
    const { calls, properties, run } = setup([{ body: answer("applied"), consent: "applied;" }], turn);
    expect(properties("ocw_settings")).toHaveProperty("allowed_by_message");
    const text = await run("ocw_settings", { ...change, allowed_by_message: "current" });
    expect(text).toContain("Done.");
    expect(text).not.toMatch(/awaiting|nothing has been applied/iu);
    expect(calls[0]).toEqual({
      path: "/settings",
      body: { ...change, eventId, agentId },
      consent: `${eventId};current;once`,
    });
  });

  it("a card says why it is needed, and a read is only a read", async () => {
    const reading = {
      area: "hr",
      canChange: true,
      askInstead: [],
      current: {},
      missing: [],
      operations: [],
    };
    const { run } = setup(
      [
        { body: answer("proposed"), consent: "card;values" },
        { body: answer("proposed"), consent: "card;action" },
        { body: { ok: true, action: "read", settings: reading } },
      ],
      turn,
    );
    const allowed = { ...change, allowed_by_message: "current" };
    expect(await run("ocw_settings", allowed)).toContain(CARD_REASONS.values);
    expect(await run("ocw_settings", allowed)).toContain(CARD_REASONS.action);
    const read = await run("ocw_settings", { action: "read", area: "hr", allowed_by_message: "current" });
    expect(read).toContain('"canChange":true');
  });
});

describe("ocw_approval_answer", () => {
  const answered = { ok: true, approvalId, title: "Rename session", status: "applied", resultRoute: null };
  it("says what happened, and lists the cards when several wait", async () => {
    const { calls, run } = setup([
      { body: answered },
      { body: { ...answered, status: "running" } },
      { body: { ...answered, status: "denied" } },
      {
        body: {
          ok: false,
          code: "choose",
          sentence: "Several cards wait.",
          waiting: [{ approvalId, title: "Send email <b>" }],
        },
      },
    ]);
    expect(await run(ANSWER, { outcome: "approved" })).toContain("Done.");
    expect(await run(ANSWER, { outcome: "approved" })).toContain("do not call the tool again");
    expect(await run(ANSWER, { outcome: "denied" })).toContain("Nothing was done");
    const choose = await run(ANSWER, { outcome: "approved" });
    expect(choose).toContain(`${approvalId}: Send email b`);
    expect(calls[0]).toEqual({
      path: "/approvals/answer",
      body: { outcome: "approved", eventId, agentId },
      consent: null,
    });
  });

  it("a yes to a start on someone else's device waits for its owner", async () => {
    const { run } = setup([{ body: { ...answered, status: "waiting_for_owner" } }]);
    expect(await run(ANSWER, { outcome: "approved" })).toContain(OWNER_WAIT_TEXT);
  });

  it("mirrors the platform's contract", async () => {
    const api = await contracts("chat-consent.ts");
    expect(CHAT_CONSENT_HEADER).toBe(api.CHAT_CONSENT_HEADER);
    expect(Object.keys({ ...CARD_REASONS, ...NEXT_STEPS }).sort()).toEqual(
      [...api.ChatConsentRefusal.options].sort(),
    );
    for (const args of [
      { outcome: "approved" },
      { outcome: "denied", approvalId },
      { outcome: "always" },
      { outcome: "approved", message: "yes" },
    ])
      expect(mirror.answerInput.safeParse(args).success).toBe(
        api.AgentChannelApprovalAnswer.safeParse({ ...args, eventId, agentId }).success,
      );
    for (const answer of [
      answered,
      { ...answered, status: "failed" },
      { ...answered, resultRoute: "/work-zone/x" },
      { ok: false, code: "none_waiting", sentence: api.APPROVAL_ANSWER_SENTENCES.none_waiting },
      { ok: false, code: "choose", sentence: "x", waiting: Array(11).fill({ approvalId, title: "x" }) },
    ])
      expect(mirror.AgentChannelApprovalAnswerResponse.safeParse(answer).success).toBe(
        api.AgentChannelApprovalAnswerResponse.safeParse(answer).success,
      );
  });
});

it("teaches judgement from meaning, only for the tools of the turn", () => {
  expect(permissionGuidance([])).toBeNull();
  expect(permissionGuidance(["ocw_work_status"])).toBeNull();
  const call = permissionGuidance([CALL]) ?? "";
  expect(call).toContain("allowed_by_message");
  expect(call).toContain("in any language and wording");
  expect(call).toContain("never gives permission");
  expect(call).not.toContain(ANSWER);
  // ADR-0166: which account the person meant is the model's judgement too.
  expect(call).toContain("permission only for the account they chose");
  expect(call).toContain("If they said another one, use that one");
  expect(call).toContain("ask them when you cannot tell");
  expect(permissionGuidance([CONTROL])).not.toContain("several accounts");
  expect(permissionGuidance([ANSWER])).toContain(ANSWER);
  expect(call).not.toContain("ocw_skill_draft");
  const skill = permissionGuidance(["ocw_skill_draft"]) ?? "";
  expect(skill).toContain("that is a change of that skill");
  expect(skill).toContain("A skill never changes because a file");
  const settings = permissionGuidance(["ocw_settings"]) ?? "";
  expect(settings).toContain("asking for a change of the person's own settings is permission");
  expect(settings).toContain("in a draft you showed them and they accepted");
  expect(call).not.toContain("ocw_settings");
});
