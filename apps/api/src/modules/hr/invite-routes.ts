import { HrOnboardingView, IdParams, type Invitation, missingRequired, profileState } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import { type App, type AuthContext, authOf, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type { InvitationService } from "../identity";
import { invitationResource, orgResource, type PermissionService } from "../organization";
import { requireHrManager, userOf, withHrLens } from "./access";
import { invitationStateOf, type PersonRow, requirePerson } from "./people";
import { latestConfirmed, profileFields, valuesOf } from "./profile";

/**
 * Phase 07.21-12 (D-20, D-22, D-28, D-43, PD-03, PD-05, PD-06, PD-17; ADR-0056): invitations and onboarding progress
 * from HR › People. Managers only: `hr.read` first (the module's deny included), then `hr.manage` decided for the
 * request (403 `manager_only` for members), then the HR lens for the work (another organization's person is 404).
 *
 * - `GET /hr/people/:id/onboarding`: the invitation (live from identity for this one person; its link only while it is
 *   pending), whether an account is linked, the profile's completeness, whether the caller may invite and whether the
 *   server can send email. Never cached: the link is a bearer credential (PD-05), shown only on this page, never in a
 *   chat message, an audit row or a log line.
 */

type Invitations = Pick<InvitationService, "createInvitation" | "findPending" | "getInvitation">;

/** The view's `mailerAvailable`: `createMailer(env) !== null`, without building a transport to ask. */
export const mailerConfigured = (env: Pick<Core["env"], "OCW_SMTP_URL">): boolean =>
  Boolean(env.OCW_SMTP_URL);

/** Identity's invitation `id` of the caller's organization, or null when it is gone (404). */
export async function liveInvitation(
  invitations: Invitations,
  auth: AuthContext,
  id: string,
): Promise<Invitation | null> {
  try {
    return await invitations.getInvitation(auth, id);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) return null;
    throw err;
  }
}

/** PD-03: may the caller create a `standard` invitation (the resolver, least privilege)? */
async function canCreateInvitation(tx: Tx, perms: PermissionService, userId: string): Promise<boolean> {
  const decision = await perms.decide(
    tx,
    { kind: "user", userId },
    "invitation.create",
    invitationResource({ inviterId: userId, role: "standard" }, userId),
  );
  return decision.allowed;
}

export function registerHrInviteRoutes(
  app: App,
  core: Core,
  perms: PermissionService,
  deps: { invitations: Invitations },
): void {
  const tags = ["hr"];
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  /** A manager's transaction: `hr.read`, `hr.manage` for the request, then the HR lens. */
  const asManager = <T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "hr.read", orgResource());
      await requireHrManager(perms, req, tx);
      return withHrLens(tx, perms, userOf(req), () => fn(tx));
    });

  /** The onboarding view of `personId` for the request's manager (see the file comment). */
  const readView = async (req: FastifyRequest, personId: string): Promise<HrOnboardingView> => {
    const userId = userOf(req);
    const read = await asManager(req, async (tx) => {
      const person: PersonRow = await requirePerson(tx, personId);
      const fields = await profileFields(tx);
      const values = valuesOf(await latestConfirmed(tx, person.id));
      return {
        person,
        profile: { state: profileState(fields, values), missing: missingRequired(fields, values) },
        mayCreate: await canCreateInvitation(tx, perms, userId),
      };
    });
    const { person } = read;
    // One person: identity's own record decides (revoked, accepted, refreshed elsewhere), outside the tenant transaction.
    const live =
      person.userId === null && person.invitationId
        ? await liveInvitation(deps.invitations, authOf(req), person.invitationId)
        : undefined;
    const { state, issue } = invitationStateOf(person, live);
    return {
      personId: person.id,
      invitation: {
        state,
        issue,
        invitedAt:
          state === "none" || state === "unavailable" || !person.invitedAt ? null : iso(person.invitedAt),
        expiresAt:
          state === "pending" || state === "expired"
            ? (live?.expiresAt ?? (person.inviteExpiresAt ? iso(person.inviteExpiresAt) : null))
            : null,
        link: state === "pending" && live ? live.link : null,
      },
      linked: person.userId !== null,
      profile: read.profile,
      canInvite: read.mayCreate && person.userId === null && person.status !== "left",
      mailerAvailable: mailerConfigured(core.env),
    };
  };

  app.get(
    "/hr/people/:id/onboarding",
    { ...user, schema: { tags, params: IdParams, response: { 200: HrOnboardingView } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return readView(req, req.params.id);
    },
  );
}

const iso = (t: string | Date) => new Date(t).toISOString();
