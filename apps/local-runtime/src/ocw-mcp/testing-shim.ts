import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OCW_MCP_PROTOCOL, type OcwMcpResponse, OcwMcpScope } from "@ocw/contracts";
import { ControlSocketServer, controlSocketPath } from "../control-socket.js";
import { WorkspaceMcpRelay } from "./relay.js";
import { WorkspaceShimRegistry, workspaceShimEnv } from "./shim-token.js";

export async function shimFixture(
  clean: Array<() => Promise<void>>,
  answer?: () => OcwMcpResponse,
  granted: readonly OcwMcpScope[] = OcwMcpScope.options,
) {
  const home = await mkdtemp(join(tmpdir(), "ocw-stdio-"));
  clean.push(() => rm(home, { recursive: true, force: true }));
  const session = randomUUID(),
    memberId = randomUUID(),
    scopes = granted.slice();
  let localId = `lp_${randomUUID()}`;
  let calls = 0;
  const relay = new WorkspaceMcpRelay({
    send: (f) => {
      calls++;
      const { generation, promptId, requestId, sessionId } = f;
      relay.onServerFrame({
        type: "workspace.mcp.result",
        sessionId,
        promptId,
        generation,
        requestId,
        response: answer?.() ?? { status: "ok", name: "whoami", result: { memberId, operations: scopes } },
      });
      return true;
    },
  });
  const registry = new WorkspaceShimRegistry(home, (id) => (id === session ? localId : null));
  const handle = registry.handle(session, localId, relay.forSession(session));
  function next() {
    const p = randomUUID();
    relay.onPrompt(session, p, { version: 1, protocol: OCW_MCP_PROTOCOL, generation: randomUUID(), scopes });
    relay.onTurnStarted(session, p);
  }
  next();
  const lease = await handle.shim?.();
  if (!lease) throw Error("No synthetic shim");
  const env = workspaceShimEnv(home, lease);
  clean.push(() => registry.stop());
  const socket = new ControlSocketServer(controlSocketPath(home), (req, signal) =>
    registry.control(req, signal),
  );
  await socket.listen();
  clean.push(() => socket.close());
  return {
    home,
    session,
    lease,
    env,
    handle,
    registry,
    next,
    calls: () => calls,
    memberId,
    move: () => {
      localId = `lp_${randomUUID()}`;
    },
  };
}
