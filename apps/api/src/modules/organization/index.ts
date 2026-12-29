import {
  EventTypes,
  MemberUpdatedPayload,
  MyPermissions,
  PermissionRulesUpdatedPayload,
  UnitsUpdatedPayload,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { type ApiModule, type Core, tenant } from "../../core";
import { registerAgentMessagingRoutes } from "./agent-messaging";
import { registerAppearanceRoutes } from "./appearance";
import { registerMemberRoutes } from "./members";
import { registerModuleAccessRoutes } from "./module-access";
import { orgResource, userResource } from "./permissions/policy";
import { createPermissionService } from "./permissions/service";
import { registerRuleRoutes } from "./rules";
import { registerUnitRoutes } from "./units";

export { type OrganizationAccessChange, observeOrganizationAccess } from "./access-changes";
/** Phase 07.7 (P-05): the canonical `agent.message` decision, for the consult route and the offered targets. */
export { type MessagingDecisionInput, messagingDecision } from "./agent-messaging";
/** ADR-0163: the company's look, which `GET /me` carries. */
export { companyAppearance } from "./appearance";
export { invalidateDelegationEpochs, lockDelegationEpoch } from "./delegation-epochs";
/** Phase 07.22 (D-14, R11): invitations that carry a unit; identity calls these, never the tables. */
export {
  type InvitationUnit,
  type InvitedUnitDeps,
  invitationUnitTarget,
  invitedUnitsOf,
  type JoinInvitedUnitResult,
  joinInvitedUnit,
  recordInvitationUnit,
} from "./invited-units";
export { consentRoster, listMembers, memberDirectory } from "./members";
export { audienceCoverFacts } from "./permissions/audience";
export { type DelegatedAuthority, resolveDelegatedAuthority } from "./permissions/delegation";
export { AuthzDeniedError } from "./permissions/errors";
export {
  loadPrincipalFacts,
  loadPrincipalFactsMany,
  loadRules,
  type PrincipalRef,
} from "./permissions/facts";
export {
  type AgentFacts,
  AUDIENCE_COVER_MAX,
  type AudienceCoverFacts,
  agentResource,
  agentTemplateResource,
  audienceCovers,
  type BrowserContextFacts,
  browserContextResource,
  type ChannelFacts,
  channelMemberResource,
  channelResource,
  deviceResource,
  invitationResource,
  localFolderResource,
  type MemoryScopeFacts,
  memberResource,
  memoryResource,
  moduleTargetResource,
  orgResource,
  unitResource,
  userResource,
  workProjectResource,
  workSessionResource,
} from "./permissions/policy";
export type {
  OnBehalfOf,
  PrincipalFacts,
  Relation,
  Resolution,
  ResourceFacts,
  ResourceState,
  ResourceType,
  RuleFact,
} from "./permissions/resolve";
export { decide as decidePermission } from "./permissions/resolve";
export {
  createPermissionService,
  type DecideOptions,
  delegationController,
  type PermissionService,
  principalOf,
  principalTenant,
  recordAuthzDenial,
  type UsersDecider,
} from "./permissions/service";
/** Phase 07.19 (D-25, D-37): the rule writers the HR managers card reuses (rows, audit, one realtime event per request). */
export { delegationPolicyRevision, deleteRuleRow, insertRuleRow, rulesChanged } from "./rules";
export { sharePrincipals, sharingDirectory, sharingPeople, sharingTeam } from "./sharing";
export {
  createUnit,
  deleteUnit,
  loadUnit,
  lockUnits,
  orgTopic,
  requireUnit,
  type UnitRow,
  uuidArray,
} from "./units";

/** `member.updated` fields that change what a member may read (the rest are profile fields). */
const ACCESS_FIELDS = new Set(["role", "status"]);

/**
 * What a unit deletion tells the approvals it leaves without a target (the approval primitive's gone path, WINDOWS
 * 144). Structural on purpose: this module sits below `approval` and never imports it; app.ts wires the service.
 */
export interface OrganizationDeps {
  confirmPrivateAction: typeof import("../identity").confirmPrivateAction;
  approvals: { closeGone(tx: Tx, which: { ids: readonly string[] }): Promise<unknown> };
}

export function createOrganizationModule(core: Core, deps: OrganizationDeps): ApiModule {
  const perms = createPermissionService(core);

  // Realtime topics owned by this module, decided by the resolver (T-02-06-06). The tenant boundary is
  // checked first: a session only ever subscribes inside its own organization.
  core.realtime.registerTopicAuthorizer("org", async (auth, id) => {
    if (id !== auth.organizationId) return false;
    return core.db.withTenant(
      { organizationId: auth.organizationId, userId: auth.userId },
      async (tx) =>
        (await perms.decide(tx, { kind: "user", userId: auth.userId }, "org.read", orgResource())).allowed,
    );
  });
  core.realtime.registerTopicAuthorizer("user", async (auth, id) =>
    core.db.withTenant(
      { organizationId: auth.organizationId, userId: auth.userId },
      async (tx) =>
        (
          await perms.decide(
            tx,
            { kind: "user", userId: auth.userId },
            "account.manage",
            userResource(id, auth.userId),
          )
        ).allowed,
    ),
  );

  // Live re-authorisation (RT-01, D-05): every access change this module makes re-decides the affected live
  // subscriptions through the topic authorizers (the resolver). Topics are omitted: a role, rule or unit change can
  // change any topic the user reads. Profile-only member updates change nobody's access and trigger nothing.
  core.realtime.registerSubscriptionInvalidator(EventTypes.memberUpdated, (topic, payload) => {
    if (!topic.startsWith("org:")) return null;
    const parsed = MemberUpdatedPayload.safeParse(payload);
    if (!parsed.success) return null;
    const { userId, changed } = parsed.data;
    return changed.some((c) => ACCESS_FIELDS.has(c)) ? { userIds: [userId] } : null;
  });
  // Unit memberships, lead roles and moves change the facts of everyone below the unit, and a rule can name a role
  // or everyone: the whole organization is re-decided (coalesced and bounded by the gateway queue).
  core.realtime.registerSubscriptionInvalidator(EventTypes.unitsUpdated, (topic, payload) =>
    topic.startsWith("org:") && UnitsUpdatedPayload.safeParse(payload).success ? {} : null,
  );
  core.realtime.registerSubscriptionInvalidator(EventTypes.permissionRulesUpdated, (topic, payload) =>
    topic.startsWith("org:") && PermissionRulesUpdatedPayload.safeParse(payload).success ? {} : null,
  );

  return {
    name: "organization",
    register(app) {
      registerMemberRoutes(app, core, perms, deps);
      registerUnitRoutes(app, core, perms, deps);
      registerRuleRoutes(app, core, perms, deps);
      registerModuleAccessRoutes(app, core, perms);
      registerAgentMessagingRoutes(app, core, perms);
      registerAppearanceRoutes(app, core, perms);

      app.get(
        "/me/permissions",
        {
          config: { authz: "user" },
          preHandler: core.identity.requireUser,
          schema: { tags: ["organization"], response: { 200: MyPermissions } },
        },
        async (req) => core.db.withTenant(tenant(req), (tx) => perms.myPermissions(req, tx)),
      );
    },
  };
}
