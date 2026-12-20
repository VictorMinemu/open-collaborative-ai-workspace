import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS as T } from "@ocw/contracts";
import { expect, onTestFinished } from "vitest";
import { finishFixtureTurns } from "./testing";
import { ok, type Res, type SandboxStack } from "./testing-sandbox";
import { continuedTask, drainTaskJobs, type TaskTestStack, taskEvents } from "./testing-tasks";

export type HelperTestStack = TaskTestStack &
  Pick<SandboxStack, "sam" | "samDm" | "samId" | "orgB" | "eveId">;
export async function helperParent(
  s: HelperTestStack,
  conversationId = s.samDm,
  agent?: { agentId: string; handle: string },
) {
  // Independent examples in this suite reuse the DM. End the previous public turn as the cell.
  if (conversationId === s.samDm)
    await finishFixtureTurns(s.stack, s.su, conversationId, agent?.agentId ?? s.scoutId);
  const { taskId, start } = await continuedTask(s, {
    who: s.sam,
    conversationId,
    handle: conversationId === s.samDm ? null : "scout",
    ...agent,
  });
  await drainTaskJobs(s);
  const [turn] = await taskEvents(s, taskId);
  if (!turn) throw new Error("No controlling parent");
  expect(turn.turn.tools).toContain(T.subagentLaunch);
  const origin = { agentId: agent?.agentId ?? s.scoutId, eventId: String(turn.eventId) };
  const sendCommand = (path: string, data: Record<string, unknown>) =>
    ok(s.cell(`/subagents/${path}`, { ...origin, requestId: randomUUID(), ...data }));
  const launch = (name = "Reader", extra: Record<string, unknown> = {}) =>
    sendCommand("launch", { name, assignment: "Read the approved delivery facts", ...extra });
  const send = (helperId: string, text: string, extra: Record<string, unknown> = {}) =>
    sendCommand("send", { helperId, text, ...extra });
  const stop = (helperId: string, extra: Record<string, unknown> = {}) =>
    sendCommand("stop", { helperId, ...extra });
  const list = () => ok(s.cell("/subagents/list", origin));
  const url = `/api/v1/bot-tasks/${taskId}`;
  onTestFinished(async () => {
    await s.sam.request("POST", `${url}/stop`, {});
  });
  const stopAs = (helperId: string, who = s.sam, requestId = randomUUID()) =>
    who.request("POST", `${url}/helpers/${helperId}/stop`, { requestId }) as Promise<Res>;
  const rows = async () =>
    (await s.su.query("select * from app.task_helpers where task_id=$1 order by slot", [taskId])).rows;
  const reference = { kind: "message" as const, id: String(start.message.id), version: "1" };
  return { s, start, turn, origin, taskId, launch, send, stop, list, rows, reference, stopAs, url };
}
export type HelperParent = Awaited<ReturnType<typeof helperParent>>;
