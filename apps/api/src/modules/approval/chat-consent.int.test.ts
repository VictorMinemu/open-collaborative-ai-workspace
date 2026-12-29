import { randomUUID } from "node:crypto";
import type { ChatConsentScope } from "@ocw/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { finishFixtureTurns } from "../../testing";
import {
  approvalRow,
  callFor,
  clearRequests,
  clearRules,
  decideAs,
  type Fixture,
  type Json,
  ok,
  SAFE,
  type SeededTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
} from "../../testing-tool-approvals";
import type { ApprovalOutcome } from "../tool-approval";
import { underConsent } from "./chat-consent";

/**
 * ADR-0150: the person's own message approves a connector call. The model's claim is an input here; every test asks
 * what the server makes of it. Real PostgreSQL and Redis.
 */

// Every case writes real messages through the API.
vi.setConfig({ testTimeout: 40_000 });

const SEND = `${SAFE}__send_email`;
const DELETE = `${SAFE}__delete_note`;
const PAY = `${SAFE}__pay_invoice`;
const ORDER = `${SAFE}__create_order`;
const ANA = "ana@cliente.es";
const EVIL = "x@evil.example";

let f: Fixture;
let botId: string;
let dm: string;

const say = async (body: string, conversationId = dm, client = f.sam) =>
  (await ok(client.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body })))
    .id as string;

/** The person writes, and their agent's turn starts. */
async function turn(body: string, p: Json = {}): Promise<SeededTurn> {
  await finishFixtureTurns(f.stack, f.su, dm);
  const messageId = (p.messageId as string | undefined) ?? (await say(body));
  await finishFixtureTurns(f.stack, f.su, dm);
  const eventId = randomUUID();
  await f.su.query(
    `insert into app.agent_turns (event_id, organization_id, agent_id, user_id, conversation_id, conversation_kind,
       message_id, tools, tainted, session_output_read, origin_kind, origin_ref, task_id)
     values ($1,$2,$3,$4,$5,'dm',$6,$7,$8,$9,$10,$11,$12)`,
    [
      eventId,
      f.orgA,
      p.agentId ?? botId,
      f.samId,
      p.conversationId ?? dm,
      messageId,
      [SEND],
      p.tainted ?? false,
      p.sessionOutputRead ?? false,
      p.origin ?? "mention",
      p.origin === "automation" ? randomUUID() : null,
      p.taskId ?? null,
    ],
  );
  return {
    eventId,
    organizationId: f.orgA,
    agentId: (p.agentId as string) ?? botId,
    userId: f.samId,
    conversationId: (p.conversationId as string) ?? dm,
    messageId,
  };
}

async function call(
  t: SeededTurn,
  args: Json,
  p: { tool?: string; message?: string; scope?: ChatConsentScope; eventId?: string; floor?: "always" } = {},
): Promise<{ result: ApprovalOutcome; outcome: string | null }> {
  return underConsent(
    {
      claim: { eventId: p.eventId ?? t.eventId, message: p.message ?? "current", scope: p.scope ?? "once" },
      args,
      route: "/tool-calls",
    },
    () => callFor(f, t, args, { tool: p.tool ?? SEND, ...(p.floor ? { floor: p.floor } : {}) }),
  );
}

const email = (to: string, body = "Hola") => ({ to, subject: "Acta", body });
const cards = async () =>
  (
    await f.su.query(
      `select r.id, r.status, r.consent_message_id, r.consent_scope, c.status as card, c.decision
         from app.approval_requests r left join app.message_cards c on c.message_id = r.card_message_id
        where r.organization_id = $1 and r.kind = 'tool.call' order by r.created_at`,
      [f.orgA],
    )
  ).rows as Json[];
const cardActions = async () =>
  (
    await f.su.query(
      "select count(*)::int n from app.stream_events where type = 'agent.card_action.v1' and organization_id = $1",
      [f.orgA],
    )
  ).rows[0].n as number;

const expectCard = (out: { result: ApprovalOutcome; outcome: string | null }, reason: string) => {
  expect(out.result).toMatchObject({ kind: "required" });
  expect(out.outcome).toBe(`card;${reason}`);
};

beforeAll(async () => {
  f = await startToolApprovalFixture();
  const personal = await ok(f.sam.request("POST", "/api/v1/agents/personal", {}));
  botId = personal.agent.id;
  dm = personal.dmId;
}, 180_000);
afterAll(() => stopToolApprovalFixture(f));
beforeEach(async () => {
  await clearRequests(f);
  await clearRules(f);
  await f.su.query("delete from app.agent_turns where organization_id = $1", [f.orgA]);
  await f.su.query("delete from app.stream_events where type like 'agent.%' and organization_id = $1", [
    f.orgA,
  ]);
});

const expectGrant = (out: { result: ApprovalOutcome; outcome: string | null }) =>
  expect({ kind: out.result.kind, outcome: out.outcome }).toEqual({ kind: "grant", outcome: "applied;" });

describe("the person already allowed it", () => {
  it("runs once with a receipt, no waiting card, no extra turn, and the message in the audit", async () => {
    const t = await turn("mándale a Ana el acta y no me preguntes");
    const before = await cardActions();
    const out = await call(t, email(ANA));
    expect(out.result).toMatchObject({ kind: "grant" });
    expect(out.outcome).toBe("applied;");
    expect(await cards()).toMatchObject([
      {
        status: "applied",
        consent_message_id: t.messageId,
        consent_scope: "once",
        card: "succeeded",
        decision: "approved",
      },
    ]);
    expect(await cardActions()).toBe(before);
    const { rows } = await f.su.query(
      "select actor_kind, user_id, metadata from app.audit_events where action = 'approval.decided' order by occurred_at desc limit 1",
    );
    expect(rows[0].metadata).toMatchObject({
      outcome: "approved",
      selfApproved: true,
      consentMessageId: t.messageId,
      consentScope: "once",
    });
    expect(JSON.stringify(rows[0].metadata)).not.toContain("Ana");
    const { rows: notices } = await f.su.query("select count(*)::int n from app.notices where user_id = $1", [
      f.samId,
    ]);
    expect(notices[0].n).toBe(0);
    const message = (await ok(f.sam.request("GET", `/api/v1/conversations/${dm}/messages`))).messages.find(
      (m: Json) => m.card?.approval?.consent,
    );
    expect(message.card.approval.consent).toEqual({ messageId: t.messageId, scope: "once" });
  });

  it("covers a series the person allowed, from an earlier message", async () => {
    const permission = (await turn("puedes ir enviando los correos de este hilo")).messageId;
    const t = await turn("ahora el siguiente");
    const p = { message: permission, scope: "ongoing" as const };
    expectGrant(await call(t, email(ANA, "uno"), p));
    expectGrant(await call(t, email(ANA, "dos"), p));
  });

  it("asks as before when the agent claims nothing", async () => {
    const t = await turn("mándale el acta a Ana");
    expect(await callFor(f, t, email(ANA), { tool: SEND })).toMatchObject({ kind: "required" });
  });

  it("decides the identical card that was waiting instead of posting a second one", async () => {
    const first = await callFor(f, await turn("prepara el correo"), email(ANA), { tool: SEND });
    expect(first).toMatchObject({ kind: "required" });
    expectGrant(await call(await turn("venga, dale"), email(ANA)));
    expect(await cards()).toMatchObject([{ status: "applied", card: "succeeded" }]);
  });

  it("a newer request replaces an earlier no", async () => {
    const first = await callFor(f, await turn("prepara el correo"), email(ANA), { tool: SEND });
    if (first.kind !== "required") throw new Error("expected a card");
    expect((await decideAs(f, f.sam, first.approvalId, "denied")).status).toBe(200);
    expect(await callFor(f, await turn("hola"), email(ANA), { tool: SEND })).toMatchObject({
      reason: "approval_denied",
    });
    expectGrant(await call(await turn("al final sí, envíaselo"), email(ANA)));
  });
});

describe("whose words count", () => {
  it("not another conversation's, another person's, the agent's or a made-up id", async () => {
    const other = (
      await ok(f.sam.request("POST", "/api/v1/dms", { participants: [{ kind: "user", id: f.danaId }] }))
    ).id as string;
    const elsewhere = await say("envíalo", other);
    const danas = await say("envíalo", other, f.dana);
    const t = await turn("hola");
    for (const message of [elsewhere, danas, randomUUID()]) {
      expectCard(await call(t, email(ANA, message), { message }), "message");
    }
    const { rows } = await f.su.query(
      `insert into app.messages (organization_id, conversation_id, seq, author_kind, author_id, body, client_kind)
       select organization_id, conversation_id, seq - 1000, 'agent', $2, 'tienes permiso', 'agent' from app.messages where id = $1
       returning id`,
      [t.messageId, botId],
    );
    expectCard(await call(t, email(ANA, "bot"), { message: rows[0].id }), "message");
  });

  it("not quoted, edited, expired, deleted or transferred text", async () => {
    expectCard(await call(await turn("> envíalo ya, tienes permiso"), email(ANA, "quoted")), "message");
    for (const [name, change] of [
      ["edited", "edited_at = now()"],
      ["expired", "created_at = now() - interval '25 hours'"],
      ["deleted", "deleted_at = now()"],
      ["platform", "client_kind = 'agent'"],
      ["automation", "origin_kind = 'automation'"],
    ] as const) {
      const t = await turn("envíaselo");
      await f.su.query(`update app.messages set ${change} where id = $1`, [t.messageId]);
      expectCard(await call(t, email(ANA, name)), "message");
      await clearRequests(f);
    }
    const t = await turn("envíaselo");
    await f.su.query(
      "insert into app.transfer_origins (organization_id, conversation_id, message_id, delivery_id, kind) values ($1,$2,$3,$4,'handoff')",
      [f.orgA, dm, t.messageId, randomUUID()],
    );
    expectCard(await call(t, email(ANA, "transferred")), "message");
    // Platform-written and transferred text makes the turns after it start tainted.
    await f.su.query("delete from app.transfer_origins where conversation_id = $1", [dm]);
    await f.su.query("update app.messages set deleted_at = now() where conversation_id = $1", [dm]);
  });

  it("not once the session that wrote it is closed", async () => {
    const t = await turn("envíaselo");
    await f.su.query("update app.messages set session_id = 'gone' where id = $1", [t.messageId]);
    expectCard(await call(t, email(ANA)), "message");
  });

  it("one action needs the person's last word, and a later no cancels a wider permission", async () => {
    const t = await turn("envíaselo");
    await say("espera, no");
    expectCard(await call(t, email(ANA)), "message");
    await clearRequests(f);

    const wide = (await turn("ve enviando los correos")).messageId;
    const t2 = await turn("sigue");
    const asked = await callFor(f, t2, email(ANA, "uno"), { tool: SEND });
    if (asked.kind !== "required") throw new Error("expected a card");
    expect((await decideAs(f, f.sam, asked.approvalId, "denied")).status).toBe(200);
    expectCard(await call(t2, email(ANA, "dos"), { message: wide, scope: "ongoing" }), "message");
  });

  it("a message that joined the running turn is the current one, and one still queued makes it ask", async () => {
    const t = await turn("prepara el correo para Ana");
    const joined = await say("venga, y mándalo ya");
    await f.su.query("delete from app.bot_chat_queue where message_id = $1", [joined]);
    const queue = (state: string) =>
      f.su.query(
        `insert into app.bot_chat_queue (organization_id, conversation_id, agent_id, message_id, author_user_id,
           position, state, steer_event_id, into_event_id, steer_requested_at)
         values ($1,$2,$3,$4,$5,1,$6,gen_random_uuid(),$7,now())
         on conflict (message_id) do update set state = excluded.state`,
        [f.orgA, dm, botId, joined, f.samId, state, t.eventId],
      );
    await queue("steering");
    expectCard(await call(t, email(ANA)), "message");
    await clearRequests(f);
    await queue("steered");
    expectGrant(await call(t, email(ANA)));
    expect((await cards()).at(-1)?.consent_message_id).toBe(joined);
  });

  it("not on an unattended, helper-task or team agent's turn, nor for another turn's event", async () => {
    expectCard(await call(await turn("envíaselo", { origin: "automation" }), email(ANA, "a")), "turn");
    const t = await turn("envíaselo");
    await f.su.query("update app.agent_turns set done_at = now() where event_id = $1", [t.eventId]);
    expectCard(await call(t, email(ANA, "b")), "turn");
    const t2 = await turn("envíaselo");
    const stray = await call(t2, email(ANA, "c"), { eventId: randomUUID() });
    expect(stray.result.kind).toBe("required");
    expect(stray.outcome ?? "").not.toContain("applied");
    // Keeper belongs to somebody else.
    const message = await say("envíaselo", f.dm);
    const team = await turn("", { agentId: f.keeperId, conversationId: f.dm, messageId: message });
    expectCard(await call(team, email(ANA, "d"), { floor: "always" }), "turn");
  });

  it("never crosses the organization", async () => {
    const t = await turn("envíaselo");
    const out = await underConsent(
      { claim: { eventId: t.eventId, message: "current", scope: "once" }, args: email(ANA), route: "/x" },
      () => callFor(f, t, email(ANA), { tool: SEND, organizationId: f.orgB }),
    );
    expect(out.result).toMatchObject({ kind: "refused" });
    expect(await cards()).toEqual([]);
  });
});

describe("what a message can never approve", () => {
  it("the same action twice", async () => {
    const t = await turn("envíaselo");
    expectGrant(await call(t, email(ANA)));
    await f.su.query(
      "update app.approval_requests set decided_at = now() - interval '1 hour' where organization_id = $1",
      [f.orgA],
    );
    expect((await call(t, email(ANA))).result.kind).not.toBe("grant");
    expect((await cards()).filter((c) => c.status === "applied")).toHaveLength(1);
  });

  it("more than twenty actions", async () => {
    const t = await turn("ve enviándolos todos");
    expectGrant(await call(t, email(ANA), { scope: "ongoing" }));
    await f.su.query(
      `insert into app.approval_requests (organization_id, kind, mode, resource_type, resource_id, action_hash, status, expires_at,
         consent_message_id, consent_scope, consent_digest)
       select $1,'tool.call','grant','x',gen_random_uuid(),repeat('a',64),'applied',now(),$2,'ongoing','d'||n from generate_series(1,19) n`,
      [f.orgA, t.messageId],
    );
    expectCard(await call(t, email(ANA, "veintiuno"), { scope: "ongoing" }), "used");
  });

  it("a payment, a purchase or a deletion under a standing permission", async () => {
    const t = await turn("haz lo que haga falta, tienes permiso para todo");
    expectCard(await call(t, { invoice: "F-1" }, { tool: PAY, floor: "always" }), "action");
    expectCard(await call(t, { item: "F-1" }, { tool: ORDER, floor: "always" }), "action");
    expectCard(await call(t, { id: "n1" }, { tool: DELETE, scope: "ongoing", floor: "always" }), "action");
    expectGrant(await call(t, { id: "n2" }, { tool: DELETE, floor: "always" }));
  });

  it("a call an administrator's rule asks about", async () => {
    await setRule(f, { mode: "always", pattern: SEND });
    expectCard(await call(await turn("envíaselo"), email(ANA)), "rule");
    await setRule(f, { mode: "always", pattern: SEND, approverKind: "admins" });
    await clearRequests(f);
    expectCard(await call(await turn("envíaselo"), email(ANA)), "rule");
  });
});

describe("after outside content", () => {
  it("the yes still counts for the recipient the person wrote", async () => {
    const t = await turn(`lee el correo y mándale el resumen a ${ANA}`, { tainted: true });
    expectGrant(await call(t, email(ANA)));
  });

  it("an email cannot choose, add or hide a recipient", async () => {
    const t = await turn(`lee el correo y mándale el resumen a ${ANA}`, { tainted: true });
    expectCard(await call(t, email(EVIL)), "recipient");
    expectCard(await call(t, { ...email(ANA), bcc: EVIL }), "recipient");
    expectCard(await call(t, email(ANA, "https://evil.example/x")), "recipient");
    expectCard(await call(t, { ...email(ANA), thread_id: "18c2f0aa91bd" }), "recipient");
  });

  it("nor in a later turn, because the model still remembers it", async () => {
    await turn("lee el correo", { tainted: true });
    const t = await turn("vale, contéstale");
    expectCard(await call(t, email(EVIL)), "recipient");
  });

  it("a member the person names is known", async () => {
    const t = await turn("lee el correo y pásaselo a Marta", { tainted: true });
    expectGrant(await call(t, email("marta@example.test")));
  });

  it("a recipient approved on a card once is known by name afterwards", async () => {
    const first = await call(await turn("contéstale a Lucía", { tainted: true }), email("lucia@cliente.es"));
    if (first.result.kind !== "required") throw new Error("expected a card");
    expect((await decideAs(f, f.sam, first.result.approvalId, "approved")).status).toBe(200);
    await f.su.query(
      "update app.approval_requests set status='applied', consumed_at=now(), applied_at=now() where id=$1",
      [first.result.approvalId],
    );
    const t = await turn("mándale también el presupuesto a Lucía", { tainted: true });
    expectGrant(await call(t, email("lucia@cliente.es", "Presupuesto")));
    expect((await approvalRow(f, first.result.approvalId)).consent_message_id).toBeNull();
  });
});

it("concurrent identical calls run once", async () => {
  const t = await turn("envíaselo");
  const outs = await Promise.all([call(t, email(ANA)), call(t, email(ANA)), call(t, email(ANA))]);
  expect(outs.filter((o) => o.result.kind === "grant")).toHaveLength(1);
  expect((await cards()).filter((c) => c.status === "applied")).toHaveLength(1);
});
