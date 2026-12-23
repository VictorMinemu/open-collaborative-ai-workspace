import { createHash } from "node:crypto";
import {
  canonicalJson,
  fitsMcpBytes,
  Id,
  mcpScope,
  OCW_MCP_LIMITS,
  OCW_MCP_TOOLS,
  OcwMcpCall,
  OcwMcpName,
  type OcwMcpRefusal,
  type OcwMcpResponse,
  OcwMcpScope,
  type OcwMcpTarget,
  type PermissionMode,
  parseMcpResponse,
} from "@ocw/contracts";
import { type Tx, tenantOf, type workspaceMcpSources } from "@ocw/db";
import type { Core } from "../../core";
import { orgResource, type PermissionService } from "../organization";
import { workspaceProtocolVersion } from "./protocol";
import { retainsMcpSources } from "./sources";

export type DeviceSource = {
  kind: "device";
  workSessionId: string;
  deviceId: string;
  promptId: string;
  /** The running prompt's mode. Part of the binding, so a call never outlives a change of it. */
  permissionMode: PermissionMode;
  generation: string;
  agentId?: string;
  sponsorId?: string;
  tainted: boolean;
};
export type ClientSource = {
  kind: "client";
  linkId: string;
  policyId: string;
  generation: number;
  revision: number;
};
export type McpPrincipal = {
  organizationId: string;
  userId: string;
  readers: readonly string[];
  scopes: readonly OcwMcpScope[];
  /** Only the trusted device resolver can supply an unrestricted resource selection. */
  resources: readonly OcwMcpTarget[] | null;
  source: DeviceSource | ClientSource;
};
export type McpSource = Pick<
  typeof workspaceMcpSources.$inferSelect,
  "sourceKind" | "sourceId" | "sourceVersion" | "sourceType" | "parentId" | "tainted"
>;
export interface McpAuthority {
  organizationId: string;
  userId: string;
  /** Resolve from the authenticated transport again inside the owning transaction. */
  resolve(tx: Tx): Promise<McpPrincipal | null>;
  /** Additional device lifetime check inside the owning transaction. */
  check?(tx: Tx): Promise<void>;
  /** A request-local status check. Credentials remain inside the HTTP transport. */
  prove?(signal: AbortSignal): Promise<boolean>;
  retain?(tx: Tx, principal: McpPrincipal, sources: readonly McpSource[]): Promise<boolean>;
}
export type McpContext = {
  tx: Tx;
  core: Core;
  principal: McpPrincipal;
  signal: AbortSignal;
  recheck: () => Promise<void>;
};
type McpOperation = (
  ctx: McpContext,
  call: OcwMcpCall,
) => Promise<{ response: OcwMcpResponse; sources: readonly McpSource[] }>;
export interface McpPreparation {
  core: Core;
  signal: AbortSignal;
  authorized<T>(read: (tx: Tx, p: McpPrincipal) => Promise<T>): Promise<T>;
}
export type McpHandler = McpOperation & {
  /** Inference or object I/O is always outside the deciding tenant transaction. */
  prepare?: (prep: McpPreparation, call: OcwMcpCall) => Promise<McpOperation>;
};
export interface McpDependencies {
  perms: PermissionService;
  handlers?: Partial<Record<Exclude<OcwMcpName, "whoami">, McpHandler>>;
}
type Reason = OcwMcpRefusal["status"];
class Rejection extends Error {
  constructor(readonly reason: Reason) {
    super("Workspace operation unavailable");
  }
}
export function refuseMcp(reason: Reason = "denied"): never {
  throw new Rejection(reason);
}
export function mcpBinding(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
export function permitsTarget(p: McpPrincipal, kind: OcwMcpTarget["kind"], id: string) {
  return p.resources === null
    ? p.source.kind === "device"
    : p.resources.some((t) => t.kind === kind && t.id === id);
}

export function createMcpDispatcher(core: Core, deps: McpDependencies) {
  const supported = new Set<OcwMcpScope>(["identity:read"]);
  for (const name of OcwMcpName.options) {
    if (name !== "whoami" && deps.handlers?.[name])
      for (const s of OCW_MCP_TOOLS[name].scopes) supported.add(s);
  }
  async function resolve(tx: Tx, authority: McpAuthority) {
    const { organizationId, userId } = tenantOf(tx);
    const p = await authority.resolve(tx);
    if (
      !p ||
      p.organizationId !== organizationId ||
      p.userId !== userId ||
      !p.readers.includes(p.userId) ||
      !p.readers.length ||
      new Set(p.readers).size !== p.readers.length ||
      !p.readers.every((id) => Id.safeParse(id).success) ||
      (p.source.kind === "client" && (p.resources === null || p.readers.length !== 1))
    )
      refuseMcp();
    const readers = await deps.perms.usersAllowed(tx, {
      candidates: p.readers,
      permission: "org.read",
      resourceFor: orgResource,
    });
    if (readers.length !== p.readers.length) refuseMcp();
    return {
      ...p,
      readers: readers.toSorted(),
      scopes: OcwMcpScope.options.filter((s) => supported.has(s) && p.scopes.includes(s)),
    };
  }
  async function audit(
    tx: Tx,
    call: OcwMcpCall | null,
    status: OcwMcpResponse["status"],
    source?: McpPrincipal["source"],
  ) {
    const device = source?.kind === "device" ? source : null;
    await core.audit.record(tx, {
      action: "workspace_mcp.call",
      resourceType: device ? "work_session" : "workspace_mcp",
      resourceId: device?.workSessionId ?? null,
      result:
        status === "ok" ? "success" : status === "unknown" || status === "unavailable" ? "error" : "denied",
      ...(device
        ? { sessionId: device.workSessionId, deviceId: device.deviceId, agentId: device.agentId ?? null }
        : {}),
      metadata: { operation: call?.name ?? null, scope: call ? mcpScope(call) : null, status },
    });
  }
  async function dispatch(
    authority: McpAuthority,
    input: unknown,
    opts: { protocol: string; signal?: AbortSignal },
  ): Promise<OcwMcpResponse> {
    const { organizationId, userId } = authority;
    if (!Id.safeParse(organizationId).success || !Id.safeParse(userId).success) return { status: "denied" };
    const actor = { organizationId, userId };
    const signal = AbortSignal.any([
      AbortSignal.timeout(OCW_MCP_LIMITS.deadlineMs),
      ...(opts.signal ? [opts.signal] : []),
    ]);
    const parsed = fitsMcpBytes(input, OCW_MCP_LIMITS.input) ? OcwMcpCall.safeParse(input) : null;
    const call = parsed?.success ? parsed.data : null;
    let trusted: McpPrincipal["source"] | undefined;
    try {
      if (!workspaceProtocolVersion(opts.protocol)) refuseMcp("unavailable");
      if (!call) refuseMcp("invalid");
      const configured = call.name === "whoami" ? undefined : deps.handlers?.[call.name];
      let prepared: McpOperation | undefined;
      let original: string | undefined;
      if (configured?.prepare) {
        const authorized = async <T>(read: (tx: Tx, p: McpPrincipal) => Promise<T>) =>
          core.db.withTenant(actor, async (tx) => {
            signal.throwIfAborted();
            const p = await resolve(tx, authority);
            trusted = p.source;
            if (!p.scopes.includes(mcpScope(call))) refuseMcp();
            original ??= mcpBinding(p);
            if (original !== mcpBinding(p)) refuseMcp();
            await authority.check?.(tx);
            const out = await read(tx, p);
            if (original !== mcpBinding(await resolve(tx, authority))) refuseMcp();
            signal.throwIfAborted();
            return out;
          });
        await authorized(async () => null);
        prepared = await configured.prepare({ core, signal, authorized }, call);
      }
      if (authority.prove && !(await authority.prove(signal))) refuseMcp();
      return await core.db.withTenant(actor, async (tx) => {
        signal.throwIfAborted();
        const principal = await resolve(tx, authority);
        trusted = principal.source;
        if (!principal.scopes.includes(mcpScope(call))) refuseMcp();
        const binding = mcpBinding(principal);
        if (original !== undefined && binding !== original) refuseMcp();
        const recheck = async () => {
          signal.throwIfAborted();
          if (authority.prove && !(await authority.prove(signal))) refuseMcp();
          if (mcpBinding(await resolve(tx, authority)) !== binding) refuseMcp();
          signal.throwIfAborted();
        };
        let reply: OcwMcpResponse;
        let sources: readonly McpSource[] = [];
        if (call.name === "whoami") {
          reply = {
            status: "ok",
            name: "whoami",
            result: { memberId: principal.userId, operations: principal.scopes },
          };
        } else {
          const run = prepared ?? configured;
          if (!run) refuseMcp("unavailable");
          await authority.check?.(tx);
          const outcome = await run({ tx, core, principal, signal, recheck }, call);
          reply = parseMcpResponse(call.name, outcome.response);
          if (reply.status !== "ok") refuseMcp(reply.status);
          if ("op" in call.arguments && (!("op" in reply.result) || call.arguments.op !== reply.result.op))
            refuseMcp("unavailable");
          sources = outcome.sources;
        }
        await recheck();
        if (
          principal.source.kind === "device" &&
          (!authority.retain || !(await authority.retain(tx, principal, sources)))
        )
          refuseMcp();
        if (
          principal.source.kind === "client" &&
          !(await retainsMcpSources(tx, principal.userId, sources, true))
        )
          refuseMcp();
        const result = parseMcpResponse(call.name, reply);
        if (result.status !== "ok") refuseMcp(result.status);
        await authority.check?.(tx);
        await audit(tx, call, result.status, trusted);
        await authority.check?.(tx);
        signal.throwIfAborted();
        return result;
      });
    } catch (error) {
      const status = error instanceof Rejection ? error.reason : "unavailable";
      await core.db.withTenant(actor, (tx) => audit(tx, call, status, trusted)).catch(() => {});
      return { status };
    }
  }
  return { dispatch, resolve, supported: Object.freeze([...supported]) };
}
