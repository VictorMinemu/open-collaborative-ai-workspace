import { randomUUID } from "node:crypto";
import { ExternalMcpScope, type McpConsent, type McpPolicyUpdate, type OcwMcpTarget } from "@ocw/contracts";
import { identityAccess } from "./testing-external-mcp";
import { keysTask } from "./testing-keys";
import { afterCutoff, fixtureAuthorization, sdkWorkspace } from "./testing-mcp-client";
import { linkFixture } from "./testing-mcp-links";
import { type Fixture, ok, seedTurn } from "./testing-tool-approvals";

export function toolsFixture(files?: {
  env: Record<string, string>;
  prepare: (f: Fixture, channel: string) => Promise<OcwMcpTarget[]>;
}) {
  let channel: string, scopeId: string, noteId: string, taskId: string, policy: McpPolicyUpdate;
  const fixture = linkFixture(async (f) => {
    channel = (
      await ok(
        f.victor.request("POST", "/api/v1/channels", {
          visibility: "private",
          name: `scope-${randomUUID().slice(0, 8)}`,
        }),
      )
    ).id as string;
    await ok(f.victor.request("POST", `/api/v1/channels/${channel}/members`, { kind: "user", id: f.samId }));
    await f.su.query("update app.agents set status='ready' where id=$1", [f.keeperId]);
    const turn = await seedTurn(f, { conversationId: channel, conversationKind: "channel" });
    taskId = await keysTask(f, turn);
    await f.su.query("update app.bot_tasks set thread_root_id=$2 where id=$1", [taskId, turn.messageId]);
    const { core, memory } = f.stack.built;
    await core.db.withTenant({ organizationId: f.orgA, userId: f.victorId }, async (tx) => {
      const scope = await memory.ensureScope(tx, { kind: "org" });
      const note = await memory.writeFile(
        tx,
        { kind: "user", userId: f.victorId },
        {
          op: "create",
          scopeId: scope.id,
          path: `shared-${randomUUID()}.md`,
          content: "Synthetic account review",
        },
      );
      if (!note) throw Error("Missing workspace note");
      scopeId = scope.id;
      noteId = note.id;
    });
    policy = {
      ...identityAccess(),
      scopes: ExternalMcpScope.options.slice(),
      resources: [
        { kind: "conversation", id: channel },
        { kind: "conversation", id: f.dm },
        { kind: "agent", id: f.keeperId },
        { kind: "task", id: taskId },
        { kind: "scope", id: scopeId },
        ...(files ? await files.prepare(f, channel) : []),
      ],
    };
    return policy;
  }, files?.env);
  return () => {
    const setup = fixture();
    const { f, consent, prepare, read, server } = setup;
    const grant = async (
      resources: OcwMcpTarget[] = policy.resources,
      scopes: ExternalMcpScope[] = policy.scopes,
      pending?: McpConsent,
    ) => {
      const body = pending ?? (await prepare());
      const result = await consent({ ...body, scopes, resources });
      if (result.status !== 200) throw Error(`Could not confirm test policy (${result.status})`);
      const current = (await read()).grants[0]!;
      await afterCutoff(current.issuedAt);
      const token = (await fixtureAuthorization(server, { scope: scopes.join(" ") })).access_token;
      const sdk = await sdkWorkspace(f, token);
      const call = async (name: string, args: Record<string, unknown>) =>
        (await sdk.callTool({ name, arguments: args })).structuredContent;
      return { token, call, sdk, id: current.id };
    };
    return { ...setup, policy, channel, scopeId, noteId, taskId, grant };
  };
}
