import { fitsMcpBytes, OCW_MCP_LIMITS, type OcwMcpResult } from "@ocw/contracts";
import { mcpMessageSource, readForMcp, visibleMcpBody } from "../chat";
import { mcpPage } from "./cursor";
import { type McpHandler, permitsTarget, refuseMcp } from "./dispatch";

export const readWorkspace: McpHandler = async (ctx, call) => {
  if (call.name !== "read" || !permitsTarget(ctx.principal, "conversation", call.arguments.conversationId))
    refuseMcp();
  const page = mcpPage(ctx, call.name, call.arguments);
  const result = await readForMcp(
    ctx.tx,
    ctx.core,
    ctx.principal.readers,
    call.arguments,
    page.limit,
    page.position,
  );
  if (!result) refuseMcp();
  const { rows, sources } = result;
  const items: OcwMcpResult<"read">["items"] = [];
  let n = 0;
  for (const row of rows.slice(0, page.limit)) {
    if (visibleMcpBody(row.body)) {
      const item = { messageId: row.id, body: row.body };
      if (!fitsMcpBytes([...items, item], OCW_MCP_LIMITS.output - 512)) {
        if (n === 0) refuseMcp("unavailable");
        break;
      }
      items.push(item);
      sources.push(mcpMessageSource(row));
    }
    n++;
  }
  const cursor = n < rows.length && n > 0 ? page.next(rows[n - 1]!.seq) : null;
  return { response: { status: "ok", name: "read", result: { items: items.reverse(), cursor } }, sources };
};
