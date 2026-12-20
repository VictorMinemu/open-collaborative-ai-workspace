import { createHash } from "node:crypto";
import { canonicalJson, isSafeWorkspaceText, OCW_MCP_LIMITS, type OcwMcpArgs } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { filesForMember } from "../files";
import type { MemoryService } from "../memory";
import { mcpPage } from "./cursor";
import { type McpHandler, type McpPrincipal, refuseMcp } from "./dispatch";

const textMedia = new Set(["text/plain", "text/markdown", "text/csv", "application/json"]);
type Selected = Exclude<OcwMcpArgs<"files">, { op: "list" }>;

export function createMcpFiles(memory: MemoryService): McpHandler {
  async function inspect(tx: Tx, core: Core, p: McpPrincipal, op: Selected) {
    const item = (await filesForMember(tx, core, memory, p, op, 0, 1))?.items[0];
    if (!item) refuseMcp();
    if (item.file.version !== op.version) refuseMcp("conflict");
    return item;
  }
  const handler: McpHandler = async (ctx, call) => {
    if (call.name !== "files") refuseMcp();
    const input = call.arguments;
    if (input.op === "list") {
      const page = mcpPage(ctx, "files", input),
        offset = page.position ?? 0;
      const result = await filesForMember(ctx.tx, ctx.core, memory, ctx.principal, input, offset, page.limit);
      if (!result) refuseMcp();
      return {
        response: {
          status: "ok",
          name: "files",
          result: {
            op: "list",
            items: result.items.map((i) => i.file),
            cursor: result.more ? page.next(offset + page.limit) : null,
          },
        },
        sources: result.items.map((i) => i.source),
      };
    }
    if (input.op !== "inspect") refuseMcp();
    const item = await inspect(ctx.tx, ctx.core, ctx.principal, input);
    return {
      response: { status: "ok", name: "files", result: { op: "inspect", file: item.file } },
      sources: [item.source],
    };
  };
  handler.prepare = async ({ core, authorized, signal }, call) => {
    if (call.name !== "files" || call.arguments.op !== "read") return handler;
    const input = call.arguments;
    const { initial, viewer } = await authorized(async (tx, p) => ({
      initial: await inspect(tx, core, p, input),
      viewer: { userId: p.userId, organizationId: p.organizationId },
    }));
    if (
      !core.fileRefs ||
      initial.file.bytes > OCW_MCP_LIMITS.content ||
      !textMedia.has(initial.type.split(";")[0]?.trim().toLowerCase() ?? "")
    )
      refuseMcp("unavailable");
    signal.throwIfAborted();
    const loaded = await core.fileRefs.readBytes(viewer, input.ref, {
      maxBytes: OCW_MCP_LIMITS.content,
      signal,
    });
    if (!loaded) refuseMcp();
    if (loaded === "too_large") refuseMcp("unavailable");
    const { bytes, description } = loaded;
    if (
      description.version !== initial.rawVersion ||
      description.root !== input.ref.root ||
      description.contentType !== initial.type ||
      bytes.length !== initial.file.bytes ||
      (initial.hash && createHash("sha256").update(bytes).digest("hex") !== initial.hash)
    )
      refuseMcp("conflict");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (
      !text.trim() ||
      !isSafeWorkspaceText(text) ||
      Array.from(text).some((c) => c < " " && !"\n\r\t".includes(c))
    )
      refuseMcp();
    signal.throwIfAborted();
    return async (ctx) => {
      const actual = await inspect(ctx.tx, core, ctx.principal, input);
      if (canonicalJson(actual) !== canonicalJson(initial)) refuseMcp("conflict");
      return {
        response: { status: "ok", name: "files", result: { op: "read", file: actual.file, text } },
        sources: [actual.source],
      };
    };
  };
  return handler;
}
