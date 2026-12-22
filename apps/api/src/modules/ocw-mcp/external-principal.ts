import { ExternalMcpScope, McpScopes, type OcwMcpCall, type OcwMcpTarget } from "@ocw/contracts";
import { mcpSubjectLinks, mcpUserConsents, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { PermissionService } from "../organization";
import { type McpAuthority, type McpPrincipal, mcpBinding, refuseMcp } from "./dispatch";
import type { OcwMcpModule } from "./index";
import { memberPolicies, selected } from "./links";
import type { InstalledMcp } from "./oauth-policy";
import type { McpIdentity } from "./oauth-verify";
import { policyTargets } from "./settings";

type Route = { organizationId: string; userId: string; linkId: string };
export function externalAuthority(
  perms: PermissionService,
  installed: InstalledMcp,
  route: Route,
  identity: McpIdentity,
  prove: (signal: AbortSignal) => Promise<boolean>,
): McpAuthority {
  const { organizationId, userId, linkId } = route;
  const { generation, policy } = installed;
  const { clientId, subjectKey, issuedAt, expiresAt, scopes } = identity;
  return {
    organizationId,
    userId,
    prove,
    async resolve(tx: Tx): Promise<McpPrincipal | null> {
      const actor = tenantOf(tx);
      if (
        actor.organizationId !== organizationId ||
        actor.userId !== userId ||
        identity.issuer !== policy.issuer ||
        identity.resource !== policy.resource
      )
        return null;
      const [client] = await memberPolicies(tx, perms, installed, clientId);
      if (!client) return null;
      const [found] = await tx
        .select({ link: mcpSubjectLinks, consent: mcpUserConsents })
        .from(mcpSubjectLinks)
        .innerJoin(
          mcpUserConsents,
          and(
            eq(mcpUserConsents.organizationId, mcpSubjectLinks.organizationId),
            eq(mcpUserConsents.linkId, mcpSubjectLinks.id),
            eq(mcpUserConsents.userId, mcpSubjectLinks.userId),
          ),
        )
        .where(
          and(
            eq(mcpSubjectLinks.id, linkId),
            eq(mcpSubjectLinks.userId, userId),
            eq(mcpSubjectLinks.policyId, client.id),
            eq(mcpSubjectLinks.policyRevision, client.revision),
            eq(mcpSubjectLinks.generation, generation),
            eq(mcpSubjectLinks.clientId, clientId),
            eq(mcpSubjectLinks.subjectKey, subjectKey),
            eq(mcpSubjectLinks.resource, policy.resource),
            eq(mcpSubjectLinks.issuer, policy.issuer),
            isNull(mcpSubjectLinks.revokedAt),
            isNull(mcpUserConsents.revokedAt),
            sql`${mcpUserConsents.expiresAt}>clock_timestamp()`,
            sql`to_timestamp(${issuedAt})>greatest(${mcpSubjectLinks.cutoff},${mcpUserConsents.cutoff},${client.cutoff.toISOString()}::timestamptz)`,
            sql`to_timestamp(${expiresAt})>clock_timestamp()`,
          ),
        )
        .for("share");
      if (!found) return null;
      const { link, consent } = found;
      const personal = McpScopes.parse(consent.scopes);
      const permitted = ExternalMcpScope.options.filter(
        (scope) => scopes.includes(scope) && client.scopes.includes(scope) && personal.includes(scope),
      );
      if (!permitted.length || Date.parse(consent.expiresAt) <= Date.now() || expiresAt * 1000 <= Date.now())
        return null;
      const resources = policyTargets(consent.resourceIds, consent.resourceKinds).filter((r: OcwMcpTarget) =>
        selected(client.resources, r),
      );
      return {
        organizationId,
        userId,
        readers: [userId],
        scopes: permitted,
        resources,
        source: {
          kind: "client",
          policyId: link.policyId,
          linkId: link.id,
          generation,
          revision: consent.revision,
        },
      };
    },
  };
}
export async function dispatchExternalMcp(
  service: OcwMcpModule,
  authority: McpAuthority,
  expected: McpPrincipal,
  input: OcwMcpCall,
  protocol: string,
  signal: AbortSignal,
) {
  if (!authority.prove || expected.source.kind !== "client") refuseMcp();
  const exact: McpAuthority = {
    ...authority,
    async resolve(tx) {
      const current = await service.resolve(tx, authority);
      return mcpBinding(current) === mcpBinding(expected) ? current : null;
    },
  };
  return service.dispatch(exact, input, { protocol, signal });
}
