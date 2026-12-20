import {
  type BrowserServerFrame,
  type BrowserSignInLoadFrame,
  type BrowserSignInStateFrame,
  WORK_BROWSER_AUDIT,
  type WorkBrowserRefusal,
} from "@ocw/contracts";
import {
  type Tx,
  workBrowserSignins,
  workBrowsers,
  workPrompts,
  workSessions,
  workZonePolicies,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import {
  assertCurrentDeviceAuthority,
  DeviceAuthorityLost,
  type DeviceRef,
  type SendResult,
  sendDeviceReply,
  type VerifiedDeviceSocket,
  withDeviceSocket,
} from "../device";
import type { PermissionService } from "../organization";
import { browserGrantFor } from "../work-session";
import { announceLease } from "./lease";
import { type OpenedSignIn, openWorkSignIn, siteKeyOfOrigin } from "./signins";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The statuses of the turn a session is running now (the device was handed it and has not finished it). */
const IN_FLIGHT = ["dispatched", "running"] as const;

/** What the API answers one `browser.signin.load`: nothing (not this device's session), a refusal, or the member. */
export type SignInLoadDecision =
  | { kind: "ignore" }
  | { kind: "refuse"; reason: WorkBrowserRefusal }
  | { kind: "member"; userId: string; siteKey: string };

/**
 * D-24, D-29, D-32, PD-16: whether a member's sign-in may load into the page of `frame.sessionId`, decided from the
 * API's own state in the device's tenant (no user), never from anything else the frame says. In order:
 *
 * 1. the session runs on the sending device; otherwise the frame is ignored (no answer, nothing changes,
 *    T-07.13-17-05);
 * 2. the frame names the session's in-flight prompt (`dispatched` / `running` in THIS session), else
 *    `signin_not_allowed`;
 * 3. a human session and a human turn (not started by a bot, not written by a bot), else `signin_not_allowed`;
 * 4. 07's `browserGrantFor` for the prompt's author: the organization's policy ∩ the device's opt-in ∩ its capability
 *    (`not_allowed` when off), the author may still prompt the session on that device (D-29, else
 *    `signin_not_allowed`), and the audience rule (`app.work_session_viewers` ⊆ { author, device owner }, D-32, else
 *    `signin_not_allowed`);
 *
 * The sign-in looked up is then the AUTHOR's own for the origin's site (owner-only RLS, `openWorkSignIn`): someone else's
 * sign-in can never be named.
 */
export async function decideSignInLoad(
  tx: Tx,
  perms: PermissionService,
  device: DeviceRef,
  frame: BrowserSignInLoadFrame,
): Promise<SignInLoadDecision> {
  const [session] = await tx
    .select({
      id: workSessions.id,
      folder: workSessions.folderPreparationId,
      deviceId: workSessions.deviceId,
      startedByAgentId: workSessions.startedByAgentId,
    })
    .from(workSessions)
    .where(eq(workSessions.id, frame.sessionId))
    .limit(1)
    .for("share");
  if (!session || session.folder || session.deviceId !== device.deviceId) return { kind: "ignore" };
  const refuse = (reason: WorkBrowserRefusal): SignInLoadDecision => ({ kind: "refuse", reason });

  if (!UUID.test(frame.promptId)) return refuse("signin_not_allowed");
  const [prompt] = await tx
    .select({ authorUserId: workPrompts.authorUserId, authorAgentId: workPrompts.authorAgentId })
    .from(workPrompts)
    .where(
      and(
        eq(workPrompts.id, frame.promptId),
        eq(workPrompts.workSessionId, session.id),
        inArray(workPrompts.status, [...IN_FLIGHT]),
      ),
    )
    .limit(1)
    .for("share");
  if (!prompt) return refuse("signin_not_allowed");
  if (session.startedByAgentId !== null || prompt.authorAgentId !== null) return refuse("signin_not_allowed");

  const grant = await browserGrantFor(tx, perms, {
    sessionId: session.id,
    askerId: prompt.authorUserId,
    askerIsBot: false,
  });
  if (!grant) return refuse("not_allowed");
  if (!grant.allowed) return refuse(grant.reason === "no_access" ? "signin_not_allowed" : "not_allowed");
  if (!grant.signinAllowed) return refuse("signin_not_allowed");

  const siteKey = siteKeyOfOrigin(frame.origin);
  if (!siteKey) return refuse("not_allowed");
  return { kind: "member", userId: prompt.authorUserId, siteKey };
}

/**
 * The `onSignInLoad` device handler (PD-16, P7): decides in the device's tenant, then — as the member, so the
 * owner-only policy is what lets the row be read — opens the sealed state, records it on the session's page
 * (`work_browsers.signin_id` / `signin_user_id`, which the live view's privacy gate and the browser approvals read),
 * marks it used and audits `work_browser.signin_loaded { origin }`, all in one transaction. The answer goes through
 * `reply`, which sends on the requesting socket only (never Redis, never the command queue).
 *
 * The state is held only by the reply frame: it is never assigned to anything that is logged, and every failure is
 * logged by its error name only.
 */
export function onSignInLoad(
  core: Core,
  perms: PermissionService,
  /** MD-02: this instance's live view learns of the load at once (the other instances through the announcement). */
  loaded: (organizationId: string, sessionId: string, userId: string) => void = () => {},
) {
  return async (
    device: VerifiedDeviceSocket,
    frame: BrowserSignInLoadFrame,
    reply: (frame: BrowserServerFrame) => SendResult,
  ): Promise<void> => {
    const answer = (result: BrowserSignInStateFrame["result"]) =>
      sendDeviceReply(core, device, () =>
        reply({ type: "browser.signin.state", requestId: frame.requestId, result }),
      );
    const failed = (err: unknown, step: string) => {
      core.log.warn(
        {
          deviceId: device.deviceId,
          sessionId: frame.sessionId,
          step,
          error: (err as Error | undefined)?.name,
        },
        "work browser sign-in load failed",
      );
    };

    let decision: SignInLoadDecision;
    try {
      decision = await withDeviceSocket(core, device, null, (tx) =>
        decideSignInLoad(tx, perms, device, frame),
      );
    } catch (err) {
      if (err instanceof DeviceAuthorityLost) throw err;
      failed(err, "decide");
      await answer({ ok: false, reason: "not_allowed" });
      return;
    }
    if (decision.kind === "ignore") return;
    if (decision.kind === "refuse") {
      await answer({ ok: false, reason: decision.reason });
      return;
    }

    const member = decision;
    // A valid device can still lose this prompt or the member's browser grant.
    const stillAllowed = async (tx: Tx) => {
      const current = await decideSignInLoad(tx, perms, device, frame);
      return (
        current.kind === "member" && current.userId === member.userId && current.siteKey === member.siteKey
      );
    };
    // Read the grant after the blocking row locks. A policy change that
    // committed while waiting must win before either use or delivery.
    const allowedAfterWait = async (tx: Tx) => {
      await tx
        .select({ organizationId: workZonePolicies.organizationId })
        .from(workZonePolicies)
        .where(eq(workZonePolicies.organizationId, device.organizationId))
        .for("share");
      if (!(await stillAllowed(tx))) return false;
      await assertCurrentDeviceAuthority(tx, device);
      return true;
    };
    let opened: (OpenedSignIn & { revision: string; pageRevision: string }) | "expired" | "refused" | null;
    try {
      opened = await withDeviceSocket(core, device, member.userId, async (tx) => {
        if (!(await stillAllowed(tx))) return "refused" as const;
        const [saved] = await tx
          .select({ id: workBrowserSignins.id })
          .from(workBrowserSignins)
          .where(
            and(eq(workBrowserSignins.userId, member.userId), eq(workBrowserSignins.siteKey, member.siteKey)),
          )
          .for("update");
        if (!(await allowedAfterWait(tx))) return "refused" as const;
        if (!saved) return null;
        const found = await openWorkSignIn(tx, core, { userId: member.userId, siteKey: member.siteKey });
        if (!found || found === "expired") return found;
        await assertCurrentDeviceAuthority(tx, device);
        const [credential] = await tx
          .select({ revision: sql<string>`xmin::text` })
          .from(workBrowserSignins)
          .where(eq(workBrowserSignins.id, found.signinId));
        if (!credential) return "refused" as const;
        const pageRevision = await recordLoaded(tx, device, frame, found.signinId, member.userId);
        // A conflicting page update can outlive the original approval. Throw
        // so the usage stamp and page change roll back with this transaction.
        await assertCurrentDeviceAuthority(tx, device);
        if (Date.parse(found.expiresAt) <= Date.now() || !(await stillAllowed(tx))) {
          throw new Error("Browser sign-in is no longer available");
        }
        await core.audit.record(tx, {
          action: WORK_BROWSER_AUDIT.signin_loaded,
          actorKind: "device",
          actorId: device.deviceId,
          deviceId: device.deviceId,
          sessionId: frame.sessionId,
          userId: member.userId,
          resourceType: "work_browser_signin",
          resourceId: found.signinId,
          metadata: { origin: frame.origin },
        });
        return { ...found, revision: credential.revision, pageRevision };
      });
    } catch (err) {
      if (err instanceof DeviceAuthorityLost) throw err;
      failed(err, "open");
      await answer({ ok: false, reason: "not_allowed" });
      return;
    }
    if (opened === "refused") {
      await answer({ ok: false, reason: "not_allowed" });
      return;
    }
    if (opened === null) {
      await answer({ ok: false, reason: "no_context" });
      return;
    }
    if (opened === "expired") {
      await answer({ ok: false, reason: "signin_expired" });
      return;
    }
    // MD-02 (D-27): the page is private for everyone but the member BEFORE the device has the state: this instance's
    // viewers at once, every other instance on the announcement (ids only; the 1 s poll stays the backstop).
    loaded(device.organizationId, frame.sessionId, member.userId);
    await announceLease(core.bus, device.organizationId, frame.sessionId);
    let sent: SendResult | "invalid";
    try {
      // The announcement is asynchronous. The credential, browser, prompt
      // and original socket must still agree at the instant of disclosure.
      sent = await core.db.withTenant(
        { organizationId: device.organizationId, userId: member.userId },
        async (tx) => {
          await assertCurrentDeviceAuthority(tx, device);
          if (!(await stillAllowed(tx))) return "closed" as const;
          const [credential] = await tx
            .select({ id: workBrowserSignins.id })
            .from(workBrowserSignins)
            .where(
              and(
                eq(workBrowserSignins.id, opened.signinId),
                eq(workBrowserSignins.userId, member.userId),
                eq(workBrowserSignins.siteKey, member.siteKey),
                sql`xmin::text=${opened.revision}`,
              ),
            )
            .for("share");
          if (!credential) return "closed" as const;
          const [page] = await tx
            .select({ id: workBrowsers.workSessionId })
            .from(workBrowsers)
            .where(
              and(
                eq(workBrowsers.workSessionId, frame.sessionId),
                eq(workBrowsers.signinId, opened.signinId),
                eq(workBrowsers.signinUserId, member.userId),
                sql`xmin::text=${opened.pageRevision}`,
              ),
            )
            .for("share");
          if (!page || !(await allowedAfterWait(tx))) return "closed" as const;
          if (Date.parse(opened.expiresAt) <= Date.now()) return "closed" as const;
          return reply({
            type: "browser.signin.state",
            requestId: frame.requestId,
            result: { ok: true, signinId: opened.signinId, state: opened.state, expiresAt: opened.expiresAt },
          });
        },
      );
    } catch (err) {
      if (err instanceof DeviceAuthorityLost) throw err;
      failed(err, "reply");
      sent = "invalid";
    }
    if (sent === "sent") return;
    // Not sent (the frame did not validate or did not fit, or the socket closed meanwhile, MD-01): no device holds the
    // state, so nothing stays recorded as loaded, and every live view reads the page again.
    if (sent === "closed") failed(new Error("socket closed"), "reply");
    await clearLoaded(core, device, frame.sessionId, opened.signinId, opened.pageRevision).catch(() => {});
    await announceLease(core.bus, device.organizationId, frame.sessionId);
    if (sent !== "closed") await answer({ ok: false, reason: "too_large" });
  };
}

/**
 * The page of the session now has the member's sign-in: its row records which one and whose (a row is created when the
 * load comes before the page's `opened` event).
 */
async function recordLoaded(
  tx: Tx,
  device: DeviceRef,
  frame: BrowserSignInLoadFrame,
  signinId: string,
  userId: string,
): Promise<string> {
  const [written] = await tx
    .insert(workBrowsers)
    .values({
      workSessionId: frame.sessionId,
      organizationId: device.organizationId,
      state: "open",
      origin: frame.origin,
      signinId,
      signinUserId: userId,
    })
    .onConflictDoUpdate({
      target: workBrowsers.workSessionId,
      set: { signinId, signinUserId: userId, updatedAt: sql`now()` },
    })
    .returning({ revision: sql<string>`xmin::text` });
  if (!written) throw new Error("Missing private browser lease");
  return written.revision;
}

/** Undo of `recordLoaded` when the answer could not be sent (user-less: the page row is the session's, not the member's). */
async function clearLoaded(
  core: Core,
  device: VerifiedDeviceSocket,
  sessionId: string,
  signinId: string,
  pageRevision: string,
): Promise<void> {
  await withDeviceSocket(core, device, null, (tx) =>
    tx
      .update(workBrowsers)
      .set({ signinId: null, signinUserId: null, updatedAt: sql`now()` })
      .where(
        and(
          eq(workBrowsers.workSessionId, sessionId),
          eq(workBrowsers.signinId, signinId),
          sql`xmin::text=${pageRevision}`,
        ),
      ),
  );
}
