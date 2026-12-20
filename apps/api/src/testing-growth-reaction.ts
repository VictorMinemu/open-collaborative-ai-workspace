import { randomUUID } from "node:crypto";
import { skillExample } from "./testing-growth-evaluation";
import type { GrowthWorld } from "./testing-memory-growth";
import { searchCall } from "./testing-search";
import { ok, seedSkill } from "./testing-skills";

export const humanInstruction = "Finish with a concrete next step.";
export const privateReply = "zqprohibitedagentreply";
export const commandWords = "zqcommandexcluded";

/** Real sent messages and Agent Channel replies. A single standing instruction
 * cannot qualify by itself, so a missing or withdrawn rating has a real control. */
export async function reactionExchange(s: GrowthWorld) {
  const skill = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.anaId,
    scope: "personal",
    name: "project-memo",
    description: "Write a short project memo.",
    files: [
      {
        path: "SKILL.md",
        text: "---\nname: project-memo\ndescription: Write a short project memo.\nlicense: MIT\n---\nStart with pending.\n",
      },
    ],
    install: { subject: "user", subjectId: s.anaId, mandatory: false },
  });
  await ok(
    s.ana.request("PUT", `/api/v1/skills/${skill.skillId}/examples`, {
      expectedVersion: 0,
      examples: [skillExample()],
    }),
  );
  const answer = async (messageId: string, text: string) => {
    const turns = await s.su.query(
      "select event_id from app.agent_turns where message_id=$1 and agent_id=$2",
      [messageId, s.nova],
    );
    if (turns.rows.length !== 1) throw Error("The agent must receive the actual user message");
    const eventId = String(turns.rows[0].event_id);
    const reply = await ok(
      searchCall(s, "/messages", {
        eventId,
        agentId: s.nova,
        conversationId: s.conv.dm,
        threadRootMessageId: null,
        inReplyToMessageId: messageId,
        text,
        idempotencyKey: randomUUID(),
      }),
    );
    await ok(searchCall(s, `/turns/${eventId}/done`, { agentId: s.nova, outcome: "replied" }));
    return { messageId, eventId, replyId: String(reply.messageId) };
  };
  const invoke = await s.post(`/project-memo ${commandWords}`, { conv: s.conv.dm });
  const command = await answer(invoke, "Done.");
  const submit = async (kind: "instruction" | "correction" | null, text: string) => {
    const messageId = await s.post(text, {
      conv: s.conv.dm,
      fields: kind
        ? { learningInput: { kind: "typed", feedback: { kind, invocationMessageId: invoke } } }
        : {},
    });
    return answer(messageId, privateReply);
  };
  const instruction = await submit("instruction", humanInstruction);
  const rate = (method: "PUT" | "DELETE", emoji = "👎") =>
    ok(
      s.ana.request(method, `/api/v1/messages/${instruction.replyId}/reactions/${encodeURIComponent(emoji)}`),
    );
  return { skill, command, instruction, submit, rate };
}
