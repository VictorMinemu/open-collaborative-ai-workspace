import { CHAT_CONSENT_HEADER } from "@ocw/contracts";
import { expect } from "vitest";
import {
  type AdvancedStack,
  completeHostedSignIn,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "./testing-advanced";
import { type ConnectFixture, startConnectFixture } from "./testing-connect";
import { type Json, ok, type Res } from "./testing-connectors";

/** 2026-12-28 review, point 19: people with one or more Outlook mailboxes and their personal assistants. */

export interface Assistant {
  who: ConnectFixture["ana"];
  userId: string;
  agentId: string;
  dm: string;
}
export type OutlookFixture = { s: AdvancedStack; f: ConnectFixture; ana: Assistant };

export async function startOutlook(): Promise<OutlookFixture> {
  const s = await startAdvancedStack();
  const f = await startConnectFixture({}, s);
  await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
  return { s, f, ana: { who: f.ana, userId: f.anaId, agentId: f.novaId, dm: f.novaDm } };
}

/** Ben and his own assistant, in the same company. */
export async function benOf({ s, f }: OutlookFixture): Promise<Assistant> {
  const made = await ok(f.ben.request("POST", "/api/v1/agents/personal", { name: "Bruno" }));
  await s.su.query("update app.agents set status='ready' where id=$1", [made.agent.id]);
  return { who: f.ben, userId: f.benId, agentId: made.agent.id, dm: made.dmId };
}

/** The company's admin and their own assistant: the one who connects accounts for a team or for everybody. */
export async function adminOf({ s, f }: OutlookFixture): Promise<Assistant> {
  const made = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Atlas" }));
  await s.su.query("update app.agents set status='ready' where id=$1", [made.agent.id]);
  return { who: f.s.victor, userId: s.victorId, agentId: made.agent.id, dm: made.dmId };
}

/** A unit of the company with these people in it. */
export async function teamOf({ s }: OutlookFixture, name: string, userIds: readonly string[]) {
  const team = await ok(
    s.victor.request("POST", "/api/v1/units", { kind: "department", name, parentId: null }),
  );
  for (const userId of userIds)
    await ok(s.victor.request("POST", `/api/v1/units/${team.id}/members`, { userId, role: "member" }));
  return team.id as string;
}

/** Asks in the chat, signs in on the provider's page as `mailbox`; answers the card as its person sees it. */
export async function connectOutlook(
  { s, f }: OutlookFixture,
  a: Assistant,
  mailbox: string,
  extra: Json = {},
): Promise<Json> {
  const asked = await f.connect(await f.turnOf(a.who, a.dm, a.agentId, { text: "conecta mi Outlook" }), {
    service: "Outlook",
    for: { kind: "me" },
    language: "es",
    ...extra,
  });
  expect(asked.body, JSON.stringify(asked.body)).toMatchObject({ ok: true, card: "sign_in" });
  const id = (await f.cardsIn(a.dm, "connect")).at(-1)?.message_id as string;
  await completeHostedSignIn(s, await f.signInViaCard(a.who, id), a.who, "allow", mailbox);
  return (await ok(f.readCard(a.who, id))).connect as Json;
}

/** The Outlook tools the agent has in the next turn of the same chat. */
export async function outlookTools({ f }: OutlookFixture, a: Assistant): Promise<string[]> {
  const ev = await f.turnOf(a.who, a.dm, a.agentId, { text: "mira mi correo" });
  const [turn] = (await f.s.su.query("select tools from app.agent_turns where event_id = $1", [ev.eventId]))
    .rows as { tools: string[] }[];
  return (turn?.tools ?? [])
    .flatMap((t) => (t.includes("__OUTLOOK_") ? [t.split("__")[1] ?? ""] : []))
    .sort();
}

/** One new turn of the person with calls to their Outlook in it. `allowed`: the agent says `text` allows the call. */
export async function outlookTurn(
  { s, f }: OutlookFixture,
  a: Assistant,
  text = "usa mi correo",
  allowed = false,
) {
  const ev = await f.turnOf(a.who, a.dm, a.agentId, { text });
  const [server] = (
    await s.su.query("select safe_name from app.mcp_servers where provider_toolkit='outlook'")
  ).rows as { safe_name: string }[];
  const connector = server?.safe_name;
  return {
    call: (tool: string, args: Json = {}, account?: string, eventId = ev.eventId): Promise<Res> =>
      f.cell(
        "/connectors/call",
        { eventId, agentId: a.agentId, connector, tool, arguments: args, ...(account ? { account } : {}) },
        allowed ? { [CHAT_CONSENT_HEADER]: `${eventId};current;once` } : {},
      ),
    list: async (): Promise<Json> => {
      const r = await ok(f.cell("/connectors/list", { eventId: ev.eventId, agentId: a.agentId, connector }));
      return r.connectors[0];
    },
  };
}

/** The person's yes to a call that waits, and the turn that runs it. */
export async function approve({ s }: OutlookFixture, a: Assistant, approvalId: string): Promise<string> {
  const [row] = (
    await s.su.query("select action_hash,card_message_id from app.approval_requests where id=$1", [
      approvalId,
    ])
  ).rows as Json[];
  await ok(
    a.who.request("POST", `/api/v1/approvals/${approvalId}/decision`, {
      outcome: "approved",
      actionHash: row?.action_hash,
    }),
  );
  const [event] = (
    await s.su.query(
      "select payload from app.stream_events where stream_id=$1 and type='agent.card_action.v1' and payload->'cardAction'->>'messageId'=$2",
      [`cell:${s.orgA}`, row?.card_message_id],
    )
  ).rows as Json[];
  return event?.payload.eventId;
}
