import {
  fitsMcpBytes,
  mcpScope,
  OCW_MCP_LIMITS,
  type OcwMcpResponse,
  type OcwMcpScope,
  WORKSPACE_ONLY_MCP_SCOPES,
  type WorkspaceMcpCallFrame,
  type WorkspaceMcpGrant,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { assertCurrentDeviceAuthority, DeviceAuthorityLost, type DeviceWorkspaceFactory } from "../device";
import type { WorkSessionModule } from "../work-session";
import { type McpPrincipal, mcpBinding } from "./dispatch";
import type { OcwMcpModule } from "./index";
import { workspaceProtocolVersion } from "./protocol";

interface Lease {
  promptId: string;
  grant: WorkspaceMcpGrant;
  calls: Set<string>;
  pending: number;
  life: AbortController;
}

/** Transport correlation lives on one physical link only. Durable invocation ids belong to the operation. */
export function createDeviceWorkspace(
  core: Core,
  sessions: WorkSessionModule,
  service: OcwMcpModule,
): DeviceWorkspaceFactory {
  return (device, hello, current, send) => {
    const system = { organizationId: device.organizationId, userId: null };
    const leases = new Map<string, Lease>();
    let capability = hello.workspaceMcp;
    // ADR-0117 §6: a daemon from before the bridge refuses a whole frame that names a scope it does not know, in a grant
    // or in the answer of `whoami`. What a daemon knows does not change with a later capabilities report.
    const known = (scope: OcwMcpScope) =>
      !!hello.connectorBridge || !WORKSPACE_ONLY_MCP_SCOPES.some((s) => s === scope);
    const supported = service.supported.filter(known);
    let closed = false;
    async function guard(tx: Tx) {
      try {
        await assertCurrentDeviceAuthority(tx, device);
        if (closed || !current()) throw new DeviceAuthorityLost(4409);
      } catch (error) {
        if (error instanceof DeviceAuthorityLost) {
          closed = true;
          for (const lease of leases.values()) lease.life.abort();
        }
        throw error;
      }
    }
    function detach(sessionId: string, promptId?: string) {
      const active = leases.get(sessionId);
      if (!active || (promptId && promptId !== active.promptId)) return;
      leases.delete(sessionId);
      active.life.abort();
      return active.grant.generation;
    }
    function retire(sessionId: string, notify = false, promptId?: string) {
      const generation = detach(sessionId, promptId);
      if (!generation) return;
      return core.db
        .withTenant(system, async (tx) => {
          await guard(tx);
          await sessions.retireMcpGeneration(tx, device, sessionId, generation);
          await guard(tx);
        })
        .then(async () => {
          if (!notify || closed || !current()) return;
          await core.db.withTenant(system, async (tx) => {
            await guard(tx);
            send({ type: "workspace.mcp.revoke", sessionId, generation });
          });
        })
        .catch(() => {});
    }
    function live(frame: WorkspaceMcpCallFrame, lease: Lease, signal?: AbortSignal) {
      return (
        !closed &&
        current() &&
        !signal?.aborted &&
        !lease.life.signal.aborted &&
        leases.get(frame.sessionId) === lease &&
        lease.grant.generation === frame.generation &&
        lease.promptId === frame.promptId &&
        lease.calls.has(frame.requestId)
      );
    }
    function reply(frame: WorkspaceMcpCallFrame, response: OcwMcpResponse) {
      const { sessionId, generation, promptId, requestId } = frame;
      send({ type: "workspace.mcp.result", sessionId, generation, promptId, requestId, response });
    }
    // Generic transport refusals have no projection. They must still reach the
    // same link promptly, including when all operation slots await a session row.
    function refuse(
      frame: WorkspaceMcpCallFrame,
      lease: Lease,
      status: "invalid" | "denied" | "unavailable",
      signal?: AbortSignal,
    ) {
      if (!live(frame, lease, signal)) return;
      return core.db
        .withTenant(system, async (tx) => {
          await guard(tx);
          if (live(frame, lease, signal)) reply(frame, { status });
        })
        .catch(() => {});
    }
    async function run(frame: WorkspaceMcpCallFrame, lease: Lease, signal: AbortSignal) {
      const check = async (tx: Tx) => {
        await guard(tx);
        if (!live(frame, lease, signal)) throw Error("Workspace call retired");
      };
      const resolve = async (tx: Tx) => {
        await check(tx);
        const principal = await sessions.resolveMcpPrincipal(tx, device, frame);
        await check(tx);
        return principal && { ...principal, scopes: principal.scopes.filter(known) };
      };
      const initial = await core.db.withTenant(system, async (tx) => {
        await tx.execute(sql`set local lock_timeout='12s'`);
        return resolve(tx);
      });
      if (!initial || !live(frame, lease, signal)) return;
      const scope = mcpScope(frame.call);
      // Recording an outside result may promote the session to tainted. No other
      // grant, reader or identity change may be hidden by this transition.
      const stamp = (p: McpPrincipal) =>
        mcpBinding({ ...p, source: p.source.kind === "device" ? { ...p.source, tainted: false } : p.source });
      const binding = stamp(initial);
      const response = await service.dispatch(
        {
          organizationId: device.organizationId,
          userId: initial.userId,
          check,
          resolve: async (tx) => {
            const p = await resolve(tx);
            return p && stamp(p) === binding ? p : null;
          },
          retain: async (tx, p, sources) => {
            await check(tx);
            return sessions.retainMcpSources(tx, p, sources);
          },
        },
        frame.call,
        { protocol: lease.grant.protocol, signal },
      );
      if (!live(frame, lease, signal)) return;
      await core.db.withTenant(system, async (tx) => {
        await tx.execute(sql`set local lock_timeout='12s'`);
        const final = await resolve(tx);
        if (
          !final ||
          stamp(final) !== binding ||
          !final.scopes.includes(scope) ||
          !live(frame, lease, signal)
        )
          return;
        reply(frame, response);
      });
    }
    return {
      offer(id, runtime) {
        if (closed || !current()) return null;
        const lease = leases.get(id);
        return {
          supported: !!capability?.runtimes.some((r) => r === runtime),
          current:
            lease && !lease.life.signal.aborted ? { promptId: lease.promptId, grant: lease.grant } : null,
        };
      },
      async grant(cmd) {
        const sessionId = cmd.workSessionId;
        const negotiated = capability;
        if (closed || !current() || !sessionId) return;
        const currentGrant = async (tx: Tx) => {
          await guard(tx);
          if (negotiated !== capability) throw Error("Device capabilities changed");
        };
        const previous = detach(sessionId);
        const grant = await core.db.withTenant(system, async (tx) => {
          await currentGrant(tx);
          if (previous) await sessions.retireMcpGeneration(tx, device, sessionId, previous);
          const next = await sessions.grantMcpCommand(tx, device, cmd, negotiated, supported);
          await currentGrant(tx);
          return next;
        });
        // The commit can take long enough for another connection to win.
        // Install only on the captured physical link, never on a new one.
        try {
          return await core.db.withTenant(system, async (tx) => {
            await currentGrant(tx);
            if (previous) send({ type: "workspace.mcp.revoke", sessionId, generation: previous });
            if (grant && cmd.kind === "prompt" && typeof cmd.payload.promptId === "string") {
              leases.set(sessionId, {
                promptId: cmd.payload.promptId,
                grant,
                calls: new Set(),
                pending: 0,
                life: new AbortController(),
              });
            }
            return grant;
          });
        } catch (error) {
          if (grant && leases.get(sessionId)?.grant.generation === grant.generation) detach(sessionId);
          throw error;
        }
      },
      dispatchWorkspaceMcp(frame, receivedAt) {
        const lease = leases.get(frame.sessionId);
        if (
          closed ||
          !current() ||
          !lease ||
          lease.promptId !== frame.promptId ||
          lease.grant.generation !== frame.generation ||
          !workspaceProtocolVersion(capability?.protocol) ||
          lease.calls.has(frame.requestId)
        )
          return;
        if (lease.calls.size >= 1024) {
          retire(frame.sessionId, true);
          return;
        }
        lease.calls.add(frame.requestId);
        const budget = OCW_MCP_LIMITS.deadlineMs - Math.max(0, Date.now() - receivedAt);
        if (!fitsMcpBytes(frame.call, OCW_MCP_LIMITS.input)) return refuse(frame, lease, "invalid");
        if (!lease.grant.scopes.includes(mcpScope(frame.call))) return refuse(frame, lease, "denied");
        if (lease.pending >= OCW_MCP_LIMITS.inflight || budget <= 0)
          return refuse(frame, lease, "unavailable");
        const signal = AbortSignal.any([lease.life.signal, AbortSignal.timeout(budget)]);
        lease.pending++;
        return run(frame, lease, signal)
          .catch(() => refuse(frame, lease, "unavailable", signal))
          .finally(() => {
            lease.pending--;
          });
      },
      capabilities(value) {
        // An in-flight grant compares the negotiated object after its database wait.
        // Preserve that identity on an identical report. A withdrawal still retires every lease.
        if (JSON.stringify(value) === JSON.stringify(capability)) return;
        for (const id of leases.keys()) void retire(id, true);
        capability = value;
      },
      retire,
      close() {
        closed = true;
        // System cleanup may follow a lost link. Only the exact generation
        // being closed may be cleared and there is no device notification.
        for (const id of leases.keys()) {
          const generation = detach(id);
          if (generation)
            void core.db
              .withTenant(system, (tx) => sessions.retireMcpGeneration(tx, device, id, generation))
              .catch(() => {});
        }
      },
    };
  };
}
