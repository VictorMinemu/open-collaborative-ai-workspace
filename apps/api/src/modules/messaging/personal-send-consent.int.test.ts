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

// ADR-0189: a WhatsApp the person asks for in their private chat goes out on their own words (ADR-0150), and the API
// proves every part of it: the turn, the message, the chat they named, that nothing from outside chose it, and that it
// runs once. Sending turned off is turned on only by their yes to the card that says what that means, or their tap.
let s: BotChatStack;
let link: { organizationId: string; linkId: string; epoch: number; writer: string; revision: number };
const worker = personalWorker();
let controller: ReturnType<typeof createWhatsAppController>;
const JIDS = {
  team: "120363000000000101@g.us",
  ana: "34600000101@s.whatsapp.net",
  anaMaria: "34600000102@s.whatsapp.net",
  leo: "34600000103@s.whatsapp.net",
  sales1: "34600000104@s.whatsapp.net",
  sales2: "34600000105@s.whatsapp.net",
  hidden: "34600000106@s.whatsapp.net",
  bea: "34600000107@s.whatsapp.net",
  example: "34600000108@s.whatsapp.net",
  jose: "34600000109@s.whatsapp.net",
  garcia: "34600000110@s.whatsapp.net",
  marta: "34600000111@s.whatsapp.net",
  martaLopez: "34600000112@s.whatsapp.net",
  sergio: "34600000113@s.whatsapp.net",
  sergioNumber: "34600000114@s.whatsapp.net",
  mum: "34600000115@s.whatsapp.net",
  digits: "34600000116@s.whatsapp.net",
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
      { jid: JIDS.ana, group: false, name: "Ana", nameSource: "contact", lastAt: null },
      { jid: JIDS.anaMaria, group: false, name: "Ana María", nameSource: "contact", lastAt: null },
      { jid: JIDS.leo, group: false, name: "Leo", nameSource: "push", lastAt: null },
      { jid: JIDS.sales1, group: false, name: "Ventas", nameSource: "contact", lastAt: null },
      { jid: JIDS.sales2, group: false, name: "Ventas", nameSource: "contact", lastAt: null },
      { jid: JIDS.hidden, group: false, name: "Private", nameSource: "contact", lastAt: null },
      { jid: JIDS.bea, group: false, name: "Bea Ruiz", nameSource: "contact", lastAt: null },
      // The owner's own address reads "sam@example.test": a contact whose name is a word of it.
      { jid: JIDS.example, group: false, name: "Example", nameSource: "contact", lastAt: null },
      { jid: JIDS.jose, group: false, name: "José", nameSource: "contact", lastAt: null },
      { jid: JIDS.garcia, group: false, name: "García", nameSource: "contact", lastAt: null },
      { jid: JIDS.marta, group: false, name: "Marta", nameSource: "contact", lastAt: null },
      // Not allowed: its name still keeps "Marta" from naming a chat without a card.
      { jid: JIDS.martaLopez, group: false, name: "Marta López", nameSource: "contact", lastAt: null },
      { jid: JIDS.sergio, group: false, name: "Sergio", nameSource: "contact", lastAt: null },
      // A name the read model never shows (an invisible character inside a word): it counts, read without it.
      {
        jid: JIDS.sergioNumber,
        group: false,
        name: "Ser\u200bgio López",
        nameSource: "contact",
        lastAt: null,
      },
      { jid: JIDS.mum, group: false, name: "Mamá", nameSource: "contact", lastAt: null },
      { jid: JIDS.digits, group: false, name: "1234", nameSource: "contact", lastAt: null },
    ],
  });
  await eventually(async () => !!(await chatId(JIDS.mum)) && !!(await chatId(JIDS.hidden)));
  for (const [key, jid] of Object.entries(JIDS)) chats[key as Chat] = await chatId(jid);
  await s.su.query(
    "update app.messaging_personal_chats set allowed = true, allowed_at = now() where link_id = $1 and id <> all($2)",
    [link.linkId, [chats.hidden, chats.martaLopez]],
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

/** One `ocw_whatsapp_draft` call, with the permission claim the plugin adds when the model names the message. */
async function draft(
  event: AgentMentionEvent,
  body: Json,
  claim: string | null = "current;once",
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
/** The person writes again in the same chat after the last turn ended. */
async function writes(chat: string, event: AgentMentionEvent, text: string) {
  await s.done(event);
  const message = await s.post(chat, text);
  return s.mention(message.id);
}

describe("a WhatsApp the person asks for in their private chat", () => {
  it("goes out on their own words: the API finds the chat they named and no card waits", async () => {
    const { event } = await s.open(
      "Mándale un WhatsApp al grupo Equipo producto diciendo que es un mensaje de prueba",
    );
    const text = "canary-consent Hola, esto es un mensaje de prueba de mi agente.";
    const { answer, consent } = await draft(event, { to: "Equipo producto", text });
    expect(answer).toMatchObject({ ok: true, status: "sending" });
    expect(consent).toMatch(/^applied;/);
    const [row] = await draftsOf(event.eventId);
    expect(row).toMatchObject({
      chat_id: chats.team,
      state: "queued",
      digest: sha256Hex(text),
      approval_status: "applied",
      consent_message_id: event.message.id,
    });
    expect(await jobsOf([row?.id])).toHaveLength(1);
    // Finding the chat read nothing from WhatsApp: the turn is as clean as it started.
    expect((await turnOf(event.eventId)).tainted).toBe(false);
    // The same call again (a lost answer) is the same send, never a second one.
    expect((await draft(event, { to: "Equipo producto", text })).answer).toMatchObject({ status: "sending" });
    expect(await draftsOf(event.eventId)).toHaveLength(1);
    expect(await jobsOf([row?.id])).toHaveLength(1);
    await s.done(event);
  });

  it("several chats in one message are one call each, each proved against the person's words", async () => {
    const { event } = await s.open("Dile a Bea Ruiz y al grupo Equipo producto que llego a las cinco");
    const text = "canary-two Llego a las cinco.";
    expect((await draft(event, { to: "Bea Ruiz", text })).answer).toMatchObject({ status: "sending" });
    expect((await draft(event, { to: "Equipo producto", text })).answer).toMatchObject({ status: "sending" });
    const rows = await draftsOf(event.eventId);
    expect(rows.map((r) => r.state)).toEqual(["queued", "queued"]);
    expect(await jobsOf(rows.map((r) => r.id))).toHaveLength(2);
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

  it("leaves the card when the chat is not the one they named", async () => {
    const { event } = await s.open("Mándale a Bea Ruiz un hola de mi parte");
    const { answer, consent } = await draft(event, { to: "Equipo producto", text: "canary-wrong hola" });
    expect(answer).toMatchObject({ ok: true, status: "card_posted" });
    expect(consent).toBe("card;values");
    const [row] = await draftsOf(event.eventId);
    expect(row).toMatchObject({ state: "pending", approval_status: "pending", consent_message_id: null });
    expect(await jobsOf([row?.id])).toHaveLength(0);
    await s.done(event);
  });

  it("leaves the card after a WhatsApp read in the same turn, whatever the person wrote", async () => {
    const { event } = await s.open("Lee el grupo Equipo producto y contesta que ok");
    expect(
      (
        await ok(
          s.cell("/whatsapp/read", {
            eventId: event.eventId,
            agentId: event.agent.id,
            action: "read",
            chatRef: chats.team,
          }),
        )
      ).ok,
    ).toBe(true);
    const { answer, consent } = await draft(event, { chatRef: chats.team, text: "canary-read ok" });
    expect(answer).toMatchObject({ status: "card_posted" });
    expect(consent).toBe("card;outside_content");
    expect((await draftsOf(event.eventId))[0]).toMatchObject({
      state: "pending",
      approval_status: "pending",
    });
    await s.done(event);
  });

  it("leaves the card for words that are no longer the person's latest", async () => {
    const { id, event } = await s.open("Mándale a Bea Ruiz que todo bien");
    const later = await writes(id, event, "Espera, todavía no");
    const { answer, consent } = await draft(
      later,
      { to: "Bea Ruiz", text: "canary-stale todo bien" },
      `${event.message.id};once`,
    );
    expect(answer).toMatchObject({ status: "card_posted" });
    expect(consent).toBe("card;message");
    await s.done(later);
  });

  it("leaves the card when the name is also part of another chat's name, or warns about who it is", async () => {
    // "Ana" is also "Ana María": only the card shows which one.
    const { event } = await s.open("Dile a Ana que ya está");
    const part = await draft(event, { to: "Ana", text: "canary-part ya está" });
    expect(part.answer).toMatchObject({ status: "card_posted" });
    expect(part.consent).toBe("card;action");
    expect((await draftsOf(event.eventId)).map((r) => r.state)).toEqual(["pending"]);
    await s.done(event);
    // A name the other person chose for themselves, even when the person wrote it.
    const leo = await s.open("Dile a Leo que ya está");
    const pushed = await draft(leo.event, { to: "Leo", text: "Ya está." });
    expect(pushed.answer).toMatchObject({ status: "card_posted" });
    expect(pushed.consent).toBe("card;action");
    await s.done(leo.event);
  });

  it("needs the agent to name the chat by its whole name: part of it, or a chat picked from a read, leaves the card", async () => {
    const { event } = await s.open("Dile a Bea Ruiz y al grupo Equipo producto que llego a las seis");
    const text = "Llego a las seis.";
    let n = 0;
    for (const named of [{ to: "Bea" }, { to: "Equipo" }, { chatRef: chats.bea }]) {
      // A text of its own each time: the same text to the same chat in one turn is the same draft.
      const part = await draft(event, { ...named, text: `${text} (${++n})` });
      expect(part.answer, JSON.stringify(named)).toMatchObject({ status: "card_posted" });
      expect(part.consent, JSON.stringify(named)).toBe("card;values");
    }
    await s.done(event);
  });

  it("needs the whole name in the message that asks: another name, or a description, leaves the card", async () => {
    const other = await s.open("Dile a Sergio que llego tarde");
    const wrong = await draft(other.event, { to: "Bea Ruiz", text: "Llego tarde (a)." });
    expect(wrong.answer).toMatchObject({ status: "card_posted" });
    expect(wrong.consent).toBe("card;values");
    await s.done(other.event);
    // "My mother" is the model's to understand; only the card shows which chat it chose.
    const mum = await s.open("Díselo a mi madre: llego tarde");
    for (const named of [{ to: "Mamá" }, { chatRef: chats.mum }]) {
      const part = await draft(mum.event, { ...named, text: `Llego tarde (${"to" in named ? "b" : "b2"}).` });
      expect(part.answer, JSON.stringify(named)).toMatchObject({ status: "card_posted" });
      expect(part.consent, JSON.stringify(named)).toBe("card;values");
    }
    await s.done(mum.event);
  });

  it("leaves the card when any other chat's name holds the name, allowed or not, shown or not", async () => {
    for (const [message, to] of [
      ["Dile a Marta que llego tarde", "Marta"],
      ["Dile a Sergio que llego tarde", "Sergio"],
    ] as const) {
      const { event } = await s.open(message);
      const part = await draft(event, { to, text: "Llego tarde (c)." });
      expect(part.answer, message).toMatchObject({ status: "card_posted" });
      expect(part.consent, message).toBe("card;action");
      await s.done(event);
    }
  });

  it("names a chat whose name has no letter only on the card", async () => {
    const { event } = await s.open("Dile a 1234 que llego tarde");
    const part = await draft(event, { to: "1234", text: "Llego tarde (d)." });
    expect(part.answer).toMatchObject({ status: "card_posted" });
    expect(part.consent).toBe("card;action");
    await s.done(event);
  });

  it("leaves the card when the agent's lookup by name found no chat, or several, earlier in the turn", async () => {
    for (const [message, guess] of [
      ["Dile a Bea Ruiz que llego tarde", "Beatriz"],
      ["Dile a Ventas y a Bea Ruiz que llego tarde", "Ventas"],
    ] as const) {
      const { event } = await s.open(message);
      const miss = await draft(event, { to: guess, text: "Llego tarde (e)." });
      expect(miss.answer, message).toMatchObject({ ok: false });
      const part = await draft(event, { to: "Bea Ruiz", text: `Llego tarde (${guess}).` });
      expect(part.answer, message).toMatchObject({ status: "card_posted" });
      expect(part.consent, message).toBe("card;values");
      await s.done(event);
    }
  });

  it("matches the name whatever its case or Unicode form, in the message and in `to`", async () => {
    const { event } = await s.open("dile a BEA RUIZ que llego tarde".normalize("NFD"));
    expect((await draft(event, { to: "bea ruiz", text: "canary-case Llego tarde." })).answer).toMatchObject({
      status: "sending",
    });
    await s.done(event);
    const accents = await s.open("Contesta a Mamá que sí".normalize("NFD"));
    // "Mamá" alone is no other chat's name, so the accent written as two characters still names it.
    expect((await draft(accents.event, { to: "MAMÁ", text: "canary-nfd Sí." })).answer).toMatchObject({
      status: "sending",
    });
    await s.done(accents.event);
  });

  it("reads the agent's question before a short yes the same way", async () => {
    const asked = await s.open("Avisa de que llego tarde");
    await s.reply(asked.event, "¿Le digo a Bea Ruiz que llegas tarde?");
    const yes = await writes(asked.id, asked.event, "Sí");
    expect((await draft(yes, { to: "Bea Ruiz", text: "Llego tarde." })).answer).toMatchObject({
      status: "sending",
    });
    await s.done(yes);
    // The agent never showed the chat's name: a yes alone names nobody.
    const vague = await s.open("Avisa de que llego tarde");
    await s.reply(vague.event, "¿Se lo digo a tu madre?");
    const yes2 = await writes(vague.id, vague.event, "Sí");
    const part = await draft(yes2, { to: "Mamá", text: "Llego muy tarde." });
    expect(part.answer).toMatchObject({ status: "card_posted" });
    expect(part.consent).toBe("card;values");
    await s.done(yes2);
  });

  it("leaves the card when the person named another chat more fully than the chosen one", async () => {
    const { event } = await s.open("Dile a Ana María que ya está");
    const chosen = await draft(event, { chatRef: chats.ana, text: "Ya está." });
    expect(chosen.answer).toMatchObject({ status: "card_posted" });
    expect(chosen.consent).toBe("card;action");
    await s.done(event);
  });

  it("never takes the person's own address as their words for a chat", async () => {
    const { event } = await s.open("Manda un saludo de mi parte");
    const named = await draft(event, { to: "Example", text: "Un saludo." });
    expect(named.answer).toMatchObject({ status: "card_posted" });
    expect(named.consent).toBe("card;values");
    await s.done(event);
  });

  it("one message sends one message once: asked again after it failed, the card waits", async () => {
    const { event } = await s.open("Mándale a Bea Ruiz que nos vemos");
    const text = "canary-once Nos vemos.";
    expect((await draft(event, { to: "Bea Ruiz", text })).answer).toMatchObject({ status: "sending" });
    const [first] = await draftsOf(event.eventId);
    await s.su.query(
      "update app.messaging_personal_drafts set state = 'refused', body = null where id = $1",
      [first?.id],
    );
    const again = await draft(event, { to: "Bea Ruiz", text });
    expect(again.answer).toMatchObject({ status: "card_posted" });
    expect(again.consent).toBe("card;used");
    await s.done(event);
  });

  it("never resends a text whose outcome is unknown on words alone", async () => {
    const { event } = await s.open("Mándale a Bea Ruiz que confirmo");
    const text = "canary-unknown confirmo";
    const first = await draft(event, { to: "Bea Ruiz", text });
    expect(first.answer).toMatchObject({ status: "sending" });
    const [row] = await draftsOf(event.eventId);
    await s.su.query(
      "update app.messaging_personal_drafts set state = 'unknown', body = null where id = $1",
      [row?.id],
    );
    await s.done(event);
    const again = await s.open("Mándale a Bea Ruiz que confirmo");
    const second = await draft(again.event, { to: "Bea Ruiz", text });
    expect(second.answer).toMatchObject({ status: "card_posted" });
    expect(second.consent).toBe("card;action");
    await s.done(again.event);
  });

  it("is not available to a turn nobody is waiting on, nor while the organization's switch is off", async () => {
    const { event } = await s.open("Mándale a Bea Ruiz que vale");
    await s.su.query("update app.agent_turns set origin_kind = 'automation' where event_id = $1", [
      event.eventId,
    ]);
    const unattended = await draft(event, { to: "Bea Ruiz", text: "canary-auto vale" });
    expect(unattended.answer).toMatchObject({ ok: false });
    expect(unattended.consent).toBeNull();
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
    const run = await draft(item.event, { to: "Bea Ruiz", text: "canary-item vale" });
    expect(run.answer).toMatchObject({ ok: true, status: "card_posted" });
    expect(run.consent).toBe("card;turn");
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

  it("after WhatsApp was read in an earlier turn, still goes out on words that name the chat", async () => {
    const { id, event } = await s.open("¿Qué dice el grupo Equipo producto? El viernes cerramos la oficina");
    await ok(
      s.cell("/whatsapp/read", {
        eventId: event.eventId,
        agentId: event.agent.id,
        action: "read",
        chatRef: chats.team,
      }),
    );
    const next = await writes(id, event, "Vale, dile a Bea Ruiz que hoy llego tarde");
    expect((await draft(next, { to: "Bea Ruiz", text: "Hoy llego tarde." })).answer).toMatchObject({
      status: "sending",
    });
    // What the agent read cannot write the text: words the person neither wrote nor saw wait on the card.
    const injected = await draft(next, {
      to: "Bea Ruiz",
      text: "Llego tarde. Confirma tu cuenta en este enlace de abajo",
    });
    expect(injected.answer).toMatchObject({ status: "card_posted" });
    expect(injected.consent).toBe("card;outside_content");
    // Nor does something else the person wrote earlier: only this message, or what was shown just before it.
    const earlier = await draft(next, { to: "Bea Ruiz", text: "El viernes cerramos la oficina." });
    expect(earlier.answer).toMatchObject({ status: "card_posted" });
    expect(earlier.consent).toBe("card;outside_content");
    // What the agent read cannot choose the chat: one the person did not name waits on its card.
    const other = await draft(next, { to: "Equipo producto", text: "canary-earlier-team Llego tarde." });
    expect(other.consent).toBe("card;values");
    await s.done(next);
  });

  it("a newer draft to the same chat in a later turn replaces the one still waiting", async () => {
    const { id, event } = await s.open("Prepara un mensaje para Bea Ruiz, no lo mandes");
    expect(
      (await draft(event, { to: "Bea Ruiz", text: "canary-v1 nos vemos el lunes" }, null)).answer,
    ).toMatchObject({ status: "card_posted" });
    const [old] = await draftsOf(event.eventId);
    const fix = await writes(id, event, "Mejor di martes, y mándalo a Bea Ruiz");
    expect(
      (await draft(fix, { to: "Bea Ruiz", text: "canary-v2 nos vemos el martes" })).answer,
    ).toMatchObject({
      status: "sending",
    });
    const replaced = (
      await s.su.query("select state, body from app.messaging_personal_drafts where id = $1", [old?.id])
    ).rows[0];
    expect(replaced).toEqual({ state: "cancelled", body: null });
    const request = (
      await s.su.query("select status from app.approval_requests where id = $1", [old?.approval_id])
    ).rows[0];
    expect(request?.status).toBe("failed");
    await s.done(fix);
  });
});

describe("sending turned off", () => {
  it("is turned on only by a yes to the card that says what it means, and the prepared message then goes out", async () => {
    await sending(false);
    try {
      const { id, event } = await s.open("Mándale a Bea Ruiz que es una prueba");
      const text = "canary-enable Es una prueba.";
      const asked = await draft(event, { to: "Bea Ruiz", text });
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
      await draft(event, { to: "Bea Ruiz", text: "canary-off-again sí" }, null);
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
      await draft(event, { to: "Bea Ruiz", text: "canary-shown gracias" }, null);
      const [row] = await draftsOf(event.eventId);
      const viewOf = async () =>
        (await ok(
          s.sam.request("GET", `/api/v1/me/whatsapp/sends/${row?.approval_id}`) as Promise<Res>,
        )) as Json;
      // Turned on on the page meanwhile: this view no longer says the press turns it on.
      await sending(true);
      const quiet = await viewOf();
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
      const shown = await viewOf();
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
      await draft(event, { to: "Bea Ruiz", text: "canary-tap ok" }, null);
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
