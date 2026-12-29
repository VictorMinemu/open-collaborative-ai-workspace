import { z } from "zod";
import { PersonalAgentsSummary } from "./agent-chats";
import { MyAppearance } from "./appearance";
import { AutomationTimeZone } from "./automations";
import { ClientKind, Id, IsoDateTime, OrgRole } from "./common";
import { Permission } from "./permissions";

export const Password = z.string().min(12, "Use at least 12 characters").max(256);
export const Email = z.email().max(320);
export const DisplayName = z.string().trim().min(1).max(80);

export const SetupStatusResponse = z.object({ setupComplete: z.boolean() });
export type SetupStatusResponse = z.infer<typeof SetupStatusResponse>;

export const SetupRequest = z.object({
  token: z.string().min(16).max(512),
  name: DisplayName,
  email: Email,
  password: Password,
  orgName: z.string().trim().min(2).max(80),
});
export type SetupRequest = z.infer<typeof SetupRequest>;

export const CurrentUser = z.object({
  id: Id,
  name: z.string(),
  email: z.string(),
  image: z.string().nullable(),
});
export type CurrentUser = z.infer<typeof CurrentUser>;

export const CurrentOrg = z.object({
  id: Id,
  name: z.string(),
  slug: z.string(),
  role: OrgRole,
});
export type CurrentOrg = z.infer<typeof CurrentOrg>;

/** Phase 35 (D-11): how the person left the guided tour; either way it never opens again by itself. */
export const TourState = z.enum(["done", "skipped"]);
export type TourState = z.infer<typeof TourState>;

/** Phase 35 (D-11): the tour state on the person's own preferences row in this organization, and when it was set. */
export const PersonTour = z.strictObject({ state: TourState, at: IsoDateTime });
export type PersonTour = z.infer<typeof PersonTour>;

export const MeResponse = z.object({
  user: CurrentUser,
  organization: CurrentOrg,
  sessionId: z.string(),
  /**
   * 07.23 (R1): the caller's personal agents in one line, so the Agent navigation entry never flashes in or out and
   * shows its unread badge. Absent from older servers.
   */
  personalAgents: PersonalAgentsSummary.optional(),
  /**
   * 07.24 (D-18, D-32): the person's IANA zone, the default for every schedule, reminder, snooze and digest; null until
   * the web sets it from the browser on first use. Absent from older servers.
   */
  timeZone: AutomationTimeZone.nullable().optional(),
  /**
   * Phase 35 (D-11): the guided tour's per-person state; null until the person finishes or skips it. Absent from older
   * servers.
   */
  tour: PersonTour.nullable().optional(),
  /** ADR-0163: how the app looks for this person, and their company's defaults. Absent from older servers. */
  appearance: MyAppearance.optional(),
});
export type MeResponse = z.infer<typeof MeResponse>;

/** `PUT /me/time-zone` (07.24, D-32): one known IANA zone (400 `invalid_time_zone` otherwise). */
export const TimeZoneUpdate = z.strictObject({ timeZone: AutomationTimeZone });
export type TimeZoneUpdate = z.infer<typeof TimeZoneUpdate>;

/** `PUT /me/tour` (Phase 35, D-11): the tour's end state (400 `invalid_tour_state` otherwise). */
export const TourUpdate = z.strictObject({ state: TourState });
export type TourUpdate = z.infer<typeof TourUpdate>;

export const SetupResponse = MeResponse;
export type SetupResponse = MeResponse;

export const InvitationStatus = z.enum(["pending", "accepted", "rejected", "canceled"]);
export type InvitationStatus = z.infer<typeof InvitationStatus>;

export const CreateInvitationRequest = z.object({
  email: Email,
  role: OrgRole.default("developer"),
  /** 07.22 D-14: the person joins this unit as a member on acceptance, if the inviter may still staff it. */
  unitId: Id.optional(),
});
export type CreateInvitationRequest = z.infer<typeof CreateInvitationRequest>;

export const Invitation = z.object({
  id: Id,
  email: z.string(),
  role: OrgRole,
  status: InvitationStatus,
  expiresAt: IsoDateTime,
  createdAt: IsoDateTime.optional(),
  /** Copyable link to share out of band (SMTP is optional). */
  link: z.string(),
  /** Who sent it (null when the inviter's account is gone). */
  inviterId: Id.nullable(),
  /** What the viewer may do with this invitation (02-07 fills it; the web shows Revoke only when allowed). */
  viewerCan: z.array(Permission).optional(),
  /** 07.22 D-14: the unit the person joins on acceptance (null or absent = none). */
  unit: z.object({ id: Id, name: z.string() }).nullable().optional(),
});
export type Invitation = z.infer<typeof Invitation>;

export const InvitationList = z.object({ invitations: z.array(Invitation) });
export type InvitationList = z.infer<typeof InvitationList>;

/** Public, minimal view of an invitation shown on /invite/[id] before signup. */
export const PublicInvitation = z.object({
  id: Id,
  email: z.string(),
  organizationName: z.string(),
  inviterName: z.string().nullable(),
  role: OrgRole,
  status: InvitationStatus,
  expired: z.boolean(),
});
export type PublicInvitation = z.infer<typeof PublicInvitation>;

export const AcceptInvitationRequest = z.object({
  name: DisplayName,
  password: Password,
});
export type AcceptInvitationRequest = z.infer<typeof AcceptInvitationRequest>;

export const SignInRequest = z.object({ email: Email, password: z.string().min(1).max(256) });
export type SignInRequest = z.infer<typeof SignInRequest>;

// ---------------------------------------------------------------- sessions (AUTH-05)

/** One of the caller's sessions. Never carries the session secret (Pitfall 9). */
export const SessionInfo = z.object({
  id: Id,
  clientKind: ClientKind,
  /** Such as "Chrome on macOS" or "Desktop app on macOS". */
  clientLabel: z.string().nullable(),
  ipAddress: z.string().nullable(),
  createdAt: IsoDateTime,
  lastActiveAt: IsoDateTime,
  /** The session making this request ("This device"). */
  current: z.boolean(),
});
export type SessionInfo = z.infer<typeof SessionInfo>;

export const SessionList = z.object({ sessions: z.array(SessionInfo) });
export type SessionList = z.infer<typeof SessionList>;

// ---------------------------------------------------------------- passwords (AUTH-04)

/** What the login page offers: self-service reset e-mail only when SMTP is configured. */
export const AuthCapabilities = z.object({ passwordResetEmail: z.boolean() });
export type AuthCapabilities = z.infer<typeof AuthCapabilities>;

export const RequestPasswordResetRequest = z.object({ email: Email });
export type RequestPasswordResetRequest = z.infer<typeof RequestPasswordResetRequest>;

export const ResetPasswordRequest = z.object({
  token: z.string().min(16).max(512),
  newPassword: Password,
});
export type ResetPasswordRequest = z.infer<typeof ResetPasswordRequest>;

export const ChangePasswordRequest = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: Password,
  revokeOtherSessions: z.boolean().default(true),
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequest>;

/** Admin-issued reset link, shown once (copy dialog). */
export const PasswordResetLink = z.object({ link: z.string(), expiresAt: IsoDateTime });
export type PasswordResetLink = z.infer<typeof PasswordResetLink>;

// ---------------------------------------------------------------- profile (ORG-06)

/** Emoji sequences: pictographs, emoji components (skin tones, keycaps, flags), ZWJ and VS-16. */
const EMOJI_SEQUENCE = /^(?:[\p{Extended_Pictographic}\p{Emoji_Component}]|\u200D|\uFE0F)+$/u;
/** At least one pictograph or regional indicator, so digits, `#` and `*` alone are not an emoji. */
const EMOJI_BASE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/u;
const MAX_EMOJI_CODE_POINTS = 16;

export const EmojiString = z
  .string()
  .min(1)
  .refine((v) => [...v].length <= MAX_EMOJI_CODE_POINTS && EMOJI_SEQUENCE.test(v) && EMOJI_BASE.test(v), {
    message: "must be an emoji",
  });

/** https only: no http (mixed content, tracking over plain text), data:, javascript: or other schemes. */
export const HttpsUrl = z.url({ protocol: /^https$/ }).max(2048);

/** Avatar: an emoji or an https image URL (the model bot avatars already use). Upload waits for Phase 4. */
export const AvatarRef = z.union([HttpsUrl, EmojiString]);
export type AvatarRef = z.infer<typeof AvatarRef>;

export const StatusEmoji = EmojiString;
export type StatusEmoji = z.infer<typeof StatusEmoji>;

export const StatusText = z.string().trim().max(80);
export type StatusText = z.infer<typeof StatusText>;

export const Profile = z.object({
  userId: Id,
  displayName: z.string(),
  email: z.string(),
  avatarUrl: z.string().nullable(),
  statusEmoji: z.string().nullable(),
  statusText: z.string().nullable(),
  role: OrgRole,
});
export type Profile = z.infer<typeof Profile>;

/** Partial update; `null` clears avatar or status. At least one field must be present. */
export const UpdateProfileRequest = z
  .object({
    displayName: DisplayName.optional(),
    avatarUrl: AvatarRef.nullable().optional(),
    statusEmoji: StatusEmoji.nullable().optional(),
    statusText: StatusText.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "nothing to update" });
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequest>;

/** Minimal projections of Better Auth's existing first-party responses. Discard extra cookie metadata. */
export const MobileSession = z
  .object({
    user: CurrentUser.pick({ id: true }),
    session: z.object({ id: Id, userId: Id, expiresAt: IsoDateTime }),
  })
  .refine(({ user, session }) => user.id === session.userId);
export const MobileAccess = z.object({
  token: z
    .string()
    .max(16384)
    .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u),
});
