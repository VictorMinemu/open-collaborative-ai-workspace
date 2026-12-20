import { randomUUID } from "node:crypto";
import { BROWSER_LIMITS, BUILTIN_TOOLS, MAX_SANDBOX_CALLS_PER_TURN } from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { markState, reserveSandbox, type SandboxdClient, sandboxAvailable } from "../sandbox";
import { approvalModesFor } from "../tool-approval";
import type { BrowserFallback } from "../web-research";
import type { CellPrincipal } from "./auth";
import { rawSnapshot, runInSandboxd, secondPass } from "./browser";
import { type AgentTurnRow, cellAuditBase } from "./claim";
import { containerStateAfter } from "./sandbox";
import { currentWebTurn } from "./web-turn";

const required = [BUILTIN_TOOLS.browserOpen, BUILTIN_TOOLS.browserSnapshot] as const;
const deadline = { timeoutMs: 15000 };

/** An isolated page with no member state. A rule requiring approval leaves the regular browser flow in charge. */
export function browserFallbackFor(
  core: Core,
  perms: PermissionService,
  client: SandboxdClient | null,
  cell: CellPrincipal,
  turn: AgentTurnRow,
): BrowserFallback | undefined {
  if (!client || turn.memberData || turn.taskId || !required.every((name) => turn.tools.includes(name)))
    return;
  const { agentId, userId, organizationId, eventId } = turn;
  const tenant = { organizationId, userId },
    target = { orgId: organizationId, agentId };
  return async (url) => {
    const page = new URL(url);
    if (page.username || page.password || (page.protocol !== "https:" && core.env.NODE_ENV === "production"))
      return null;
    const reserved = await core.db.withTenant(tenant, async (tx) => {
      const live = await currentWebTurn(tx, core, perms, {
        agentId,
        userId,
        eventId,
        tool: BUILTIN_TOOLS.ocwWebRead,
      });
      if (
        live instanceof HttpError ||
        live.memberData ||
        live.taskId ||
        !required.every((name) => live.tools.includes(name)) ||
        live.sandboxCalls + 2 > MAX_SANDBOX_CALLS_PER_TURN
      )
        return null;
      if (!(await sandboxAvailable(tx, perms, { agentId, userId }, "browser")).ok) return null;
      if ((await approvalModesFor(tx, { agentId, userId }, required)).size) return null;
      const cap = await reserveSandbox(tx, { agentId }, "brw");
      if (!cap.ok) return null;
      await tx
        .update(agentTurns)
        .set({ sandboxCalls: sql`${agentTurns.sandboxCalls}+2` })
        .where(eq(agentTurns.eventId, eventId));
      return cap;
    });
    if (!reserved) return null;
    const contextId = randomUUID();
    const run = await runInSandboxd(core, client, target, reserved.ensure, async (broker) => {
      const viewport = { width: BROWSER_LIMITS.expandedWidth, height: BROWSER_LIMITS.expandedHeight };
      try {
        await broker.call("contextOpen", { target, contextId, viewport }, deadline);
        const navigation = await broker.call("contextNavigate", { target, contextId, url }, deadline);
        if (navigation.blockedNavigation) return null;
        const safe = secondPass(await rawSnapshot(broker, target, contextId));
        if (safe.host !== page.hostname && safe.host !== page.host) return null;
        return { title: safe.title, text: safe.text };
      } finally {
        await broker.call("contextClose", { target, contextId }, deadline);
      }
    });
    return core.db.withTenant(tenant, async (tx) => {
      const after = containerStateAfter({
        reserved: reserved.ensure,
        ensured: run.box.ensured,
        failure: run.failure === "service_unavailable" ? "service_unavailable" : null,
      });
      if (after)
        await markState(tx, {
          agentId,
          kind: "brw",
          state: after.state,
          stopReason: after.stopReason,
          ...(after.state === "running" ? { runtime: run.box.runtime, active: true } : {}),
        });
      await core.audit.record(tx, {
        ...cellAuditBase(cell),
        actorKind: "agent",
        actorId: agentId,
        userId,
        agentId,
        action: "web.browser_read",
        resourceType: "agent_turn",
        resourceId: eventId,
        result: run.raw ? "success" : "error",
        metadata: { eventId, host: page.origin },
      });
      return run.raw;
    });
  };
}
