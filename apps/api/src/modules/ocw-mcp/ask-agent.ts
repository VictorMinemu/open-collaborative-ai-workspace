import type { MemberPosting } from "../chat";
import { type McpHandler, refuseMcp } from "./dispatch";
import { submitForMember } from "./post";

export function createMcpAskAgent(service: MemberPosting): McpHandler {
  return async (ctx, call) => {
    if (call.name !== "ask_agent") refuseMcp();
    const { sources, messageId, state } = await submitForMember(service, ctx, call);
    return { response: { status: "ok", name: call.name, result: { state, messageId } }, sources };
  };
}
