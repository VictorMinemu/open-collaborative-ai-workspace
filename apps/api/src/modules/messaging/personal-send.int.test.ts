import { randomUUID } from "node:crypto";
import { type AgentMentionEvent, PersonalSendView, WhatsAppDraftResponse } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { personalChatHandle } from "./personal-ingest";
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
      { jid: team, group: true, name: "Equipo producto", lastAt: Date.now() - 60_000 },
      { jid: ana, group: false, name: "Ana", lastAt: null },
      { jid: hidden, group: false, name: "Private", lastAt: null },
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
    // No name, a name that is a phone number, or only a neutral label: blocked, whatever the hash.
    for (const name of [null, "+34 600 11 22 33", "Chat", "Grupo"]) {
      await s.su.query("update app.messaging_personal_chats set name = $2 where id = $1", [chats.nameless, name]);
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
    await s.su.query("update app.messaging_personal_chats set name = 'Ana (work)' where id = $1", [chats.ana]);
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

  it("answers draft_only, with no card and no draft row, while sending after approval is off", async () => {
    await s.su.query("update app.messaging_personal set allow_send = false where link_id = $1", [
      link.linkId,
    ]);
    try {
      const { event } = await s.open("Draft with sending off");
      const answer = await draftOf(event, chats.team, "canary-off");
      expect(answer).toMatchObject({ ok: true, status: "draft_only", text: "canary-off" });
      expect(await draftRow(event.eventId)).toBeUndefined();
      await s.done(event);
    } finally {
      await s.su.query("update app.messaging_personal set allow_send = true where link_id = $1", [
        link.linkId,
      ]);
    }
  });
});
