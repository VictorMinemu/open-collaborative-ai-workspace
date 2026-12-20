import { randomUUID } from "node:crypto";
import { OCW_MCP_PROTOCOL, type OcwMcpFileRef, type OcwMcpTarget } from "@ocw/contracts";
import { afterAll, beforeAll } from "vitest";
import type { McpAuthority } from "./modules/ocw-mcp";
import { type SearchWorld, startSearchWorld } from "./testing-search";

export function workspaceFiles(storage = false) {
  let s: SearchWorld;
  beforeAll(async () => {
    s = await startSearchWorld({ storage });
  });
  afterAll(async () => {
    await s?.stop();
  });
  return () => {
    const core = s.stack.built.core;
    const targets: OcwMcpTarget[] = [
      { kind: "attachment", id: s.ids.file },
      { kind: "conversation", id: s.conv.ventas },
      { kind: "saved", id: s.ids.anaSaved },
      { kind: "saved", id: s.ids.miaSaved },
      { kind: "scope", id: s.ids.teamScope },
      { kind: "scope", id: s.ids.anaScope },
      { kind: "scope", id: s.ids.miaScope },
    ];
    const source = {
      kind: "client" as const,
      linkId: randomUUID(),
      policyId: randomUUID(),
      generation: 1,
      revision: 1,
    };
    function call(args: unknown, resources: OcwMcpTarget[] = targets, userId = s.anaId, org = s.orgA) {
      const authority: McpAuthority = {
        organizationId: org,
        userId,
        resolve: async () => ({
          organizationId: org,
          userId,
          source,
          readers: [userId],
          resources,
          scopes: ["files:read"],
        }),
      };
      return s.stack.built.workspaceMcp.dispatch(
        authority,
        { name: "files", arguments: args },
        { protocol: OCW_MCP_PROTOCOL },
      );
    }
    async function item(ref: OcwMcpFileRef) {
      const args =
        ref.root === "saved"
          ? { source: "saved" }
          : ref.root === "attachment"
            ? { source: "attachment", conversationId: s.conv.ventas }
            : { source: "memory", scopeId: s.ids.anaScope };
      const page = await call({ op: "list", ...args });
      if (page.status !== "ok" || page.name !== "files" || page.result.op !== "list")
        throw Error("No authorized file list");
      const file = page.result.items.find((x) => JSON.stringify(x.ref) === JSON.stringify(ref));
      if (!file) throw Error("Missing file");
      return file;
    }
    return { s, call, core, targets, item };
  };
}
