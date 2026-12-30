import { randomUUID } from "node:crypto";
import { AgentMentionEvent, BotQueueView, Message, type PostMessageRequest } from "@ocw/contracts";
import { expect } from "vitest";
import { sha256Hex } from "./lib/crypto";
import { ok, type Res, startSandboxStack } from "./testing-sandbox";

/** Real HTTP requests, app-role transactions, two organizations and a cell with explicit turn boundaries. */
export async function startBotChatStack(opts: Parameters<typeof startSandboxStack>[0] = {}) {
  const s = await startSandboxStack(opts);
  try {
    const otherToken = `ocw_cell_${randomUUID()}${randomUUID()}`;
    await s.su.query(
      "insert into app.agent_credentials(organization_id,kind,token_hash) values($1,'channel_plugin',$2)",
      [s.orgB, sha256Hex(otherToken)],
    );
    const otherCell = (path: string, body: unknown) => s.cell(path, body, otherToken);
    const personal = await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>);
    const botId = String(personal.agent.id);
    const path = (id: string) => `/api/v1/conversations/${id}`;
    const chats = `/api/v1/agents/${botId}/chats`;
    async function mentions(messageId: string) {
      const rows = await s.su.query(
        "select payload from app.stream_events where stream_id=$1 and type='agent.mention.v1' and payload->'message'->>'id'=$2",
        [`cell:${s.orgA}`, messageId],
      );
      return rows.rows.map(({ payload }) => AgentMentionEvent.parse({ ...payload, seq: 1 }));
    }
    async function mention(messageId: string) {
      const events = await mentions(messageId);
      expect(events).toHaveLength(1);
      return events[0]!;
    }
    async function open(body = "first question") {
      const created = await ok(s.sam.request("POST", chats, { body }) as Promise<Res>);
      return { id: String(created.chat.id), event: await mention(created.message.id) };
    }
    async function post(id: string, body: string, extra: Partial<PostMessageRequest> = {}) {
      return Message.parse(
        await ok(s.sam.request("POST", `${path(id)}/messages`, { body, ...extra }) as Promise<Res>),
      );
    }
    async function queue(id: string) {
      return BotQueueView.parse(await ok(s.sam.request("GET", `${path(id)}/bot-queue`) as Promise<Res>));
    }
    function act(id: string, messageId: string, action: "run-next" | "remove" | "steer") {
      return s.sam.request("POST", `${path(id)}/bot-queue/${messageId}/${action}`, {}) as Promise<Res>;
    }
    async function done(event: AgentMentionEvent, extra: Record<string, unknown> = {}) {
      return ok(
        s.cell(`/turns/${event.eventId}/done`, { agentId: event.agent.id, outcome: "replied", ...extra }),
      );
    }
    async function reply(event: AgentMentionEvent, text: string) {
      return ok(
        s.cell("/messages", {
          agentId: event.agent.id,
          conversationId: event.conversation.id,
          threadRootMessageId: event.thread.rootMessageId,
          text,
          eventId: event.eventId,
          inReplyToMessageId: event.message.id,
          idempotencyKey: `test-${randomUUID()}`,
        }),
      );
    }
    return {
      ...s,
      otherCell,
      personalDm: String(personal.dmId),
      botId,
      path,
      chats,
      open,
      post,
      queue,
      act,
      mentions,
      mention,
      done,
      reply,
      core: s.stack.built.core,
    };
  } catch (err) {
    await s.stop();
    throw err;
  }
}
export type BotChatStack = Awaited<ReturnType<typeof startBotChatStack>>;
