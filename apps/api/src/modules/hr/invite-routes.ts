import {
  HrInviteRequest,
  HrOnboardingView,
  IdParams,
  type Invitation,
  missingRequired,
  Ok,
  profileState,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { hrPeople } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, type AuthContext, authOf, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import { createMailer } from "../../lib/mailer";
import type { InvitationService } from "../identity";
import { invitationResource, orgResource, type PermissionService } from "../organization";
import { requireHrManager, sameId, userOf, withHrLens } from "./access";
import { heldByAnother, lockForInvite, revokeUnheld, uniqueViolationOn } from "./onboarding";
import { localDay, mayInvite } from "./onboarding-notify";
import { invitationStateOf, type PersonRow, requirePerson } from "./people";
import { latestConfirmed, profileFields, valuesOf } from "./profile";
import { readHrSettingsRow } from "./settings";

/**
 * Phase 07.21-12 (D-20, D-22, D-28, D-43, PD-03, PD-05, PD-06, PD-17; ADR-0056): invitations and onboarding progress
 * from HR › People. Managers only: `hr.read` first (the module's deny included), then `hr.manage` decided for the
 * request (403 `manager_only` for members), then the HR lens for the work (another organization's person is 404).
 *
 * - `GET /hr/people/:id/onboarding`: the invitation (live from identity for this one person; its link only while it is
 *   pending), whether an account is linked, the profile's completeness, whether the caller may invite and whether the
 *   server can send email. Never cached: the link is a bearer credential (PD-05), shown only on this page, never in a
 *   chat message, an audit row or a log line.
 * - `POST /hr/people/:id/invite { email? }`: Invite (with an email) or Resend (none: the stored invitation's own address,
 *   refreshed in place by identity, so the same id with a later expiry). The same rules as the hire's invite step
 *   (PD-03, `mayInvite`): `invitation.create` with role `standard` decided for the caller by the resolver, plus revoke
 *   rights when it would refresh someone else's pending invitation for that address; refused = 403 `not_allowed`
 *   (nothing stored: the refusal is the caller's, not the person's). A linked person (409 `already_linked`), one who
 *   left (409 `inactive`), or a live invitation asked again with an email (409 `already_invited`: Resend instead) is
 *   refused; an address that is a member records `invite_issue = already_member` (409, audited `hr.invite_unavailable`).
 *   Identity creates the invitation on the auth plane (its own `invitation.created` audit), then the person stores its
 *   id and expiry under the lens (`hr.invite_created { personId, refreshed }`). Never inside an approval.
 * - `POST /hr/people/:id/invite/email`: the server emails the pending invitation's link to the invitation's own address
 *   only (409 `mailer_unavailable` without SMTP, 409 `not_pending` without a pending invitation); the body is never
 *   logged; audited `hr.invite_emailed { personId }`.
 *
 * Invite and Email it are limited to 5 a minute per user each (T-07.21-12-04).
 */

/** Invitations (Invite and Resend) a user may send in a minute. */
export const HR_INVITES_PER_MINUTE = 5;
/** Invitation emails a user may send in a minute. */
export const HR_INVITE_EMAILS_PER_MINUTE = 5;

const refused = (status: number, code: string, message: string) => new HttpError(status, code, message);
const alreadyLinked = () =>
  refused(409, "already_linked", "This person is already linked to a workspace account");
const invitationTaken = () =>
  refused(409, "invitation_taken", "Another person already has the invitation for that email");

/** No line breaks or control characters in a mail header or a plain line (an organization's name). */
const oneLine = (s: string) =>
  Array.from(s, (c) => (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f ? " " : c))
    .join("")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, 120);

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** The invitation email: plain words, the link and its expiry day (PD-05: sent to the invitation's address only). */
export function inviteEmail(p: { organization: string; link: string; expiresOn: string }): {
  subject: string;
  text: string;
  html: string;
} {
  const org = oneLine(p.organization) || "your workspace";
  const text =
    `Hello,\n\n${org} invited you to join its workspace.\n\n` +
    `Open this link to create your account:\n${p.link}\n\n` +
    `The invitation expires on ${p.expiresOn}. If you did not expect it, you can ignore this email.\n`;
  const html =
    `<p>Hello,</p><p>${escapeHtml(org)} invited you to join its workspace.</p>` +
    `<p><a href="${escapeHtml(p.link)}">Create your account</a></p>` +
    `<p>The invitation expires on ${escapeHtml(p.expiresOn)}. If you did not expect it, you can ignore this email.</p>`;
  return { subject: `You're invited to ${org}`, text, html };
}

type Invitations = Pick<
  InvitationService,
  "createInvitation" | "findPending" | "getInvitation" | "revokeInvitation"
>;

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
  // Checked after requireUser, so the key is the user.
  const inviteLimit = app.rateLimit({
    max: HR_INVITES_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-invite:${req.auth?.userId ?? req.ip}`,
  });
  const emailLimit = app.rateLimit({
    max: HR_INVITE_EMAILS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `hr-invite-email:${req.auth?.userId ?? req.ip}`,
  });

  /** A person who may be invited: no account yet and not gone (the HR lens decides visibility: 404 otherwise). */
  const invitablePerson = async (req: FastifyRequest, personId: string): Promise<PersonRow> => {
    const person = await asManager(req, (tx) => requirePerson(tx, personId));
    if (person.userId !== null) throw alreadyLinked();
    if (person.status === "left") throw refused(409, "inactive", "This person has left");
    return person;
  };

  /** D-43, PD-03: `already_member` recorded on the person (the manager links the member with Edit). */
  const recordAlreadyMember = (req: FastifyRequest, personId: string) =>
    asManager(req, async (tx) => {
      const [row] = await tx
        .update(hrPeople)
        .set({ inviteIssue: "already_member" })
        .where(and(eq(hrPeople.id, personId), isNull(hrPeople.userId)))
        .returning({ id: hrPeople.id });
      if (!row) return;
      await core.audit.record(tx, {
        action: "hr.invite_unavailable",
        resourceType: "hr_person",
        resourceId: row.id,
        result: "error",
        metadata: { personId: row.id, code: "already_member" },
      });
    });

  app.post(
    "/hr/people/:id/invite",
    {
      ...user,
      preHandler: inviteLimit,
      schema: { tags, params: IdParams, body: HrInviteRequest, response: { 200: HrOnboardingView } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const auth = authOf(req);
      const person = await invitablePerson(req, req.params.id);
      const live = person.invitationId
        ? await liveInvitation(deps.invitations, auth, person.invitationId)
        : null;
      const { state } = invitationStateOf(person, person.invitationId ? live : undefined);
      let email: string;
      if (req.body.email) {
        if (state === "pending" || state === "accepted") {
          throw refused(409, "already_invited", "This person already has an invitation. Resend it instead.");
        }
        email = req.body.email;
      } else {
        // Resend: the stored invitation's own address (identity refreshes it in place: same id, later expiry).
        if (state === "accepted")
          throw refused(409, "already_invited", "This invitation was already accepted");
        if (!live || (state !== "pending" && state !== "expired")) {
          throw refused(400, "email_required", "Type their email to send an invitation");
        }
        email = live.email;
      }
      // PD-03: the same question the hire's invite step asks, for the caller.
      if (!(await mayInvite({ core, perms, invitations: deps.invitations }, auth, email))) {
        throw refused(403, "not_allowed", "You can't send workspace invitations");
      }
      // Code review WR-07: another person's pending invitation for this address is refused before identity refreshes
      // it in place (its inviter and expiry would change for a person this request cannot store it on).
      const pending = await deps.invitations.findPending(auth, email);
      if (
        pending &&
        !sameId(pending.id, person.invitationId) &&
        (await asManager(req, (tx) => heldByAnother(tx, pending.id, person.id)))
      ) {
        throw invitationTaken();
      }
      let invitation: Invitation;
      try {
        invitation = await deps.invitations.createInvitation(auth, { email, role: "standard" });
      } catch (err) {
        // Identity's own conflict code, never its message text.
        if (err instanceof HttpError && err.code === "already_member") {
          await recordAlreadyMember(req, person.id);
          throw refused(409, "already_member", "That email already has an account here. Link it with Edit.");
        }
        throw err;
      }
      // WR-07: a new invitation (not a refresh of one that existed) that cannot be stored on the person is revoked.
      const fresh = !pending || !sameId(pending.id, invitation.id);
      try {
        await asManager(req, async (tx) => {
          // The person locked and still as read: two managers inviting at once store one invitation (WR-07).
          const lock = await lockForInvite(tx, person);
          if (lock === "linked") throw alreadyLinked();
          if (lock === "changed") {
            throw refused(409, "invite_changed", "Someone else just invited this person. Reload the page.");
          }
          let stored: { id: string }[];
          try {
            stored = await tx
              .update(hrPeople)
              .set({
                invitationId: invitation.id,
                invitedAt: sql`now()`,
                inviteExpiresAt: invitation.expiresAt,
                inviteIssue: null,
              })
              .where(and(eq(hrPeople.id, person.id), isNull(hrPeople.userId)))
              .returning({ id: hrPeople.id });
          } catch (err) {
            // Another person already holds this invitation (two people, one address).
            if (uniqueViolationOn(err) === "hr_people_invitation_uq") throw invitationTaken();
            throw err;
          }
          if (stored.length === 0) throw alreadyLinked();
          await core.audit.record(tx, {
            action: "hr.invite_created",
            resourceType: "hr_person",
            resourceId: person.id,
            metadata: { personId: person.id, refreshed: sameId(person.invitationId, invitation.id) },
          });
        });
      } catch (err) {
        if (fresh) await revokeUnheld(deps.invitations, auth, invitation.id);
        throw err;
      }
      return readView(req, person.id);
    },
  );

  app.post(
    "/hr/people/:id/invite/email",
    { ...user, preHandler: emailLimit, schema: { tags, params: IdParams, response: { 200: Ok } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const auth = authOf(req);
      const { person, zone } = await asManager(req, async (tx) => ({
        person: await requirePerson(tx, req.params.id),
        zone: (await readHrSettingsRow(tx))?.timeZone ?? "UTC",
      }));
      if (person.userId !== null) throw alreadyLinked();
      const mailer = createMailer(core.env);
      if (!mailer) throw refused(409, "mailer_unavailable", "Email is not set up on this server");
      const live = person.invitationId
        ? await liveInvitation(deps.invitations, auth, person.invitationId)
        : null;
      if (!live || invitationStateOf(person, live).state !== "pending") {
        throw refused(409, "not_pending", "There is no pending invitation to email");
      }
      const organization = (await core.identity.organizationName(auth.organizationId)) ?? "";
      const message = inviteEmail({
        organization,
        link: live.link,
        expiresOn: localDay(live.expiresAt, zone),
      });
      try {
        // Only to the invitation's own address (T-07.21-12-02); the body (a bearer link) is never logged.
        await mailer.send({ to: live.email, ...message });
      } catch {
        throw refused(502, "mail_failed", "The email could not be sent. Copy the link instead.");
      }
      await asManager(req, (tx) =>
        core.audit.record(tx, {
          action: "hr.invite_emailed",
          resourceType: "hr_person",
          resourceId: person.id,
          metadata: { personId: person.id },
        }),
      );
      return { ok: true as const };
    },
  );
}

const iso = (t: string | Date) => new Date(t).toISOString();
