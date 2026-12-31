import { randomUUID } from "node:crypto";
import { type AgentMentionEvent, PersonalSendView, WhatsAppDraftResponse } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { personalChatHandle } from "./personal-ingest";
import { settleStalePersonalDrafts } from "./personal-retention";
import * as personalSend from "./personal-send";
import { PairingFrames } from "./qr";
import type { MessagingFixture } from "./testing";
import { eventually } from "./testing-telegram";
import { personalWorker, seedPersonalLink } from "./testing-whatsapp";
import { createWhatsAppController } from "./whatsapp";

// Phase 34 (D-03, PWA-07): the only way a message leaves. With "send after my approval" on, a reply draft becomes one
// private `whatsapp.send` approval for the owner alone, bound to the hash of the draft and the sha256 of its exact text.
// Only the owner decides it, only while every live condition still holds; a decision queues one send, and its text is
// erased on every final state. Nothing here names a chat, a number or the text in audit or job payloads.
let s: BotChatStack;
let link: { organizationId: string; linkId: string; epoch: number; writer: string; revision: number };
const worker = personalWorker();
let controller: ReturnType<typeof createWhatsAppController>;
const identity = "34611009001";
const team = "120363000000000001@g.us",
  ana = "34600000001@s.whatsapp.net",
  hidden = "34600000002@s.whatsapp.net",
  nameless = "34600000003@s.whatsapp.net";
const chats = {} as Record<"team" | "ana" | "hidden" | "nameless", string>;

async function chatId(jid: string) {
  return (
    await s.su.query("select id from app.messaging_personal_chats where link_id = $1 and handle = $2", [
      link.linkId,
      personalChatHandle(s.core, link.linkId, jid),
    ])
  ).rows[0]?.id as string;
}

beforeAll(async () => {
  s = await startBotChatStack();
  // A long renewal: the live checks below flip settings under the running window, which must not end it.
  controller = createWhatsAppController(
    { core: s.core, perms: createPermissionService(s.core) },
    new PairingFrames(),
    worker.connect,
    60_000,
    { idleMs: 600_000 },
  );
  link = await seedPersonalLink({ su: s.su, org: s.orgA } as unknown as MessagingFixture, s.samId);
  await s.su.query("update app.messaging_personal set allow_send = true where link_id = $1", [link.linkId]);
  const { revision, ...lease } = link;
  await controller.start(lease, revision);
  const peer = worker.peer(link.linkId);
  await peer.started;
  for (const frame of [{ kind: "identity", identity }, { kind: "drained" }] as const)
    expect((await peer.emit(frame)).kind).toBe("ack");
  await peer.emit({
    kind: "chats",
    items: [
      { jid: team, group: true, name: "Equipo producto", nameSource: "subject", lastAt: Date.now() - 60_000 },
      { jid: ana, group: false, name: "Ana", nameSource: "contact", lastAt: null },
      { jid: hidden, group: false, name: "Private", nameSource: "contact", lastAt: null },
      { jid: nameless, group: false, name: null, lastAt: null },
    ],
  });
  await eventually(async () => !!(await chatId(hidden)) && !!(await chatId(nameless)));
  chats.team = await chatId(team);
  chats.ana = await chatId(ana);
  chats.hidden = await chatId(hidden);
  chats.nameless = await chatId(nameless);
  await s.su.query(
    "update app.messaging_personal_chats set allowed = true, allowed_at = now() where id = any($1::uuid[])",
    [[chats.team, chats.ana, chats.nameless]],
  );
}, 240_000);
afterAll(async () => {
  await controller?.close();
  await s?.stop();
});

const draftOf = async (event: AgentMentionEvent, chatRef: string, text: string) =>
  WhatsAppDraftResponse.parse(
    await ok(
      s.cell("/whatsapp/draft", {
        eventId: event.eventId,
        agentId: event.agent.id,
        action: "reply",
        chatRef,
        text,
      }),
    ),
  );
async function draftRow(eventId: string, text?: string) {
  const { rows } = await s.su.query(
    `select * from app.messaging_personal_drafts where event_id = $1 ${text ? "and digest = $2" : ""}
     order by created_at desc`,
    text ? [eventId, sha256Hex(text)] : [eventId],
  );
  return rows[0] as Record<string, unknown> & { id: string; body: string | null; state: string };
}
async function draftById(id: string) {
  return (await s.su.query("select * from app.messaging_personal_drafts where id = $1", [id]))
    .rows[0] as Record<string, unknown> & {
    id: string;
    body: string | null;
    state: string;
    edited: boolean;
    digest: string;
  };
}
async function approvalOf(draftId: string) {
  const { rows } = await s.su.query(
    "select * from app.approval_requests where kind = 'whatsapp.send' and resource_id = $1 order by created_at desc",
    [draftId],
  );
  return rows[0] as {
    id: string;
    status: string;
    action_hash: string;
    card_message_id: string | null;
    requested_for_user_id: string;
    requested_by_agent_id: string;
    result_code: string | null;
  };
}
const codeOf = (res: Res) => (res.body?.error as { code?: string } | undefined)?.code;
const decide = (
  id: string,
  actionHash: string,
  outcome: "approved" | "denied" = "approved",
  who = s.sam,
): Promise<Res> => who.request("POST", `/api/v1/approvals/${id}/decision`, { outcome, actionHash });
const sendView = async (approvalId: string) => {
  const body = await ok(s.sam.request("GET", `/api/v1/me/whatsapp/sends/${approvalId}`) as Promise<Res>);
  return { ...body, view: PersonalSendView.parse(body.view) } as {
    approvalId: string;
    draftId: string;
    actionHash: string;
    replacedBy: string | null;
    view: PersonalSendView;
  };
};
async function sendJobs(draftId: string) {
  return (
    await s.su.query(
      "select data from pgboss.job where name = 'messaging.personal.send' and data->>'draftId' = $1",
      [draftId],
    )
  ).rows.map((r) => r.data as Record<string, unknown>);
}
/** One approval card in the owner's agent chat for `text` to `chatRef`. */
async function proposed(text: string, chatRef = chats.team, prompt = "Draft a reply to the team") {
  const { event } = await s.open(prompt);
  const answer = await draftOf(event, chatRef, text);
  expect(answer).toMatchObject({ ok: true, status: "card_posted" });
  const draft = await draftRow(event.eventId, text);
  const approval = await approvalOf(draft.id);
  return { event, answer, draft, approval };
}

describe("the whatsapp.send approval", () => {
  it("turns a reply into one private card for the owner, with no name or text outside the owner's view", async () => {
    const { event } = await s.open("What did the team say?");
    // A read first: the draft follows outside content, so it is tainted like the turn.
    expect(
      (
        await ok(
          s.cell("/whatsapp/read", {
            eventId: event.eventId,
            agentId: event.agent.id,
            action: "chats",
            scope: "allowed",
          }),
        )
      ).ok,
    ).toBe(true);
    const text = "canary-send Ship it at five, thanks";
    const answer = await draftOf(event, chats.team, text);
    if (!answer.ok || answer.status !== "card_posted") throw new Error("no card");
    const draft = await draftRow(event.eventId);
    expect(draft).toMatchObject({
      state: "pending",
      body: text,
      digest: sha256Hex(text),
      tainted: true,
      edited: false,
      owner_user_id: s.samId,
      agent_id: s.botId,
      chat_id: chats.team,
    });
    const approval = await approvalOf(draft.id);
    expect(approval).toMatchObject({
      status: "pending",
      requested_for_user_id: s.samId,
      requested_by_agent_id: s.botId,
      card_message_id: answer.messageId,
    });
    // The stored card and the message say only that a draft waits: no chat name, no text.
    const stored = await s.su.query(
      "select m.body, c.* from app.messages m join app.message_cards c on c.message_id = m.id where m.id = $1",
      [answer.messageId],
    );
    expect(stored.rows[0]?.body).toBe("WhatsApp draft to review");
    expect(JSON.stringify(stored.rows)).not.toMatch(/canary-send|Equipo|120363/);
    // The owner's view carries the chat, the whole text and the tag.
    const detail = await sendView(approval.id);
    expect(detail).toMatchObject({ draftId: draft.id, actionHash: approval.action_hash, replacedBy: null });
    expect(detail.view).toEqual({
      chatName: "Equipo producto",
      group: true,
      body: text,
      digest: sha256Hex(text),
      tainted: true,
      edited: false,
      state: "pending",
      reason: null,
      // A group's name is set by its members: never the owner's own.
      recipientWarnings: ["group_named"],
      // ADR-0202: sending is on and "Send when I ask in my chat" is off by default, so the card says Send only sends.
      sendByWordsOff: true,
    });
    // Nobody else learns it exists: another member, an admin and the agent's cell.
    for (const who of [s.alex, s.victor]) {
      expect((await who.request("GET", `/api/v1/approvals/${approval.id}`)).status).toBe(404);
      expect((await who.request("GET", `/api/v1/me/whatsapp/sends/${approval.id}`)).status).toBe(404);
    }
    // The audit trail names ids and counts only.
    const audit = await s.su.query(
      "select action, metadata from app.audit_events where resource_id = any($1::text[]) or metadata->>'approvalId' = $2",
      [[event.eventId, approval.id], approval.id],
    );
    expect(JSON.stringify(audit.rows)).not.toMatch(/canary-send|Equipo|120363|34600/);
    await s.done(event);
  });

  it("answers a repeated draft with the same card and caps the drafts waiting per agent and owner", async () => {
    const { event } = await s.open("Draft it twice");
    const text = "canary-twice see you there";
    const first = await draftOf(event, chats.ana, text);
    const second = await draftOf(event, chats.ana, text);
    expect(second).toEqual(first);
    const drafts = await s.su.query("select id from app.messaging_personal_drafts where event_id = $1", [
      event.eventId,
    ]);
    expect(drafts.rows).toHaveLength(1);
    // Fill the cap with other pending requests of this agent for this owner.
    const { rows } = await s.su.query(
      "select count(*)::int as n from app.approval_requests where kind = 'whatsapp.send' and status = 'pending' and expires_at > now() and requested_by_agent_id = $1 and requested_for_user_id = $2",
      [s.botId, s.samId],
    );
    const filler = Math.max(0, 10 - Number(rows[0].n));
    const fake: string[] = [];
    for (let i = 0; i < filler; i++)
      fake.push(
        (
          await s.su.query(
            `insert into app.approval_requests(organization_id,kind,mode,resource_type,resource_id,action_hash,
               requested_by_agent_id,requested_for_user_id,event_id,shadow_reason,expires_at)
             values ($1,'whatsapp.send','server_apply','messaging_personal_draft',$2,repeat('a',64),$3,$4,$5,'excluded',
               now()+interval '30 minutes') returning id`,
            [s.orgA, randomUUID(), s.botId, s.samId, randomUUID()],
          )
        ).rows[0].id as string,
      );
    try {
      expect(await draftOf(event, chats.ana, "canary-eleventh")).toMatchObject({
        ok: false,
        code: "too_many_pending",
      });
      expect(await draftRow(event.eventId, "canary-eleventh")).toBeUndefined();
    } finally {
      await s.su.query("delete from app.approval_requests where id = any($1::uuid[])", [fake]);
    }
    await s.done(event);
  });

  it("is decided only by the owner, whose approval with the shown hash queues exactly one send", async () => {
    const { draft, approval } = await proposed("canary-decide Running late, start without me");
    for (const who of [s.alex, s.victor]) {
      const res = await decide(approval.id, approval.action_hash, "approved", who);
      expect(res.status).toBe(404);
    }
    // The agent's cell has no decision route at all.
    expect((await s.cell(`/approvals/${approval.id}/decision`, { outcome: "approved" })).status).toBe(404);
    expect((await draftById(draft.id)).state).toBe("pending");
    const decided = await decide(approval.id, approval.action_hash);
    expect(decided.status).toBe(200);
    expect(decided.body?.status).toBe("applied");
    expect((await draftById(draft.id)).state).toBe("queued");
    const jobs = await sendJobs(draft.id);
    expect(jobs).toHaveLength(1);
    expect(Object.keys(jobs[0] ?? {}).sort()).toEqual(["draftId", "organizationId", "userId"]);
    expect(jobs[0]).toEqual({ organizationId: s.orgA, userId: s.samId, draftId: draft.id });
    expect((await sendView(approval.id)).view.state).toBe("sending");
    // A second decision is refused: one approval, one send.
    expect((await decide(approval.id, approval.action_hash)).status).toBe(409);
  });

  it("refuses a decision once the text changed, and an edit re-issues it for the new text", async () => {
    const changed = await proposed("canary-original one");
    await s.su.query("update app.messaging_personal_drafts set body = 'canary-tampered' where id = $1", [
      changed.draft.id,
    ]);
    const tampered = await decide(changed.approval.id, changed.approval.action_hash);
    expect(tampered.status).toBe(409);
    expect(codeOf(tampered)).toBe("approval_action_changed");
    expect((await draftById(changed.draft.id)).state).toBe("pending");

    const { draft, approval } = await proposed("canary-before edit");
    const url = `/api/v1/me/whatsapp/drafts/${draft.id}`;
    // A stale digest is refused and changes nothing.
    const stale = await s.sam.request("PATCH", url, {
      body: "canary-after edit",
      expectedDigest: "0".repeat(64),
    });
    expect(stale.status).toBe(409);
    // Another member cannot even see the draft.
    const other = await s.alex.request("PATCH", url, {
      body: "canary-after edit",
      expectedDigest: sha256Hex("canary-before edit"),
    });
    expect(other.status).toBe(404);
    const edited = await ok(
      s.sam.request("PATCH", url, {
        body: "canary-after edit",
        expectedDigest: sha256Hex("canary-before edit"),
      }) as Promise<Res>,
    );
    const next = await approvalOf(draft.id);
    expect(next.id).not.toBe(approval.id);
    expect(edited).toMatchObject({ approvalId: next.id, draftId: draft.id, actionHash: next.action_hash });
    expect(PersonalSendView.parse(edited.view)).toMatchObject({
      body: "canary-after edit",
      digest: sha256Hex("canary-after edit"),
      edited: true,
      state: "pending",
    });
    expect(await draftById(draft.id)).toMatchObject({
      body: "canary-after edit",
      edited: true,
      state: "pending",
    });
    // The old request closed as changed (its card too), and points at the new one.
    const old = (
      await s.su.query("select status, result_code from app.approval_requests where id = $1", [approval.id])
    ).rows[0];
    expect(old).toEqual({ status: "failed", result_code: "draft_changed" });
    expect((await sendView(approval.id)).replacedBy).toBe(next.id);
    expect(next.card_message_id).toBeTruthy();
    expect(next.card_message_id).not.toBe(approval.card_message_id);
    // The old hash no longer approves anything; the new one does.
    const oldHash = await decide(next.id, approval.action_hash);
    expect(oldHash.status).toBe(409);
    expect(codeOf(oldHash)).toBe("approval_action_changed");
    expect((await decide(approval.id, approval.action_hash)).status).toBe(409);
    expect((await decide(next.id, next.action_hash)).status).toBe(200);
    expect((await draftById(draft.id)).state).toBe("queued");
  });

  it("carries the WhatsApp notice on every send card, even when the drafting turn read nothing itself", async () => {
    // The reply answers a WhatsApp chat whatever this one turn read (an earlier turn, a follow-up run): the owner is
    // always told it was drafted after reading WhatsApp, on the stored card and on the live view. (This suite opens
    // many turns: today's counter is reset so the bot's daily limit does not swallow the later mentions.)
    await s.su.query("update app.agent_usage_daily set turns = 0 where agent_id = $1", [s.botId]);
    const { event, draft, approval } = await proposed("canary-notice see you", chats.ana, "Reply to Ana");
    expect(draft.tainted).toBe(true);
    expect((await sendView(approval.id)).view.tainted).toBe(true);
    const { rows } = await s.su.query("select card_warnings from app.approval_requests where id = $1", [
      approval.id,
    ]);
    expect(rows[0]?.card_warnings).toEqual(["Drafted after reading WhatsApp messages"]);
    // A draft stored as untainted (before this rule) still shows the notice.
    await s.su.query("update app.messaging_personal_drafts set tainted = false where id = $1", [draft.id]);
    expect((await sendView(approval.id)).view.tainted).toBe(true);
    await s.su.query("update app.messaging_personal_drafts set tainted = true where id = $1", [draft.id]);
    expect((await decide(approval.id, approval.action_hash, "denied")).status).toBe(200);
    await s.done(event);
  });

  it("erases the text when the owner discards it, and when the request expires", async () => {
    const discarded = await proposed("canary-discard me");
    expect((await decide(discarded.approval.id, discarded.approval.action_hash, "denied")).status).toBe(200);
    expect(await draftById(discarded.draft.id)).toMatchObject({ state: "cancelled", body: null });
    expect((await sendView(discarded.approval.id)).view).toMatchObject({ state: "discarded", body: null });

    const expiring = await proposed("canary-expire me");
    await s.su.query(
      "update app.approval_requests set expires_at = now() - interval '1 minute' where id = $1",
      [expiring.approval.id],
    );
    await s.su.query(
      "update app.messaging_personal_drafts set created_at = now() - interval '61 minutes' where id = $1",
      [expiring.draft.id],
    );
    // The plan-11 purge (what the minute tick runs).
    await s.su.query("select * from app.purge_expired_personal_messages()");
    expect((await draftById(expiring.draft.id)).body).toBeNull();
    expect((await sendView(expiring.approval.id)).view).toMatchObject({ state: "expired", body: null });
    const late = await decide(expiring.approval.id, expiring.approval.action_hash);
    expect(late.status).toBe(409);
    expect(codeOf(late)).toBe("approval_expired");
  });
});

describe("live conditions", () => {
  it("blocks the card with the reason and refuses the approval while any condition fails", async () => {
    const { draft, approval } = await proposed("canary-blocked hello", chats.ana);
    const cases: Array<{ reason: string; set: string; reset: string }> = [
      {
        reason: "chat",
        set: `update app.messaging_personal_chats set allowed = false where id = '${chats.ana}'`,
        reset: `update app.messaging_personal_chats set allowed = true, allowed_at = now() where id = '${chats.ana}'`,
      },
      {
        reason: "sending_off",
        set: `update app.messaging_personal set allow_send = false where link_id = '${link.linkId}'`,
        reset: `update app.messaging_personal set allow_send = true where link_id = '${link.linkId}'`,
      },
      {
        reason: "disconnected",
        set: `update app.messaging_links set status = 'attention', reason = 'lost' where id = '${link.linkId}'`,
        reset: `update app.messaging_links set status = 'connected', reason = null where id = '${link.linkId}'`,
      },
      {
        reason: "org_off",
        set: `update app.messaging_org_settings set personal_whatsapp = false where organization_id = '${s.orgA}'`,
        reset: `update app.messaging_org_settings set personal_whatsapp = true where organization_id = '${s.orgA}'`,
      },
    ];
    for (const c of cases) {
      await s.su.query(c.set);
      try {
        expect((await sendView(approval.id)).view).toMatchObject({ state: "blocked", reason: c.reason });
        const refused = await decide(approval.id, approval.action_hash);
        expect(refused.status).toBe(409);
        expect((await draftById(draft.id)).state).toBe("pending");
      } finally {
        await s.su.query(c.reset);
      }
    }
    expect((await sendView(approval.id)).view).toMatchObject({ state: "pending", reason: null });
    // The owner can still discard a blocked draft, which erases it.
    await s.su.query(cases[1]?.set ?? "");
    expect((await decide(approval.id, approval.action_hash, "denied")).status).toBe(200);
    await s.su.query(cases[1]?.reset ?? "");
    expect(await draftById(draft.id)).toMatchObject({ state: "cancelled", body: null });
  });

  it("refuses a send whose recipient the owner cannot identify, and never names it by its number", async () => {
    const { draft, approval } = await proposed("canary-nameless hi", chats.nameless);
    // No name, a name that is a phone number, only a neutral label, or a name that looks blank (WR-02: Hangul filler,
    // braille blank, a hidden character, only punctuation): blocked, whatever the hash.
    for (const name of [null, "+34 600 11 22 33", "Chat", "Grupo", "\u3164", "\u2800", "Ana\u2060", "..."]) {
      await s.su.query("update app.messaging_personal_chats set name = $2 where id = $1", [
        chats.nameless,
        name,
      ]);
      const { view, actionHash } = await sendView(approval.id);
      expect(view).toMatchObject({ state: "blocked", reason: "recipient_unknown", chatName: null });
      expect(JSON.stringify(view)).not.toMatch(/600|34600/);
      const refused = await decide(approval.id, actionHash);
      expect(refused.status).toBe(409);
      expect((await draftById(draft.id)).state).toBe("pending");
    }
    await s.su.query("update app.messaging_personal_chats set name = null where id = $1", [chats.nameless]);
    expect((await decide(approval.id, approval.action_hash, "denied")).status).toBe(200);
  });

  it("binds the approval to the recipient shown: a chat renamed after review needs a new decision", async () => {
    const { draft, approval } = await proposed("canary-rename hello", chats.ana);
    expect((await sendView(approval.id)).view.chatName).toBe("Ana");
    await s.su.query("update app.messaging_personal_chats set name = 'Ana (work)' where id = $1", [
      chats.ana,
    ]);
    try {
      const changed = await decide(approval.id, approval.action_hash);
      expect(changed.status).toBe(409);
      expect(codeOf(changed)).toBe("approval_action_changed");
      expect((await draftById(draft.id)).state).toBe("pending");
    } finally {
      await s.su.query("update app.messaging_personal_chats set name = 'Ana' where id = $1", [chats.ana]);
    }
    // Back to the name the owner reviewed: the shown hash holds again.
    expect((await decide(approval.id, approval.action_hash, "denied")).status).toBe(200);
  });

  it("warns when the recipient's name was chosen by them or is shared by another chat, bound into the hash", async () => {
    // 34 security review, finding 1: a name the other person chose (a push name, or one of unknown origin) or a name
    // another chat of the same link also has (normalized: case, accents, spaces) is flagged on the owner's card.
    await s.su.query("update app.agent_usage_daily set turns = 0 where agent_id = $1", [s.botId]);
    const setChat = (id: string, name: string | null, source: string | null) =>
      s.su.query("update app.messaging_personal_chats set name = $2, name_source = $3 where id = $1", [
        id,
        name,
        source,
      ]);
    const clean = await proposed("canary-warn clean", chats.ana);
    expect((await sendView(clean.approval.id)).view).toMatchObject({
      chatName: "Ana",
      recipientWarnings: [],
    });
    try {
      // Ana's stored name turns out to be the one she chose: the card warns, and the reviewed hash no longer holds.
      await setChat(chats.ana, "Ana", "push");
      expect((await sendView(clean.approval.id)).view).toMatchObject({
        chatName: "Ana",
        state: "pending",
        recipientWarnings: ["self_named"],
      });
      const changed = await decide(clean.approval.id, clean.approval.action_hash);
      expect(changed.status).toBe(409);
      expect(codeOf(changed)).toBe("approval_action_changed");
      // A name of unknown origin (stored before the source was kept) warns the same way.
      await setChat(chats.ana, "Ana", null);
      expect((await sendView(clean.approval.id)).view.recipientWarnings).toEqual(["self_named"]);
      // Another chat of the link that reads the same once normalized (Cyrillic А and а, an accent, case, spaces).
      await setChat(chats.ana, "Ana", "contact");
      await setChat(chats.hidden, "  \u0410N\u0430\u0301 ", "contact");
      expect((await sendView(clean.approval.id)).view.recipientWarnings).toEqual(["same_name"]);
      // A draft made while both hold: the card is posted with both warnings and can be sent as shown.
      await setChat(chats.ana, "Ana", "push");
      const warned = await proposed("canary-warn both", chats.ana);
      const detail = await sendView(warned.approval.id);
      expect(detail.view.recipientWarnings).toEqual(["self_named", "same_name"]);
      const stored = await s.su.query("select card_warnings from app.approval_requests where id = $1", [
        warned.approval.id,
      ]);
      expect(stored.rows[0]?.card_warnings).toEqual([
        "Drafted after reading WhatsApp messages",
        "This name may be the one the person chose for themselves, not one from your contacts. Check who this is before you send.",
        "Another of your WhatsApp chats has the same name. Check this is the right one before you send.",
      ]);
      // Once the warning goes away, the hash the owner reviewed (with it) no longer holds either.
      await setChat(chats.hidden, "Private", "contact");
      expect((await decide(warned.approval.id, detail.actionHash)).status).toBe(409);
      await setChat(chats.hidden, "  \u0410N\u0430\u0301 ", "contact");
      expect((await decide(warned.approval.id, detail.actionHash)).status).toBe(200);
    } finally {
      await setChat(chats.ana, "Ana", "contact");
      await setChat(chats.hidden, "Private", "contact");
    }
    expect((await decide(clean.approval.id, clean.approval.action_hash, "denied")).status).toBe(200);
  });

  it("warns that a group's name is set by its members, and when it changed, bound into the hash", async () => {
    // Follow-up of finding 1: only a contact name counts as the owner's own. A group subject is set by any member,
    // and a new subject is kept visible as name_changed until the owner sends to the group with that warning shown.
    await s.su.query("update app.agent_usage_daily set turns = 0 where agent_id = $1", [s.botId]);
    const group = await proposed("canary-group hello", chats.team);
    expect((await sendView(group.approval.id)).view.recipientWarnings).toEqual(["group_named"]);
    try {
      await s.su.query(
        "update app.messaging_personal_chats set previous_name = 'Equipo antiguo' where id = $1",
        [chats.team],
      );
      const renamed = await sendView(group.approval.id);
      expect(renamed.view).toMatchObject({
        chatName: "Equipo producto",
        state: "pending",
        recipientWarnings: ["group_named", "name_changed"],
      });
      expect(JSON.stringify(renamed.view)).not.toContain("Equipo antiguo");
      const changed = await decide(group.approval.id, group.approval.action_hash);
      expect(changed.status).toBe(409);
      expect(codeOf(changed)).toBe("approval_action_changed");
      // A card made while the change shows can be sent as shown; sending acknowledges it.
      const shown = await proposed("canary-group renamed", chats.team);
      const detail = await sendView(shown.approval.id);
      expect(detail.view.recipientWarnings).toEqual(["group_named", "name_changed"]);
      expect((await decide(shown.approval.id, detail.actionHash)).status).toBe(200);
      const after = await s.su.query("select previous_name from app.messaging_personal_chats where id = $1", [
        chats.team,
      ]);
      expect(after.rows[0]?.previous_name).toBeNull();
      expect((await sendView(group.approval.id)).view.recipientWarnings).toEqual(["group_named"]);
    } finally {
      await s.su.query("update app.messaging_personal_chats set previous_name = null where id = $1", [
        chats.team,
      ]);
    }
    expect((await decide(group.approval.id, group.approval.action_hash, "denied")).status).toBe(200);
  });

  it("keeps the draft on a card that turns sending on while sending after approval is off", async () => {
    await s.su.query("update app.messaging_personal set allow_send = false where link_id = $1", [
      link.linkId,
    ]);
    try {
      const { event } = await s.open("Draft with sending off");
      const answer = await draftOf(event, chats.team, "canary-off");
      // ADR-0189: nothing is sent; the card says that approving it turns sending on, with the risk sentence.
      expect(answer).toMatchObject({ ok: true, status: "card_posted" });
      const draft = await draftRow(event.eventId);
      expect(draft).toMatchObject({ state: "pending", enable_send: true, body: "canary-off" });
      const approval = await approvalOf(draft.id);
      expect((await sendView(approval.id)).view).toMatchObject({ state: "pending", turnsOnSending: true });
      expect(await sendJobs(draft.id)).toHaveLength(0);
      expect((await decide(approval.id, approval.action_hash, "denied")).status).toBe(200);
      await s.done(event);
    } finally {
      await s.su.query("update app.messaging_personal set allow_send = true where link_id = $1", [
        link.linkId,
      ]);
    }
  });
});

describe("the send job", () => {
  const d = () => ({ core: s.core, perms: createPermissionService(s.core) });
  function ports(over: Partial<personalSend.SendPorts> = {}) {
    const calls = { ready: 0 };
    return {
      calls,
      ports: {
        ready: async (ref: { organizationId: string; linkId: string }, ms: number) => {
          calls.ready++;
          await controller.windows.ready(ref, ms);
        },
        transport: controller.personalTransport,
        ...over,
      } as personalSend.SendPorts,
    };
  }
  /** An approved draft and its one queued job's payload. */
  async function approved(text: string, chatRef: string) {
    const { draft, approval } = await proposed(text, chatRef);
    expect((await decide(approval.id, approval.action_hash)).status).toBe(200);
    const [job] = await sendJobs(draft.id);
    if (!job) throw new Error("no send job");
    return { draft, approval, job: job as { organizationId: string; userId: string; draftId: string } };
  }
  const sendsOf = (draftId: string) => worker.sends.filter((f) => f.permit.outboxId === draftId);
  async function sentAudits(draftId: string) {
    return (
      await s.su.query(
        "select metadata, result from app.audit_events where action = 'messaging.personal_sent' and resource_id = $1",
        [draftId],
      )
    ).rows as Array<{ metadata: Record<string, unknown>; result: string }>;
  }

  it("opens a window, prepares and sends once to a group, then erases the text and audits ids only", async () => {
    // No worker running: the job's ready() opens a window, whose worker then completes its handshake.
    await controller.windows.close(link.linkId);
    await eventually(async () => {
      const { rows } = await s.su.query("select writer from app.messaging_links where id = $1", [
        link.linkId,
      ]);
      return rows[0]?.writer === null;
    });
    worker.answerSend("submitted");
    const text = "canary-job Hola equipo, salgo ya";
    const { draft, approval, job } = await approved(text, chats.team);
    const before = worker.connects(link.linkId);
    const p = ports();
    const run = personalSend.runPersonalSend(d(), p.ports, job);
    await eventually(async () => worker.connects(link.linkId) > before, 10_000);
    const peer = worker.peer(link.linkId);
    await peer.started;
    for (const frame of [{ kind: "identity", identity }, { kind: "drained" }] as const)
      expect((await peer.emit(frame)).kind).toBe("ack");
    await run;
    expect(p.calls.ready).toBe(1);
    expect(peer.received.some((f) => f.kind === "prepare" && f.outboxId === draft.id)).toBe(true);
    const sent = sendsOf(draft.id);
    expect(sent).toHaveLength(1);
    const permit = sent[0]?.permit;
    expect(permit).toMatchObject({
      outboxId: draft.id,
      linkId: link.linkId,
      peer: team,
      text,
      digest: sha256Hex(text),
    });
    expect(permit?.providerId).toMatch(/^[0-9A-F]{32}$/);
    expect((permit?.expiresAt ?? 0) - Date.now()).toBeLessThanOrEqual(3000);
    const row = await draftById(draft.id);
    expect(row).toMatchObject({
      state: "submitted",
      body: null,
      attempt_id: permit?.attemptId,
      provider_id: permit?.providerId,
    });
    expect(row.attempted_at).toBeTruthy();
    const audits = await sentAudits(draft.id);
    expect(audits).toHaveLength(1);
    expect(Object.keys(audits[0]?.metadata ?? {}).sort()).toEqual([
      "approvalId",
      "attemptId",
      "draftId",
      "outcome",
    ]);
    expect(audits[0]?.metadata).toMatchObject({
      draftId: draft.id,
      approvalId: approval.id,
      outcome: "submitted",
    });
    expect(JSON.stringify(audits)).not.toMatch(/canary-job|Equipo|120363/);
    expect((await sendView(approval.id)).view).toMatchObject({ state: "sent", body: null });
    // A retried job finds the draft submitted and sends nothing.
    await personalSend.runPersonalSend(d(), p.ports, job);
    expect(sendsOf(draft.id)).toHaveLength(1);
  });

  it("never resends after an unknown outcome, and erases the text of a refused one", async () => {
    worker.answerSend("unknown");
    const unknown = await approved("canary-unknown are you there", chats.ana);
    await personalSend.runPersonalSend(d(), ports().ports, unknown.job);
    expect(await draftById(unknown.draft.id)).toMatchObject({ state: "unknown", body: null });
    // The job retried (twice): still exactly one personal_send for this draft.
    await personalSend.runPersonalSend(d(), ports().ports, unknown.job);
    await personalSend.runPersonalSend(d(), ports().ports, unknown.job);
    expect(sendsOf(unknown.draft.id)).toHaveLength(1);
    expect((await sendView(unknown.approval.id)).view.state).toBe("unconfirmed");
    expect((await sentAudits(unknown.draft.id)).map((a) => a.metadata.outcome)).toEqual(["unknown"]);

    worker.answerSend("refused");
    const refused = await approved("canary-refused hello", chats.ana);
    await personalSend.runPersonalSend(d(), ports().ports, refused.job);
    expect(await draftById(refused.draft.id)).toMatchObject({ state: "refused", body: null });
    expect(sendsOf(refused.draft.id)).toHaveLength(1);
    expect((await sendView(refused.approval.id)).view.state).toBe("refused");
    worker.answerSend("submitted");
  });

  it("refuses with nothing sent when no worker becomes ready, and ignores a draft past queued", async () => {
    const late = await approved("canary-no-worker hi", chats.ana);
    // WR-01: a queued draft its one job never moved stops reading as sending (the card stops polling).
    expect((await sendView(late.approval.id)).view.state).toBe("sending");
    await s.su.query(
      "update app.messaging_personal_drafts set updated_at = now() - interval '20 minutes' where id = $1",
      [late.draft.id],
    );
    expect((await sendView(late.approval.id)).view.state).toBe("refused");
    await s.su.query("update app.messaging_personal_drafts set updated_at = now() where id = $1", [
      late.draft.id,
    ]);
    await personalSend.runPersonalSend(
      d(),
      ports({
        ready: async () => {
          throw new Error("WhatsApp did not catch up in time.");
        },
      }).ports,
      late.job,
    );
    expect(await draftById(late.draft.id)).toMatchObject({ state: "refused", body: null });
    expect(sendsOf(late.draft.id)).toHaveLength(0);
    expect((await sentAudits(late.draft.id))[0]?.metadata).toMatchObject({
      outcome: "refused",
      reason: "unavailable",
    });
    expect((await sendView(late.approval.id)).view.state).toBe("refused");

    const attempting = await approved("canary-attempting hi", chats.ana);
    await s.su.query(
      "update app.messaging_personal_drafts set state = 'attempting', attempt_id = $2, attempted_at = now() where id = $1",
      [attempting.draft.id, randomUUID()],
    );
    await personalSend.runPersonalSend(d(), ports().ports, attempting.job);
    expect((await draftById(attempting.draft.id)).state).toBe("attempting");
    expect(sendsOf(attempting.draft.id)).toHaveLength(0);
    expect(await sentAudits(attempting.draft.id)).toHaveLength(0);

    // WR-01: a queued draft past the cutoff is never sent by a late job: refused, text erased, one stale audit.
    const stale = async () =>
      (
        await s.su.query(
          `insert into app.messaging_personal_drafts(organization_id,link_id,chat_id,owner_user_id,agent_id,event_id,state,
             body,digest,updated_at)
           select organization_id,link_id,chat_id,owner_user_id,agent_id,gen_random_uuid(),'queued','Text',digest,
             now()-interval '20 minutes' from app.messaging_personal_drafts where id = $1 returning id`,
          [attempting.draft.id],
        )
      ).rows[0].id as string;
    const late2 = await stale();
    await personalSend.runPersonalSend(d(), ports().ports, { ...attempting.job, draftId: late2 });
    expect(await draftById(late2)).toMatchObject({ state: "refused", body: null });
    expect(sendsOf(late2)).toHaveLength(0);
    expect((await sentAudits(late2)).map((a) => a.metadata)).toEqual([
      expect.objectContaining({ draftId: late2, outcome: "refused", reason: "stale" }),
    ]);
    // The tick settles an attempt that never recorded its outcome (unknown) and a draft its job never moved (refused),
    // erasing both texts, with exactly one ids-only audit each; neither is resent.
    const stuck = await stale();
    await s.su.query(
      "update app.messaging_personal_drafts set attempted_at = now() - interval '10 minutes' where id = $1",
      [attempting.draft.id],
    );
    expect((await settleStalePersonalDrafts(d())).settled).toBeGreaterThanOrEqual(2);
    expect(await settleStalePersonalDrafts(d())).toEqual({ settled: 0 });
    expect(await draftById(attempting.draft.id)).toMatchObject({ state: "unknown", body: null });
    expect((await sendView(attempting.approval.id)).view.state).toBe("unconfirmed");
    expect(await draftById(stuck)).toMatchObject({ state: "refused", body: null });
    for (const [id, outcome] of [
      [attempting.draft.id, "unknown"],
      [stuck, "refused"],
    ] as const) {
      const audits = await sentAudits(id);
      expect(audits.map((a) => a.metadata)).toEqual([
        expect.objectContaining({ draftId: id, outcome, reason: "stale" }),
      ]);
      expect(JSON.stringify(audits)).not.toContain("Text");
    }
    await personalSend.runPersonalSend(d(), ports().ports, { ...attempting.job, draftId: stuck });
    expect(sendsOf(stuck)).toHaveLength(0);
  });
});

describe("hidden characters", () => {
  // One sample per class (34-16 security fix): what the owner reads on the card must be every character sent.
  const hidden = [
    "\u0007",
    "\r",
    "\u007F",
    "\u0085",
    "\u061C",
    "\u200E",
    "\u200F",
    "\u202A",
    "\u202E",
    "\u2066",
    "\u2069",
    "\u200B",
    "\u2060",
    "\u2064",
    "\uFEFF",
    "\u00AD",
    "\u{E0041}",
    "\u{E007F}",
    "\u0600",
    " \u200D",
  ];
  const ports = () =>
    ({
      ready: (ref: { organizationId: string; linkId: string }, ms: number) =>
        controller.windows.ready(ref, ms),
      transport: controller.personalTransport,
    }) as personalSend.SendPorts;

  it("refuses them at propose with a closed code that echoes nothing, and accepts emoji sequences", async () => {
    const { event } = await s.open("Draft with hidden characters");
    for (const ch of hidden) {
      const text = `canary-hidden pay${ch}now`;
      const answer = await draftOf(event, chats.ana, text);
      expect(answer).toMatchObject({ ok: false, code: "hidden_characters" });
      expect(JSON.stringify(answer)).not.toContain("canary-hidden");
      expect(await draftRow(event.eventId, text)).toBeUndefined();
    }
    for (const text of ["canary-emoji 👩\u200D💻 en camino", "canary-emoji ❤️ gracias"]) {
      expect(await draftOf(event, chats.ana, text)).toMatchObject({ ok: true, status: "card_posted" });
      expect((await draftRow(event.eventId, text))?.body).toBe(text);
    }
    await s.done(event);
  });

  it("refuses them in an edit, and blocks a stored text that carries them at approval and at send", async () => {
    const { draft, approval } = await proposed("canary-clean text", chats.ana);
    const url = `/api/v1/me/whatsapp/drafts/${draft.id}`;
    for (const ch of hidden) {
      const res = await s.sam.request("PATCH", url, {
        body: `canary-edit${ch}x`,
        expectedDigest: sha256Hex("canary-clean text"),
      });
      expect(res.status, JSON.stringify(ch)).toBe(400);
      expect(codeOf(res)).toBe("hidden_characters");
      expect(JSON.stringify(res.body)).not.toContain("canary-edit");
    }
    expect(await draftById(draft.id)).toMatchObject({ body: "canary-clean text", edited: false });
    // A row written before the check (or by anything else): blocked, never approved, never sent.
    for (const ch of hidden) {
      const body = `canary-stored${ch}x`;
      await s.su.query("update app.messaging_personal_drafts set body = $2, digest = $3 where id = $1", [
        draft.id,
        body,
        sha256Hex(body),
      ]);
      const { view, actionHash } = await sendView(approval.id);
      expect(view).toMatchObject({ state: "blocked", reason: "hidden_characters" });
      expect((await decide(approval.id, actionHash)).status).toBe(409);
    }
    expect((await draftById(draft.id)).state).toBe("pending");

    const queued = await proposed("canary-queued clean", chats.ana);
    expect((await decide(queued.approval.id, queued.approval.action_hash)).status).toBe(200);
    await s.su.query("update app.messaging_personal_drafts set body = $2 where id = $1", [
      queued.draft.id,
      "canary-queued\u202Eclean",
    ]);
    const [job] = await sendJobs(queued.draft.id);
    await personalSend.runPersonalSend(
      { core: s.core, perms: createPermissionService(s.core) },
      ports(),
      job as { organizationId: string; userId: string; draftId: string },
    );
    expect(await draftById(queued.draft.id)).toMatchObject({ state: "refused", body: null });
    expect(worker.sends.filter((f) => f.permit.outboxId === queued.draft.id)).toHaveLength(0);
  });
});

describe("drafts purged with their cards", () => {
  // Finding 2 of the 34 security review: a purge that deletes drafts closes their pending `whatsapp.send` requests in
  // the same transaction (`closeGone`, audited `approval.closed`, the card mirrored), so a gone draft never waits on
  // the owner's chat for its 60 minutes nor counts toward the 10 pending per agent and owner.
  const pendingSends = async () =>
    Number(
      (
        await s.su.query(
          "select count(*)::int as n from app.approval_requests where kind = 'whatsapp.send' and status = 'pending' and expires_at > now() and requested_by_agent_id = $1 and requested_for_user_id = $2",
          [s.botId, s.samId],
        )
      ).rows[0]?.n,
    );
  async function closedAsGone(approval: { id: string; card_message_id: string | null }) {
    expect(await approvalOf((await approvalRow(approval.id)).resource_id)).toMatchObject({
      status: "failed",
      result_code: "draft_gone",
    });
    const card = await s.su.query("select status from app.message_cards where message_id = $1", [
      approval.card_message_id,
    ]);
    expect(card.rows[0]?.status).toBe("failed");
    const audit = await s.su.query(
      "select metadata from app.audit_events where action = 'approval.closed' and resource_id = $1",
      [approval.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.metadata).toMatchObject({ resultCode: "draft_gone" });
  }
  const approvalRow = async (id: string) =>
    (await s.su.query("select * from app.approval_requests where id = $1", [id])).rows[0] as {
      resource_id: string;
    };
  const settingsRevision = async () =>
    Number(
      (await s.su.query("select revision from app.messaging_personal where link_id = $1", [link.linkId]))
        .rows[0]?.revision,
    );

  it("closes the card at once when its chat leaves the scope", async () => {
    await s.su.query("update app.agent_usage_daily set turns = 0 where agent_id = $1", [s.botId]);
    const kept = await proposed("canary-kept for the team", chats.team);
    const removed = await proposed("canary-removed for Ana", chats.ana);
    const before = await pendingSends();
    const saved = await s.sam.request("PUT", "/api/v1/me/whatsapp/scope", {
      expectedRevision: await settingsRevision(),
      mode: "chosen",
      chats: [chats.team, chats.nameless],
    });
    expect(saved.status).toBe(200);
    expect(await draftById(removed.draft.id)).toBeUndefined();
    await closedAsGone(removed.approval);
    // Every pending request whose draft went with the chat is closed (this suite's earlier ones too): none is left
    // pointing at a deleted draft.
    const orphans = await s.su.query(
      `select count(*)::int as n from app.approval_requests a where a.kind = 'whatsapp.send' and a.status = 'pending'
         and a.requested_for_user_id = $1 and not exists (select 1 from app.messaging_personal_drafts d where d.id = a.resource_id)`,
      [s.samId],
    );
    expect(orphans.rows[0]?.n).toBe(0);
    expect(await pendingSends()).toBeLessThan(before);
    // The draft of a chat still allowed keeps its card.
    expect((await approvalOf(kept.draft.id)).status).toBe("pending");
    const restored = await s.sam.request("PUT", "/api/v1/me/whatsapp/scope", {
      expectedRevision: await settingsRevision(),
      mode: "chosen",
      chats: [chats.team, chats.ana, chats.nameless],
    });
    expect(restored.status).toBe(200);
    expect((await decide(kept.approval.id, kept.approval.action_hash, "denied")).status).toBe(200);
  });

  it("closes every open card at disconnect", async () => {
    await s.su.query("update app.agent_usage_daily set turns = 0 where agent_id = $1", [s.botId]);
    // Room under the cap: the earlier tests' leftovers read as expired (still pending, so the purge closes them too).
    await s.su.query(
      "update app.approval_requests set expires_at = now() - interval '1 second' where kind = 'whatsapp.send' and status = 'pending' and requested_for_user_id = $1",
      [s.samId],
    );
    const open = [
      await proposed("canary-gone one", chats.team),
      await proposed("canary-gone two", chats.ana),
    ];
    expect(await pendingSends()).toBe(2);
    const me = (await ok(s.sam.request("GET", "/api/v1/me/whatsapp") as Promise<Res>)) as {
      link: { revision: number };
    };
    const done = await s.sam.request("POST", "/api/v1/me/whatsapp/disconnect", {
      expectedRevision: me.link.revision,
    });
    expect(done.status).toBe(200);
    for (const o of open) {
      expect(await draftById(o.draft.id)).toBeUndefined();
      await closedAsGone(o.approval);
    }
    expect(await pendingSends()).toBe(0);
    const left = await s.su.query(
      "select count(*)::int as n from app.approval_requests where kind = 'whatsapp.send' and status = 'pending' and requested_for_user_id = $1",
      [s.samId],
    );
    expect(left.rows[0]?.n).toBe(0);
  });
});
