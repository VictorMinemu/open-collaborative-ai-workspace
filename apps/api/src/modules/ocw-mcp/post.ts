import type { OcwMcpCall } from "@ocw/contracts";
import { HttpError } from "../../lib/errors";
import type { MemberCaller, MemberPosting } from "../chat";
import { type McpContext, type McpHandler, permitsTarget, refuseMcp } from "./dispatch";
import { claimInvocation } from "./receipts";

export async function submitForMember(
  service: MemberPosting,
  ctx: McpContext,
  call: Extract<OcwMcpCall, { name: "post" | "ask_agent" }>,
) {
  const p = ctx.principal;
  if (
    !permitsTarget(p, "conversation", call.arguments.conversationId) ||
    (call.name === "ask_agent" && !permitsTarget(p, "agent", call.arguments.agentId))
  )
    refuseMcp();
  if (p.source.kind === "device" && p.source.agentId) refuseMcp();
  const receipt = await claimInvocation(ctx, call, call.arguments.clientMessageId);
  // A verified retry may report an existing receipt. It can never execute a fresh effect from a tainted context.
  if (!receipt.prior && p.source.kind === "device" && p.source.tainted) refuseMcp();
  const caller: MemberCaller = {
    userId: p.userId,
    readers: p.readers,
    origin: p.source.kind === "device" ? "work_session" : "workspace_mcp",
    prior: receipt.prior,
    recheck: ctx.recheck,
  };
  try {
    const outcome = await (call.name === "post"
      ? service.postForMember(ctx.tx, caller, call.arguments)
      : service.askAgentForMember(ctx.tx, caller, call.arguments));
    await receipt.complete(outcome.messageId);
    return outcome;
  } catch (error) {
    if (error instanceof HttpError) refuseMcp(error.statusCode === 409 ? "conflict" : "denied");
    throw error;
  }
}

export function createMcpPost(service: MemberPosting): McpHandler {
  return async (ctx, call) => {
    if (call.name !== "post") refuseMcp();
    const { sources, messageId } = await submitForMember(service, ctx, call);
    return { response: { status: "ok", name: call.name, result: { state: "accepted", messageId } }, sources };
  };
}
