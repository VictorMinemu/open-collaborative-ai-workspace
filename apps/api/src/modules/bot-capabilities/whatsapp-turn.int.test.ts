import { BUILTIN_TOOLS, Message, WHATSAPP_DRAFT_FLAGS, WHATSAPP_READ_FLAGS } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type BotChatStack, startBotChatStack } from "../../testing-bot-chat";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { whatsappOfferFor } from "./turn-policy";

// Phase 34 (D-03, T-34-12-01): through `turnPolicy` on a real database, the WhatsApp tools reach only the owner's own
// turns with their personal agent, with the plan-03 flags; another member and a team bot get none.
let s: BotChatStack;
beforeAll(async () => {
  s = await startBotChatStack();
  await s.su.query(
    `insert into app.messaging_org_settings(organization_id, personal_whatsapp) values ($1, true)
     on conflict (organization_id) do update set personal_whatsapp = true`,
    [s.orgA],
  );
  const link = (
    await s.su.query(
      `insert into app.messaging_links(organization_id,created_by,owner_user_id,provider,mode,label,retention_days,retention_by,
        retention_revision,retention_at,risk_by,risk_at,status)
       values ($1,$2,$2,'whatsapp','personal','WhatsApp',14,$2,1,now(),$2,now(),'connected') returning id`,
      [s.orgA, s.samId],
    )
  ).rows[0].id as string;
  await s.su.query(
    "insert into app.messaging_personal(organization_id,link_id,owner_user_id,scope,retention_days) values ($1,$2,$3,'chosen',14)",
    [s.orgA, link, s.samId],
  );
}, 180_000);
afterAll(async () => s?.stop());

async function turnOf(client: BotChatStack["sam"], conversationId: string) {
  const message = Message.parse(
    await ok(
      client.request("POST", `${s.path(conversationId)}/messages`, {
        body: "What is new on WhatsApp?",
      }) as Promise<Res>,
    ),
  );
  const event = await s.mention(message.id);
  if (!event.turn) throw new Error("no turn");
  // One private bot turn at a time (ADR-0069): end it so the next message is delivered, not queued.
  await s.done(event);
  return event.turn;
}

it("reserves both tools with their flags on the owner's turn with their personal agent", async () => {
  const turn = await turnOf(s.sam, s.personalDm);
  expect(turn.tools.filter((t) => t === BUILTIN_TOOLS.whatsappRead)).toHaveLength(1);
  expect(turn.tools.filter((t) => t === BUILTIN_TOOLS.whatsappDraft)).toHaveLength(1);
  expect(turn.toolFlags[BUILTIN_TOOLS.whatsappRead]).toEqual(WHATSAPP_READ_FLAGS);
  expect(turn.toolFlags[BUILTIN_TOOLS.whatsappDraft]).toEqual(WHATSAPP_DRAFT_FLAGS);
  // An agent chat of the same personal agent is the owner's private chat too.
  const chat = await s.open("Anything from my WhatsApp?");
  expect(chat.event.turn?.tools).toContain(BUILTIN_TOOLS.whatsappRead);
  await s.done(chat.event);
});

it("offers nothing to another member of the organization talking to their own personal agent (no link)", async () => {
  const personal = await ok(s.alex.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
  const turn = await turnOf(s.alex, String(personal.dmId));
  expect(turn.tools).not.toContain(BUILTIN_TOOLS.whatsappRead);
  // Without a link only the link offer would be drafted, and only in a member's own direct turn.
  expect(turn.tools).toContain(BUILTIN_TOOLS.whatsappDraft);
  expect(turn.toolFlags[BUILTIN_TOOLS.whatsappDraft]).toEqual(WHATSAPP_DRAFT_FLAGS);
});

it("offers nothing to a team bot, even in the owner's own DM with it", async () => {
  const turn = await turnOf(s.sam, s.samDm);
  expect(turn.tools).not.toContain(BUILTIN_TOOLS.whatsappRead);
  expect(turn.tools).not.toContain(BUILTIN_TOOLS.whatsappDraft);
});

it("offers nothing once the organization switch is off", async () => {
  await s.su.query(
    "update app.messaging_org_settings set personal_whatsapp = false where organization_id = $1",
    [s.orgA],
  );
  try {
    const turn = await turnOf(s.sam, s.personalDm);
    expect(turn.tools).not.toContain(BUILTIN_TOOLS.whatsappRead);
    expect(turn.tools).not.toContain(BUILTIN_TOOLS.whatsappDraft);
  } finally {
    await s.su.query(
      "update app.messaging_org_settings set personal_whatsapp = true where organization_id = $1",
      [s.orgA],
    );
  }
});

// 34-13 hand-off: a run of the owner's `personal_whatsapp` follow-up is offered `new` (beside the run's fan-out
// `ocw_conversation_open`), and an item it opened may read and draft a reply; any other automation gets nothing.
async function automation(source: "personal_whatsapp" | null, owner = s.samId) {
  return (
    await s.su.query(
      `insert into app.automations (organization_id, name, agent_id, run_as_user_id, created_by, trigger_kind, schedule_cron,
         time_zone, target_kind, source_kind, next_run_at)
       values ($1, 'Follow-up', $2, $3, $4, 'schedule', '*/10 * * * *', 'UTC', 'dm', $5, now()) returning id`,
      [s.orgA, s.botId, owner, owner, source],
    )
  ).rows[0].id as string;
}
async function offerAs(userId: string, kind: "automation" | "automation_item", ref: string) {
  const perms = createPermissionService(s.core);
  return s.core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
    whatsappOfferFor(tx, s.core, perms, {
      humanUserId: s.samId,
      personalOwner: true,
      scopeKind: "dm",
      ownerMessage: false,
      unattended: true,
      origin: { kind, ref },
    }),
  );
}

it("offers `new` on a run of the owner's personal WhatsApp follow-up, and a reply draft on its items", async () => {
  const followUp = await automation("personal_whatsapp");
  expect(await offerAs(s.samId, "automation", followUp)).toEqual({
    tools: [BUILTIN_TOOLS.whatsappRead],
    readActions: ["new", "read", "search"],
    draftActions: [],
    chatNames: false,
  });
  expect(await offerAs(s.samId, "automation_item", followUp)).toMatchObject({
    tools: [BUILTIN_TOOLS.whatsappRead, BUILTIN_TOOLS.whatsappDraft],
    readActions: ["read", "search"],
    draftActions: ["reply"],
  });
  const digest = await automation(null);
  expect((await offerAs(s.samId, "automation", digest)).tools).toEqual([]);
  expect((await offerAs(s.samId, "automation_item", digest)).tools).toEqual([]);
  // Another member's follow-up, or read in a transaction that is not the owner's: nothing.
  const foreign = await automation("personal_whatsapp", s.victorId);
  expect((await offerAs(s.samId, "automation", foreign)).tools).toEqual([]);
  expect((await offerAs(s.alexId, "automation", followUp)).tools).toEqual([]);
});
