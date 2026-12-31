import { type AgentMentionEvent, CHAT_CONSENT_HEADER, WhatsAppDraftResponse } from "@ocw/contracts";
import { messagingPersonalDrafts } from "@ocw/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { type Json, ok, type Res, SANDBOX_CELL_TOKEN } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { personalChatHandle } from "./personal-ingest";
import { sendBlock } from "./personal-send";
import { PairingFrames } from "./qr";
import type { MessagingFixture } from "./testing";
import { eventually } from "./testing-telegram";
import { personalWorker, seedPersonalLink } from "./testing-whatsapp";
import { createWhatsAppController } from "./whatsapp";

// ADR-0189: a WhatsApp the person asks for in their private chat always waits on its card, which shows the chat and the
// whole text. The agent names the chat by what the person wrote and the API finds it; the person's tap, or a yes they
// type under the card, sends it. The call itself never sends, whatever permission the plugin claims with it. Sending
// turned off is turned on only by a yes to the card that says what that means, or the tap.
let s: BotChatStack;
let link: { organizationId: string; linkId: string; epoch: number; writer: string; revision: number };
const worker = personalWorker();
let controller: ReturnType<typeof createWhatsAppController>;
const JIDS = {
  team: "120363000000000101@g.us",
  club: "120363000000000102@g.us",
  ana: "34600000101@s.whatsapp.net",
  anaMaria: "34600000102@s.whatsapp.net",
  leo: "34600000103@s.whatsapp.net",
  sales1: "34600000104@s.whatsapp.net",
  sales2: "34600000105@s.whatsapp.net",
  hidden: "34600000106@s.whatsapp.net",
  bea: "34600000107@s.whatsapp.net",
} as const;
type Chat = keyof typeof JIDS;
const chats = {} as Record<Chat, string>;

async function chatId(jid: string) {
  return (
    await s.su.query("select id from app.messaging_personal_chats where link_id = $1 and handle = $2", [
      link.linkId,
      personalChatHandle(s.core, link.linkId, jid),
    ])
  ).rows[0]?.id as string;
}
const sending = (on: boolean) =>
  s.su.query("update app.messaging_personal set allow_send = $2 where link_id = $1", [link.linkId, on]);

beforeAll(async () => {
  s = await startBotChatStack();
  controller = createWhatsAppController(
    { core: s.core, perms: createPermissionService(s.core) },
    new PairingFrames(),
    worker.connect,
    60_000,
    { idleMs: 600_000 },
  );
  link = await seedPersonalLink({ su: s.su, org: s.orgA } as unknown as MessagingFixture, s.samId);
  await sending(true);
  const { revision, ...lease } = link;
  await controller.start(lease, revision);
  const peer = worker.peer(link.linkId);
  await peer.started;
  for (const frame of [{ kind: "identity", identity: "34611009101" }, { kind: "drained" }] as const)
    expect((await peer.emit(frame)).kind).toBe("ack");
  await peer.emit({
    kind: "chats",
    items: [
      { jid: JIDS.team, group: true, name: "Equipo producto", nameSource: "subject", lastAt: null },
      { jid: JIDS.club, group: true, name: "Club de lectura", nameSource: "subject", lastAt: null },
      { jid: JIDS.ana, group: false, name: "Ana", nameSource: "contact", lastAt: null },
      { jid: JIDS.anaMaria, group: false, name: "Ana María", nameSource: "contact", lastAt: null },
      { jid: JIDS.leo, group: false, name: "Leo", nameSource: "push", lastAt: null },
      { jid: JIDS.sales1, group: false, name: "Ventas", nameSource: "contact", lastAt: null },
      { jid: JIDS.sales2, group: false, name: "Ventas", nameSource: "contact", lastAt: null },
      { jid: JIDS.hidden, group: false, name: "Private", nameSource: "contact", lastAt: null },
      { jid: JIDS.bea, group: false, name: "Bea Ruiz", nameSource: "contact", lastAt: null },
    ],
  });
  await eventually(async () => !!(await chatId(JIDS.bea)) && !!(await chatId(JIDS.hidden)));
  for (const [key, jid] of Object.entries(JIDS)) chats[key as Chat] = await chatId(jid);
  await s.su.query(
    "update app.messaging_personal_chats set allowed = true, allowed_at = now() where link_id = $1 and id <> all($2)",
    [link.linkId, [chats.hidden]],
  );
}, 240_000);
afterAll(async () => {
  await controller?.close();
  await s?.stop();
});
// Each case starts with no card waiting: the cap of ten waiting drafts per agent and owner is another test's subject.
beforeEach(async () => {
  await s.su.query("update app.approval_requests set expires_at = now() where status = 'pending'");
  // Many turns in one suite: the bot's daily turn limit is another test's subject too.
  await s.su.query("update app.agent_usage_daily set turns = 0 where agent_id = $1", [s.botId]);
});

/** One `ocw_whatsapp_draft` call, with a permission claim beside it if given (today's plugin adds none). */
async function draft(
  event: AgentMentionEvent,
  body: Json,
  claim: string | null = null,
): Promise<{ answer: WhatsAppDraftResponse; consent: string | null }> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1/whatsapp/draft`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${SANDBOX_CELL_TOKEN}`,
      "content-type": "application/json",
      ...(claim ? { [CHAT_CONSENT_HEADER]: `${event.eventId};${claim}` } : {}),
    },
    body: JSON.stringify({ eventId: event.eventId, agentId: event.agent.id, action: "reply", ...body }),
  });
  const json = (await res.json()) as Json;
  if (res.status !== 200) throw new Error(`draft ${res.status}: ${JSON.stringify(json)}`);
  return { answer: WhatsAppDraftResponse.parse(json), consent: res.headers.get(CHAT_CONSENT_HEADER) };
}
const answerCard = (event: AgentMentionEvent, outcome: "approved" | "denied" = "approved") =>
  s.cell("/approvals/answer", { eventId: event.eventId, agentId: event.agent.id, outcome });
async function draftsOf(eventId: string) {
  const { rows } = await s.su.query(
    `select d.*, r.id as approval_id, r.status as approval_status, r.consent_message_id, r.action_hash,
            r.card_warnings
       from app.messaging_personal_drafts d
       left join app.approval_requests r on r.resource_id = d.id and r.kind = 'whatsapp.send'
      where d.event_id = $1 order by d.created_at`,
    [eventId],
  );
  return rows as Json[];
}
async function jobsOf(draftIds: string[]) {
  const { rows } = await s.su.query(
    "select data from pgboss.job where name = 'messaging.personal.send' and data->>'draftId' = any($1::text[])",
    [draftIds],
  );
  return rows;
}
const turnOf = async (eventId: string) =>
  (await s.su.query("select tainted from app.agent_turns where event_id = $1", [eventId])).rows[0] as Json;
const allowSend = async () =>
  (await s.su.query("select allow_send from app.messaging_personal where link_id = $1", [link.linkId]))
    .rows[0]?.allow_send as boolean;
const viewOf = async (approvalId: string) =>
  (await ok(s.sam.request("GET", `/api/v1/me/whatsapp/sends/${approvalId}`) as Promise<Res>)) as Json;
const scopeIs = (scope: "all" | "chosen") =>
  s.su.query("update app.messaging_personal set scope = $2 where link_id = $1", [link.linkId, scope]);
/** The person writes again in the same chat after the last turn ended. */
async function writes(chat: string, event: AgentMentionEvent, text: string) {
  await s.done(event);
  const message = await s.post(chat, text);
  return s.mention(message.id);
}

describe("a WhatsApp the person asks for in their private chat", () => {
  it("waits on its card whatever permission comes with the call, and goes out on a yes to it", async () => {
    const { id, event } = await s.open("Mándale un WhatsApp a Bea Ruiz diciendo que es un mensaje de prueba");
    const text = "canary-card Hola, esto es un mensaje de prueba de mi agente.";
    const { answer, consent } = await draft(event, { to: "Bea Ruiz", text }, "current;once");
    expect(answer).toMatchObject({ ok: true, status: "card_posted" });
    expect(answer.ok && answer.sentence).toMatch(/Nothing is sent unless they approve it there/);
    expect(consent).not.toMatch(/^applied/);
    const [row] = await draftsOf(event.eventId);
    expect(row).toMatchObject({
      chat_id: chats.bea,
      state: "pending",
      digest: sha256Hex(text),
      approval_status: "pending",
      consent_message_id: null,
    });
    expect(await jobsOf([row?.id])).toHaveLength(0);
    // Finding the chat read nothing from WhatsApp: the turn is as clean as it started.
    expect((await turnOf(event.eventId)).tainted).toBe(false);
    // The card shows the chat and the whole text the yes is about.
    expect((await viewOf(row?.approval_id)).view).toMatchObject({
      chatName: "Bea Ruiz",
      group: false,
      body: text,
    });

    const yes = await writes(id, event, "Sí");
    expect(await ok(answerCard(yes))).toMatchObject({ ok: true, status: "applied" });
    expect((await draftsOf(event.eventId))[0]).toMatchObject({
      state: "queued",
      approval_status: "applied",
      consent_message_id: yes.message.id,
    });
    expect(await jobsOf([row?.id])).toHaveLength(1);

    // Asked again for the same text to the same chat: it may already have gone out, so only the tap sends it again.
    const again = await draft(yes, { to: "Bea Ruiz", text });
    expect(again.answer).toMatchObject({ ok: true, status: "card_posted" });
    const yes2 = await writes(id, yes, "Sí, mándalo");
    expect(await ok(answerCard(yes2))).toMatchObject({ ok: false, code: "review_needed" });
    const rows = await draftsOf(yes.eventId);
    expect(rows.map((r) => r.state)).toEqual(["pending"]);
    expect(await jobsOf(rows.map((r) => r.id))).toHaveLength(0);
    await s.done(yes2);
  });

  it("the same call again after the tap is that send, never a second one", async () => {
    const { event } = await s.open("Mándale a Bea Ruiz que nos vemos");
    const text = "canary-tapped Nos vemos.";
    await draft(event, { to: "Bea Ruiz", text });
    const [row] = await draftsOf(event.eventId);
    const decided = await s.sam.request("POST", `/api/v1/approvals/${row?.approval_id}/decision`, {
      outcome: "approved",
      actionHash: row?.action_hash,
    });
    expect(decided.status).toBe(200);
    const again = await draft(event, { to: "Bea Ruiz", text });
    expect(again.answer).toMatchObject({ ok: true, status: "card_posted" });
    expect(again.answer.ok && again.answer.sentence).toMatch(/do not send it again/);
    expect(await draftsOf(event.eventId)).toHaveLength(1);
    expect(await jobsOf([row?.id])).toHaveLength(1);
    await s.done(event);
  });

  it("a yes never counts for a text the card cannot show whole", async () => {
    const { id, event } = await s.open("Mándale a Bea Ruiz la lista de la compra");
    const long = Array.from({ length: 20 }, (_, i) => `canary-long línea ${i + 1}`).join("\n");
    expect((await draft(event, { to: "Bea Ruiz", text: long })).answer).toMatchObject({
      status: "card_posted",
    });
    const yes = await writes(id, event, "Sí");
    expect(await ok(answerCard(yes))).toMatchObject({ ok: false, code: "review_needed" });
    expect((await draftsOf(event.eventId))[0]).toMatchObject({
      state: "pending",
      approval_status: "pending",
    });
    await s.done(yes);
  });

  it("a yes never counts for a name the other person chose for themselves", async () => {
    const { id, event } = await s.open("Dile a Leo que ya está");
    expect((await draft(event, { to: "Leo", text: "canary-push Ya está." })).answer).toMatchObject({
      status: "card_posted",
    });
    const yes = await writes(id, event, "Sí");
    expect(await ok(answerCard(yes))).toMatchObject({ ok: false, code: "review_needed" });
    await s.done(yes);
  });

  it("never sends again on a yes a text whose outcome is unknown", async () => {
    const { id, event } = await s.open("Mándale a Bea Ruiz que confirmo");
    const text = "canary-unknown confirmo";
    await draft(event, { to: "Bea Ruiz", text });
    const [first] = await draftsOf(event.eventId);
    await s.su.query(
      "update app.messaging_personal_drafts set state = 'unknown', body = null where id = $1",
      [first?.id],
    );
    await s.su.query("update app.approval_requests set status = 'applied' where id = $1", [
      first?.approval_id,
    ]);
    const next = await writes(id, event, "Mándale a Bea Ruiz que confirmo");
    expect((await draft(next, { to: "Bea Ruiz", text })).answer).toMatchObject({ status: "card_posted" });
    const yes = await writes(id, next, "Sí");
    expect(await ok(answerCard(yes))).toMatchObject({ ok: false, code: "review_needed" });
    await s.done(yes);
  });

  it("several chats in one message are one card each", async () => {
    const { event } = await s.open("Dile a Bea Ruiz y al grupo Equipo producto que llego a las cinco");
    const text = "canary-two Llego a las cinco.";
    expect((await draft(event, { to: "Bea Ruiz", text })).answer).toMatchObject({ status: "card_posted" });
    expect((await draft(event, { to: "Equipo producto", text })).answer).toMatchObject({
      status: "card_posted",
    });
    const rows = await draftsOf(event.eventId);
    expect(rows.map((r) => [r.chat_id, r.state])).toEqual([
      [chats.bea, "pending"],
      [chats.team, "pending"],
    ]);
    expect(await jobsOf(rows.map((r) => r.id))).toHaveLength(0);
    await s.done(event);
  });

  it("answers a name it cannot place with a fixed sentence and no chat names", async () => {
    const { event } = await s.open("Escribe a Ventas, a Private y a Nadie que mañana no hay reunión");
    const text = "canary-names Mañana no hay reunión.";
    const several = await draft(event, { to: "Ventas", text });
    expect(several.answer).toMatchObject({ ok: false, code: "several_chats" });
    expect((await draft(event, { to: "Private", text })).answer).toMatchObject({
      ok: false,
      code: "chat_not_allowed",
    });
    const none = await draft(event, { to: "Nadie", text });
    expect(none.answer).toMatchObject({ ok: false, code: "no_chat_named" });
    expect(JSON.stringify([several, none])).not.toMatch(/Equipo|Ana|Leo|Bea/);
    expect(await draftsOf(event.eventId)).toHaveLength(0);
    expect((await turnOf(event.eventId)).tainted).toBe(false);
    await s.done(event);
  });

  it("is not available to a turn nobody is waiting on, nor while the organization's switch is off", async () => {
    const { event } = await s.open("Mándale a Bea Ruiz que vale");
    await s.su.query("update app.agent_turns set origin_kind = 'automation' where event_id = $1", [
      event.eventId,
    ]);
    const unattended = await draft(event, { to: "Bea Ruiz", text: "canary-auto vale" }, "current;once");
    expect(unattended.answer).toMatchObject({ ok: false });
    expect(await draftsOf(event.eventId)).toHaveLength(0);
    await s.done(event);

    // An item of the owner's WhatsApp follow-up may draft, but nobody is there to mean it: the card waits.
    const automation = (
      await s.su.query(
        `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind,
           schedule_cron, time_zone, target_kind, source_kind, next_run_at)
         values ($1, 'Follow-up', $2, $3, $3, 'schedule', '*/10 * * * *', 'UTC', 'dm', 'personal_whatsapp', now())
         returning id`,
        [s.orgA, s.botId, s.samId],
      )
    ).rows[0]?.id as string;
    const item = await s.open("Mándale a Bea Ruiz que vale");
    await s.su.query(
      "update app.agent_turns set origin_kind = 'automation_item', origin_ref = $2 where event_id = $1",
      [item.event.eventId, automation],
    );
    const run = await draft(item.event, { to: "Bea Ruiz", text: "canary-item vale" }, "current;once");
    expect(run.answer).toMatchObject({ ok: true, status: "card_posted" });
    const [waiting] = await draftsOf(item.event.eventId);
    expect(waiting).toMatchObject({ state: "pending", approval_status: "pending" });
    expect(await jobsOf([waiting?.id])).toHaveLength(0);
    await s.done(item.event);

    // Turned off while the turn runs: the call decides again.
    const off = await s.open("Mándale a Bea Ruiz que vale");
    await s.su.query(
      "update app.messaging_org_settings set personal_whatsapp = false where organization_id = $1",
      [s.orgA],
    );
    try {
      expect((await draft(off.event, { to: "Bea Ruiz", text: "canary-off vale" })).answer).toMatchObject({
        ok: false,
        code: "not_enabled",
      });
      await s.done(off.event);
    } finally {
      await s.su.query(
        "update app.messaging_org_settings set personal_whatsapp = true where organization_id = $1",
        [s.orgA],
      );
    }
  });

  it("a newer draft to the same chat in a later turn replaces the one still waiting", async () => {
    const { id, event } = await s.open("Prepara un mensaje para Bea Ruiz, no lo mandes");
    expect(
      (await draft(event, { to: "Bea Ruiz", text: "canary-v1 nos vemos el lunes" })).answer,
    ).toMatchObject({
      status: "card_posted",
    });
    const [old] = await draftsOf(event.eventId);
    const fix = await writes(id, event, "Mejor di martes, y mándalo a Bea Ruiz");
    expect(
      (await draft(fix, { to: "Bea Ruiz", text: "canary-v2 nos vemos el martes" })).answer,
    ).toMatchObject({
      status: "card_posted",
    });
    const replaced = (
      await s.su.query("select state, body from app.messaging_personal_drafts where id = $1", [old?.id])
    ).rows[0];
    expect(replaced).toEqual({ state: "cancelled", body: null });
    const request = (
      await s.su.query("select status from app.approval_requests where id = $1", [old?.approval_id])
    ).rows[0];
    expect(request?.status).toBe("failed");
    // Only the newer card waits, so the yes answers it.
    const yes = await writes(id, fix, "Sí");
    expect(await ok(answerCard(yes))).toMatchObject({ ok: true, status: "applied" });
    expect((await draftsOf(fix.eventId))[0]).toMatchObject({ state: "queued" });
    await s.done(yes);
  });
});

describe("a group", () => {
  it("always warns that its members set its name, and says Group on its card", async () => {
    const { event } = await s.open("Dile al grupo Equipo producto que llego tarde");
    await draft(event, { to: "Equipo producto", text: "canary-group-card Llego tarde." });
    const [row] = await draftsOf(event.eventId);
    const shown = await viewOf(row?.approval_id);
    expect(shown.view).toMatchObject({ group: true, chatName: "Equipo producto" });
    expect(shown.view.recipientWarnings).toContain("group_named");
    await s.done(event);
  });

  it("takes a yes when the person chose it among the chats the agent may use", async () => {
    const { id, event } = await s.open("Dile al grupo Equipo producto que llego a las ocho");
    await draft(event, { to: "Equipo producto", text: "canary-group-chosen Llego a las ocho." });
    const yes = await writes(id, event, "Sí");
    expect(await ok(answerCard(yes))).toMatchObject({ ok: true, status: "applied" });
    expect((await draftsOf(event.eventId))[0]).toMatchObject({ state: "queued" });
    await s.done(yes);
  });

  it("with every chat open to the agent, takes only the tap until the person has sent to it once", async () => {
    await scopeIs("all");
    try {
      const { id, event } = await s.open("Dile al Club de lectura que el jueves no puedo");
      await draft(event, { to: "Club de lectura", text: "canary-group-all El jueves no puedo." });
      const yes = await writes(id, event, "Sí");
      expect(await ok(answerCard(yes))).toMatchObject({ ok: false, code: "review_needed" });
      const [row] = await draftsOf(event.eventId);
      expect(row).toMatchObject({ state: "pending", approval_status: "pending" });
      // The person taps it: that send is theirs, from the card.
      const decided = await s.sam.request("POST", `/api/v1/approvals/${row?.approval_id}/decision`, {
        outcome: "approved",
        actionHash: row?.action_hash,
      });
      expect(decided.status).toBe(200);
      await s.su.query(
        "update app.messaging_personal_drafts set state = 'submitted', body = null where id = $1",
        [row?.id],
      );
      await s.done(yes);

      const later = await s.open("Dile al Club de lectura que el viernes sí");
      await draft(later.event, { to: "Club de lectura", text: "canary-group-again El viernes sí." });
      const yes2 = await writes(later.id, later.event, "Sí");
      expect(await ok(answerCard(yes2))).toMatchObject({ ok: true, status: "applied" });
      await s.done(yes2);
    } finally {
      await scopeIs("chosen");
    }
  });
});

describe("sending turned off", () => {
  it("is turned on only by a yes to the card that says what it means, and the prepared message then goes out", async () => {
    await sending(false);
    try {
      const { id, event } = await s.open("Mándale a Bea Ruiz que es una prueba");
      const text = "canary-enable Es una prueba.";
      const asked = await draft(event, { to: "Bea Ruiz", text }, "current;once");
      // Asking to send is not agreeing to turn sending on: the card shows the risk first.
      expect(asked.answer).toMatchObject({ ok: true, status: "card_posted" });
      expect(asked.answer.ok && asked.answer.sentence).toMatch(/unofficial WhatsApp Web connection/);
      const [row] = await draftsOf(event.eventId);
      expect(row).toMatchObject({ enable_send: true, state: "pending", approval_status: "pending" });
      expect(row?.card_warnings.join(" ")).toMatch(/unofficial WhatsApp Web connection/);
      expect(await allowSend()).toBe(false);
      expect(await jobsOf([row?.id])).toHaveLength(0);

      const yes = await writes(id, event, "Sí, actívalo y mándalo");
      const answered = await ok(answerCard(yes));
      expect(answered).toMatchObject({ ok: true, status: "applied" });
      expect(await allowSend()).toBe(true);
      expect((await draftsOf(event.eventId))[0]).toMatchObject({
        state: "queued",
        approval_status: "applied",
      });
      expect(await jobsOf([row?.id])).toHaveLength(1);
      // Through the switch's own function, audited as the person's change.
      const audit = await s.su.query(
        "select actor_id, metadata from app.audit_events where action = 'messaging.personal_settings_changed' and resource_id = $1 order by occurred_at desc limit 1",
        [link.linkId],
      );
      expect(audit.rows[0]).toMatchObject({
        actor_id: s.samId,
        metadata: { fields: ["allowSend"], allowSend: true },
      });
      await s.done(yes);
    } finally {
      await sending(true);
    }
  });

  it("after outside content, a yes in words counts only for a text the card shows whole", async () => {
    await sending(false);
    try {
      const { id, event } = await s.open("¿Qué dice el grupo Equipo producto?");
      await ok(
        s.cell("/whatsapp/read", {
          eventId: event.eventId,
          agentId: event.agent.id,
          action: "read",
          chatRef: chats.team,
        }),
      );
      const asked = await writes(id, event, "Mándale a Bea Ruiz un resumen largo");
      const long = `canary-long ${"Una frase del resumen. ".repeat(12)}`;
      expect((await draft(asked, { to: "Bea Ruiz", text: long })).answer).toMatchObject({
        status: "card_posted",
      });
      const yes = await writes(id, asked, "Sí, actívalo");
      expect(await ok(answerCard(yes))).toMatchObject({ ok: false, code: "review_needed" });
      expect(await allowSend()).toBe(false);
      await s.done(yes);
    } finally {
      await sending(true);
    }
  });

  it("is never turned on by a yes in a turn that read WhatsApp", async () => {
    await sending(false);
    try {
      const { id, event } = await s.open("Mándale a Bea Ruiz que vale");
      expect((await draft(event, { to: "Bea Ruiz", text: "canary-taint vale" })).answer).toMatchObject({
        status: "card_posted",
      });
      const yes = await writes(id, event, "Sí");
      await ok(
        s.cell("/whatsapp/read", {
          eventId: yes.eventId,
          agentId: yes.agent.id,
          action: "chats",
          scope: "allowed",
        }),
      );
      const answered = await ok(answerCard(yes));
      expect(answered).toMatchObject({ ok: false, code: "tainted" });
      expect(await allowSend()).toBe(false);
      expect((await draftsOf(event.eventId))[0]).toMatchObject({
        state: "pending",
        approval_status: "pending",
      });
      await s.done(yes);
    } finally {
      await sending(true);
    }
  });

  it("once approved, sends nothing if sending was turned off again before it leaves", async () => {
    await sending(false);
    try {
      const { event } = await s.open("Mándale a Bea Ruiz que sí");
      await draft(event, { to: "Bea Ruiz", text: "canary-off-again sí" });
      const [row] = await draftsOf(event.eventId);
      const decided = await s.sam.request("POST", `/api/v1/approvals/${row?.approval_id}/decision`, {
        outcome: "approved",
        actionHash: row?.action_hash,
      });
      expect(decided.status).toBe(200);
      expect(await allowSend()).toBe(true);
      // The owner turns it off on the page before the worker asks for the permit.
      await sending(false);
      const block = await s.core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, async (tx) => {
        const [queued] = await tx
          .select()
          .from(messagingPersonalDrafts)
          .where(eq(messagingPersonalDrafts.id, row?.id));
        if (!queued) throw new Error("no draft");
        expect(queued.state).toBe("queued");
        return sendBlock({ core: s.core, perms: createPermissionService(s.core) }, tx, queued);
      });
      expect(block).toBe("sending_off");
      await s.done(event);
    } finally {
      await sending(true);
    }
  });

  it("a press on a view that did not say it turns sending on is refused", async () => {
    await sending(false);
    try {
      const { event } = await s.open("Mándale a Bea Ruiz que gracias");
      await draft(event, { to: "Bea Ruiz", text: "canary-shown gracias" });
      const [row] = await draftsOf(event.eventId);
      // Turned on on the page meanwhile: this view no longer says the press turns it on.
      await sending(true);
      const quiet = await viewOf(row?.approval_id);
      expect(quiet.view).not.toHaveProperty("turnsOnSending");
      // Turned off again before the press: the press on that view must not turn it on unseen.
      await sending(false);
      const pressed = await s.sam.request("POST", `/api/v1/approvals/${row?.approval_id}/decision`, {
        outcome: "approved",
        actionHash: quiet.actionHash,
      });
      expect(pressed.status).toBe(409);
      expect(await allowSend()).toBe(false);
      expect(await jobsOf([row?.id])).toHaveLength(0);
      // The view that says it does is the one a press counts for.
      const shown = await viewOf(row?.approval_id);
      expect(shown.view).toMatchObject({ turnsOnSending: true });
      expect(shown.actionHash).toBe(row?.action_hash);
      await s.done(event);
    } finally {
      await sending(true);
    }
  });

  it("is turned on by the person's tap on the card too", async () => {
    await sending(false);
    try {
      const { event } = await s.open("Mándale a Bea Ruiz que ok");
      await draft(event, { to: "Bea Ruiz", text: "canary-tap ok" });
      const [row] = await draftsOf(event.eventId);
      const view = (
        await ok(s.sam.request("GET", `/api/v1/me/whatsapp/sends/${row?.approval_id}`) as Promise<Res>)
      ).view as Json;
      expect(view).toMatchObject({ state: "pending", turnsOnSending: true });
      const decided = await s.sam.request("POST", `/api/v1/approvals/${row?.approval_id}/decision`, {
        outcome: "approved",
        actionHash: row?.action_hash,
      });
      expect(decided.status).toBe(200);
      expect(await allowSend()).toBe(true);
      expect(await jobsOf([row?.id])).toHaveLength(1);
      await s.done(event);
    } finally {
      await sending(true);
    }
  });
});
