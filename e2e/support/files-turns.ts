import { type APIRequestContext, expect } from "@playwright/test";
import { API_URL } from "../tests/env";
import { cellToken } from "./cell-token";
import { postAs } from "./chat";
import { FakeCellPlugin, type MentionPayload } from "./fake-cell-plugin";

export async function controlledCell() {
  const cell = new FakeCellPlugin({ apiUrl: API_URL, token: cellToken(), autoAck: true, autoReply: false });
  await cell.start();
  return cell;
}

/** Keep the turn open across polls, navigation and review captures. The API remains the only writer. */
export async function askAgent(
  cell: FakeCellPlugin,
  api: APIRequestContext,
  conversationId: string,
  text: string,
  agentId?: string,
) {
  const posted = await postAs(
    api,
    conversationId,
    text,
    agentId ? { mentions: [{ kind: "agent", id: agentId }] } : {},
  );
  const ev = await cell.waitFor(
    (e) => e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message?.id === posted.id,
    30000,
  );
  const turn = ev.data as unknown as MentionPayload;
  expect(turn.conversation.id).toBe(conversationId);
  return turn;
}

/** Release the private queue after the final reply, just like the real cell. */
export async function replyAndFinish(cell: FakeCellPlugin, turn: MentionPayload, text: string) {
  const reply = await cell.reply(turn, text);
  await cell.turnDone(turn, "replied");
  expect(cell.doneReports.find((r) => r.eventId === turn.eventId)).toMatchObject({
    agentId: turn.agent.id,
    outcome: "replied",
    status: 200,
  });
  return reply;
}
