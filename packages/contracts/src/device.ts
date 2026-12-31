import { z } from "zod";
import { AccountPoolPreview } from "./account-pool";
import { Id, IsoDateTime } from "./common";
import { DeviceGrantStartResponse, NewDeviceGrantRequest } from "./device-pairing";
import { Permission } from "./permissions";
import { DeviceRuntimeCompatibility, DeviceRuntimeMaintenance } from "./runtime-maintenance";
import { PermissionMode, RuntimeId, WorkSessionStatus } from "./session-events";
import { RepoTeamProject } from "./work-projects";

export { DevicePlatform } from "./device-pairing";
/**
 * How the daemon runs (07.16, D-03, PD-18): `service` = a headless daemon run by systemd or launchd (ADR-0033);
 * `desktop` = supervised by the desktop app. Reported by the device only (`DeviceInfo.host` on the Device Link hello);
 * no server or web route sets it. Lives here, not in `device-link.ts`, because `device-link.ts` imports this module.
 */
export const DeviceHostKind = z.enum(["desktop", "service"]);
export type DeviceHostKind = z.infer<typeof DeviceHostKind>;

export const DeviceStatus = z.enum(["online", "offline"]);
export type DeviceStatus = z.infer<typeof DeviceStatus>;

/**
 * 07.13.1.1.4 (D-02, ADR-0051): the steer version a daemon announces per runtime in `hello.runtimes[].steer` (and every
 * `runtime.maintenance` snapshot's `runtimeInfo`). The API steers a queued prompt into a running turn only on a device
 * whose entry for the session's runtime carries it, so an older daemon never receives `delivery: "steer"`. Lives here,
 * not in `device-link.ts`, because `device-link.ts` imports this module (the `DeviceHostKind` precedent).
 */
export const DEVICE_STEER_VERSION = 1;

/** Only effective, serializable features. Account handling and version predicates stay on the host. */
export const RuntimeCapabilities = z.strictObject({
  supportsSteer: z.boolean(),
  supportsResume: z.boolean(),
  supportsPermissionModes: z
    .array(PermissionMode)
    .max(PermissionMode.options.length)
    .refine((modes) => new Set(modes).size === modes.length),
  supportsImages: z.boolean(),
});
export type RuntimeCapabilities = z.infer<typeof RuntimeCapabilities>;

export const CODEX_SANDBOX_UNAVAILABLE_MESSAGE = "The Codex sandbox is unavailable on this device.";
/** ADR-0203: the runtime dropped a turn's message unread. The session offers to send it again. */
export const MESSAGE_SKIPPED_MESSAGE =
  "The agent skipped this message without reading it, so nothing ran. Try it again.";
/** A normal Stop ends the turn's own work and nothing else. This is said when more had to be ended. */
export const BACKGROUND_ENDED_MESSAGE =
  "The agent did not stop cleanly, so its whole process was closed. Anything it had left running in the background ended too.";
/** ADR-0205: said once, when a session starts again and its earlier process had outlived the runtime. */
export const OLD_CLI_CLOSED_MESSAGE =
  "The runtime on this computer had stopped, so the agent’s earlier process was closed. Anything it had left running in the background ended too.";
/** Nothing new is sent to this session until it is certain that nothing of the stopped turn runs. */
export const STOP_UNPROVEN_MESSAGE =
  "Something this turn started may still be running, so the session is waiting for it to end. Close Tandem and open it again on that computer, or restart its service if it is a server.";
export const WINDOWS_WRITER_UNAVAILABLE_MESSAGE =
  "To prevent conflicting edits, Windows devices can’t host sessions yet. Choose a Mac or Linux device.";

export const RuntimeInfo = z
  .object({
    id: RuntimeId,
    installed: z.boolean(),
    version: z.string().nullable(),
    /** Logged in with the user's own subscription (Claude Pro/Max, ChatGPT). */
    loggedIn: z.boolean(),
    /** No diagnostics, account information or device paths. An absent reason preserves legacy discovery. */
    unavailable: z.literal("sandbox_unavailable").optional(),
    /** 07.13.1.1.4 (D-02): the adapter can steer a running turn; absent = it cannot, or an older daemon. */
    steer: z.literal(DEVICE_STEER_VERSION).optional(),
    capabilities: RuntimeCapabilities.optional(),
  })
  .refine(
    (info) =>
      !info.capabilities ||
      (info.installed && info.capabilities.supportsSteer === (info.steer === DEVICE_STEER_VERSION)),
    "An installed runtime must report consistent steering support",
  )
  .refine(
    (info) =>
      !info.unavailable ||
      (info.id === "codex" &&
        info.installed &&
        !info.steer &&
        (!info.capabilities ||
          (!info.capabilities.supportsResume &&
            !info.capabilities.supportsImages &&
            info.capabilities.supportsPermissionModes.length === 0))),
    "An unavailable Codex sandbox cannot advertise execution capabilities",
  );
export type RuntimeInfo = z.infer<typeof RuntimeInfo>;

/** Who a device is shared with (P-06): a member or an org unit (stable ids, principle 11). */
export const DeviceGrantPrincipalKind = z.enum(["user", "unit"]);
export type DeviceGrantPrincipalKind = z.infer<typeof DeviceGrantPrincipalKind>;

export const DeviceGrant = z.object({
  principalKind: DeviceGrantPrincipalKind,
  principalId: Id,
  principalName: z.string().nullable(),
  /** Highest permission mode this principal may use on the device (up to fullAccess with the opt-in). */
  maxMode: PermissionMode,
  createdAt: IsoDateTime,
});
export type DeviceGrant = z.infer<typeof DeviceGrant>;

/**
 * 07.22 (R1): whether members can create project folders on this device. `supported` = its runtime announces project
 * creation, `rootConfigured` = a managed projects root is set up on it (never which one: no path, principle 7),
 * `enabled` = the per-device switch stored by the API, `clone` = it can copy from Git.
 */
export const DeviceProjectCreate = z.object({
  supported: z.boolean(),
  rootConfigured: z.boolean(),
  enabled: z.boolean(),
  clone: z.boolean(),
});
export type DeviceProjectCreate = z.infer<typeof DeviceProjectCreate>;

const deviceFields = z.object({
  scratchEnabled: z.boolean().optional(),
  scratchCount: z.number().int().min(0).optional(),
  supportsScratch: z.boolean().optional(),
  id: Id,
  ownerUserId: Id,
  ownerName: z.string().nullable(),
  name: z.string(),
  platform: z.string(),
  status: DeviceStatus,
  /** The owner lets other members of the organization start sessions on this device. */
  shared: z.boolean(),
  /** The device owner enabled full access on the device itself (reported by the daemon only, ADR-0012). */
  fullAccessOptIn: z.boolean(),
  /**
   * 07.16 (D-03, PD-18): how the daemon runs (`service` = headless systemd/launchd, `desktop` = desktop app); reported by
   * the daemon only. null = not reported yet (older daemons); absent on older payloads.
   */
  hostKind: DeviceHostKind.nullable().optional(),
  /**
   * 07.16 (D-19): the device owner marked it an isolated server (reported by the daemon only; the API honours it only
   * for `service` hosts). Absent = false.
   */
  isolatedServer: z.boolean().optional(),
  /** Cap for everyone when `shared` (and the floor for unlisted controllers, P-07). */
  shareMaxMode: PermissionMode,
  /** The caller's cap on this device (Plan 05 fills it). */
  viewerMaxMode: PermissionMode.nullable().optional(),
  /** Explicit grants; owner / admin only (Plan 05 fills it). */
  grants: z.array(DeviceGrant).optional(),
  lastSeenAt: IsoDateTime.nullable(),
  runtimes: z.array(RuntimeInfo),
  daemonVersion: z.string().nullable(),
  projectCount: z.number().int().nonnegative(),
  /** GET /devices only. Both fields describe this viewer's readable sessions, never the host's total. */
  activeSessions: z.array(z.strictObject({ id: Id, status: WorkSessionStatus })).optional(),
  activeSessionCount: z.number().int().nonnegative().optional(),
  revokedAt: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
  /** Permissions the caller holds on this resource, decided by the API resolver (UI gating only). */
  viewerCan: z.array(Permission).optional(),
  /** ADR-0127: only some folders of this device are shared with the caller, never the device itself. */
  projectsOnly: z.literal(true).optional(),
  /**
   * Phase 07.11: runtime versions, install method, update state; the device owner and admins only (`device.maintain`,
   * D-06, D-11); filled by the API from the device's own reports. Absent for everyone else and for older payloads.
   */
  runtimeMaintenance: DeviceRuntimeMaintenance.optional(),
  /**
   * Phase 07.11: per runtime, what the Control Plane's manifest says about the installed version; everyone who sees
   * the device (D-04).
   */
  runtimeCompatibility: DeviceRuntimeCompatibility.optional(),
  /**
   * 07.22 (R1): project folder creation on this device; null = the runtime is older than 07.22; absent = an older API.
   * Never a path, only whether a root is set up.
   */
  projectCreate: DeviceProjectCreate.nullable().optional(),
  /**
   * 07.18.1 (D-12): where each runtime on this device gets its account, the one server answer every device surface
   * reads (source, strategy and a ready count; never a label, id or credential). Absent on older payloads.
   */
  accountSources: AccountPoolPreview.optional(),
  /** 07.18.1 (D-02): the device's app announced `hello.modelProxy`. Absent on older payloads (= false). */
  modelProxy: z.boolean().optional(),
});
export const Device = deviceFields.refine(
  (device) => device.activeSessionCount === device.activeSessions?.length,
  "Inconsistent visible session count",
);
export type Device = z.infer<typeof Device>;

/** `POST /api/v1/devices/token`: a 10-minute device JWT exchanged for the long-lived device token (D-03). */
export const DeviceAccessToken = z.object({ token: z.string(), expiresAt: IsoDateTime });
export type DeviceAccessToken = z.infer<typeof DeviceAccessToken>;

export const DeviceList = z.object({ devices: z.array(Device) });
export type DeviceList = z.infer<typeof DeviceList>;

export const UpdateDeviceRequest = z.object({
  scratchEnabled: z.boolean().optional(),
  name: z.string().trim().min(1).max(80).optional(),
  shared: z.boolean().optional(),
  shareMaxMode: PermissionMode.optional(),
  /**
   * 07.22 (R1): let members create project folders on this device. Decided by the API (the owner's `device.update` or
   * `work_zone.manage`) and audited.
   */
  projectCreateEnabled: z.boolean().optional(),
});
export type UpdateDeviceRequest = z.infer<typeof UpdateDeviceRequest>;

/** `PUT /api/v1/devices/:id/grants/:kind/:principalId`. */
export const PutDeviceGrantRequest = z.object({ maxMode: PermissionMode });
export type PutDeviceGrantRequest = z.infer<typeof PutDeviceGrantRequest>;

export const DeviceGrantParams = z.object({ id: Id, kind: DeviceGrantPrincipalKind, principalId: Id });
export type DeviceGrantParams = z.infer<typeof DeviceGrantParams>;

export const DeviceGrantList = z.object({ grants: z.array(DeviceGrant) });
export type DeviceGrantList = z.infer<typeof DeviceGrantList>;

/**
 * ADR-0127: `GET /api/v1/projects/:projectId/grants` and `PUT` / `DELETE …/:kind/:principalId`. One folder of the
 * caller's own device shared with a person or a unit, capped at a mode; the rest of the device stays closed.
 */
export const ProjectGrantListParams = z.object({ projectId: Id });
export const ProjectGrantParams = ProjectGrantListParams.extend({
  kind: DeviceGrantPrincipalKind,
  principalId: Id,
});
export type ProjectGrantParams = z.infer<typeof ProjectGrantParams>;
export const ProjectGrant = DeviceGrant;
export const ProjectGrantList = z.object({ grants: z.array(ProjectGrant) });
export type ProjectGrantList = z.infer<typeof ProjectGrantList>;

export const CreateEnrollmentResponse = z.object({
  /** Short human-typeable pairing code (`XXXX-XXXX`), valid 10 minutes, single use. */
  code: z.string(),
  expiresAt: IsoDateTime,
});
export type CreateEnrollmentResponse = z.infer<typeof CreateEnrollmentResponse>;

/** A code issued by a signed-in owner. The separate display code uses the RFC pairing alphabet. */
export const TypedEnrollmentCode = z
  .string()
  .trim()
  .regex(/^[a-z0-9]{4}[- ]?[a-z0-9]{4}$/iu);
export const EnrollDeviceRequest = NewDeviceGrantRequest.extend({ code: TypedEnrollmentCode });
export type EnrollDeviceRequest = z.infer<typeof EnrollDeviceRequest>;

/** The owner still has to review this key. Completion returns the bound ID through the shared grant API. */
export const EnrollDeviceResponse = DeviceGrantStartResponse;
export type EnrollDeviceResponse = z.infer<typeof EnrollDeviceResponse>;

/** A repository registered by a device. No absolute path ever (AGENTS principle 7). */
export const Project = z.object({
  kind: z.enum(["folder", "scratch"]).optional(),
  expiresAt: IsoDateTime.nullable().optional(),
  id: Id,
  deviceId: Id,
  deviceName: z.string(),
  deviceOnline: z.boolean(),
  name: z.string(),
  gitRemote: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  /** False once the device stopped announcing it (removed locally). */
  available: z.boolean(),
  createdAt: IsoDateTime,
  /**
   * Phase 07.9 (R5): the team project the repository is linked to and the default its new sessions take; null = a
   * personal repository. Optional so older payloads parse.
   */
  teamProject: RepoTeamProject.nullable().optional(),
  /**
   * Phase 07.9 (D-14): true when the repository is linked to a team project the caller cannot open. Only its device
   * owner lists it then, without the project (`teamProject` is null) and without a way to start a session on it
   * ("Linked to a project you can't open"). Absent = false.
   */
  teamProjectHidden: z.boolean().optional(),
  /**
   * Whether the device said the project folder is in a git repository (quick 261113-hu7). Absent = the device did not
   * say (older daemons). False: an isolated worktree cannot be used there.
   */
  git: z.boolean().optional(),
  /** ADR-0106: a personal project, private to its creator and the people it is shared with. */
  personal: z.boolean().optional(),
  /** ADR-0127: the owner of the device, on an unlinked folder of someone else's device. Absent on the caller's own. */
  sharedBy: z.object({ userId: Id, name: z.string().nullable() }).optional(),
  /** ADR-0127: how many people and teams the caller shares this folder of their own device with. */
  sharedWith: z.number().int().nonnegative().optional(),
});
export type Project = z.infer<typeof Project>;

export const SCRATCH_LIMITS = { perPerson: 5, perDevice: 200, defaultDays: 14, recapBytes: 8192 } as const;
export const ScratchBlock = z.object({
  devices: z.array(
    z.object({ id: Id, name: z.string(), online: z.boolean(), supported: z.boolean(), full: z.boolean() }),
  ),
  days: z.number().int().min(1).max(90),
  live: z.number().int().min(0),
  cap: z.number().int().positive(),
});
export type ScratchBlock = z.infer<typeof ScratchBlock>;
export const ProjectList = z.object({ projects: z.array(Project), scratch: ScratchBlock.optional() });
export type ProjectList = z.infer<typeof ProjectList>;
