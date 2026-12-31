import { z } from "zod";
import { IsoDateTime } from "./common";
import { RuntimeUpdatesLevel } from "./runtime-maintenance";
import { PermissionMode } from "./session-events";
import { EffortLevel } from "./session-settings";
import { WORK_PROJECT_LIMITS } from "./work-projects";
import { BOT_FILE_LIMITS } from "./work-session-files";
import { NamingRule } from "./work-session-tools";

/** 07.22 (D-06): the Git sites members may copy from when an organization has not chosen its own list. */
export const DEFAULT_CLONE_HOSTS = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"] as const;

const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A DNS name of two or more labels, optionally `*.` followed by two or more labels (never `*` or `*.com`). */
const CLONE_HOST_GRAMMAR = new RegExp(`^(?:\\*\\.)?(?:${DNS_LABEL}\\.)+${DNS_LABEL}$`);

/**
 * One Git site members may copy from (D-06): a host name (`github.com`) or `*.example.com` for its subdomains (never the
 * apex), trimmed and lowercased. No scheme, port, path, IP literal or `localhost`: a name whose last label is all digits
 * is refused, so no IPv4 form passes, and brackets or colons never match. This is the grammar only; the API re-checks
 * every entry with `@ocw/egress-policy` (private and platform names) before saving it.
 */
export const CloneHostEntry = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(253)
  .regex(CLONE_HOST_GRAMMAR, { message: "invalid_clone_host" })
  .refine(
    (host) => {
      const last = host.slice(host.lastIndexOf(".") + 1);
      return !/^\d+$/.test(last) && last !== "localhost";
    },
    { message: "invalid_clone_host" },
  );
export type CloneHostEntry = z.infer<typeof CloneHostEntry>;

/** A list of Git sites: at most `WORK_PROJECT_LIMITS.cloneHostsMax` (50), no entry twice (compared after normalisation). */
export const CloneHostList = z
  .array(CloneHostEntry)
  .max(WORK_PROJECT_LIMITS.cloneHostsMax)
  .refine((hosts) => new Set(hosts).size === hosts.length, { message: "duplicate_clone_host" });

/** ADR-0095. Both persistence modes require protected storage. */
export const ArtifactStorageMode = z.enum(["disabled", "enabled", "encrypted_only"]);
export type ArtifactStorageMode = z.infer<typeof ArtifactStorageMode>;
export const ArtifactRetentionDays = z.int().min(1).max(3650);
export const ArtifactPolicyRevision = z.int().min(1).max(2_147_483_647);
export const DEFAULT_ARTIFACT_POLICY = {
  artifactStorageMode: "disabled",
  artifactRetentionDays: 30,
  artifactPolicyRevision: 1,
} as const;

/**
 * Organization Work Zone policy (Phase 03.2, D-02, D-11; ADR-0012). One row per organization
 * (`app.work_zone_policies`); an absent row means `DEFAULT_WORK_ZONE_POLICY`. Its restriction always wins
 * (Org ∩ … ∩ Device): it caps every session setting a controller may pick and every turn's mode.
 */
export const WorkZonePolicy = z.object({
  /** Older servers omit these fields. An absent decision never authorizes storage. */
  artifactStorageMode: ArtifactStorageMode.optional(),
  artifactRetentionDays: ArtifactRetentionDays.optional(),
  artifactPolicyRevision: ArtifactPolicyRevision.optional(),
  /** A missing field belongs to an older server. Null explicitly disables automatic archiving. */
  completedArchiveDays: z.number().int().min(1).max(3650).nullable().optional(),
  scratchRetentionDays: z.number().int().min(1).max(90).optional(),
  /** ADR-0200: a turn cut by a restart goes on by itself. Absent = an older API. */
  continueAfterRestart: z.boolean().optional(),
  /** Modes controllers may pick; `fullAccess` is never listed here, it has its own switch. */
  allowedPermissionModes: z
    .array(PermissionMode.exclude(["fullAccess"]))
    .min(1)
    .max(4),
  /** ADR-0012: full access is denied by default. */
  allowFullAccess: z.boolean(),
  /** Per runtime; `[]` = every model the device reports. */
  allowedModels: z.object({
    "claude-code": z.array(z.string().max(200)).max(100),
    codex: z.array(z.string().max(200)).max(100),
  }),
  /** Per runtime; `null` = no cap. */
  maxEffort: z.object({ "claude-code": EffortLevel.nullable(), codex: EffortLevel.nullable() }),
  /** Fast mode is metered (D-11): off by default. */
  allowFastMode: z.boolean(),
  /**
   * Phase 07.11 (D-02): whether the organization's devices update their Claude Code / Codex CLIs on their own.
   * `automatic` by default; a device can only lower it (the effective level is the lower of the two). D-10: a device
   * that never received it behaves as `notify`.
   */
  runtimeUpdates: RuntimeUpdatesLevel,
  /**
   * 07.16 (D-15, PD-22): active bot-started Work Zone sessions in the organization at once; 0 = bots never start
   * sessions; absent = 10.
   */
  botSessionsMax: z.number().int().min(0).max(1000).optional(),
  /**
   * 07.17.1.1 (D-07, PD-11): "Largest file a bot moves", per file, for bot uploads into and downloads from their Work
   * Zone sessions. Absent = 25 MiB. Never above `OCW_ATTACHMENT_MAX_BYTES`, which only the API knows (it refuses a
   * higher value and reports the ceiling as `WorkZonePolicyView.serverFileMaxBytes`).
   */
  botFileMaxBytes: z
    .number()
    .int()
    .min(BOT_FILE_LIMITS.minMaxBytes)
    .max(BOT_FILE_LIMITS.ceilingMaxBytes)
    .optional(),
  /**
   * 07.13 D-10: whether Work Zone sessions may use a browser on their device. Effective only as org ∩ the device's local
   * opt-in ∩ its `browser` capability, decided per turn by the API. Absent = false.
   */
  allowBrowser: z.boolean().optional(),
  /**
   * ADR-0203: whether people may open terminals on their own computers. Effective only with the computer's local switch,
   * decided by the API and again on the device. Absent = false.
   */
  allowTerminals: z.boolean().optional(),
  /**
   * 07.13.1.1 (D-08, PD-16): the organization's session naming rule, followed by the automatic title generator and
   * shown to every session's agent with its rename tool (a project's rule comes after it). Untrusted wording data,
   * never logged or audited as text. null = none; absent = an older API.
   */
  sessionNamingRule: NamingRule.nullable().optional(),
  /**
   * 07.22 (D-06): the Git sites members may copy a new project from, edited by `work_zone.manage`. `[]` = copying is
   * off; absent = an older API (the defaults apply).
   */
  allowedCloneHosts: CloneHostList.optional(),
  /** null = no policy saved yet (the defaults apply). */
  updatedAt: IsoDateTime.nullable(),
});
export type WorkZonePolicy = z.infer<typeof WorkZonePolicy>;

/** Defaults when an organization has no `work_zone_policies` row (D-02, D-11). */
export const DEFAULT_WORK_ZONE_POLICY: Omit<WorkZonePolicy, "updatedAt"> = {
  ...DEFAULT_ARTIFACT_POLICY,
  completedArchiveDays: null,
  scratchRetentionDays: 14,
  continueAfterRestart: true,
  allowedPermissionModes: ["plan", "default", "acceptEdits", "auto"],
  allowFullAccess: false,
  allowedModels: { "claude-code": [], codex: [] },
  maxEffort: { "claude-code": null, codex: null },
  allowFastMode: false,
  runtimeUpdates: "automatic",
  allowBrowser: false,
  allowTerminals: false,
  sessionNamingRule: null,
  allowedCloneHosts: [...DEFAULT_CLONE_HOSTS],
};

/** Only intentional artifact edits compare a revision. The server owns the persisted revision. */
export const UpdateWorkZonePolicyRequest = z
  .strictObject({
    ...WorkZonePolicy.omit({ updatedAt: true, artifactPolicyRevision: true }).partial().shape,
    expectedArtifactPolicyRevision: ArtifactPolicyRevision.optional(),
  })
  .refine(
    (patch) =>
      (patch.artifactStorageMode !== undefined || patch.artifactRetentionDays !== undefined) ===
      (patch.expectedArtifactPolicyRevision !== undefined),
    { path: ["expectedArtifactPolicyRevision"], message: "artifact_policy_revision_required" },
  );
export type UpdateWorkZonePolicyRequest = z.infer<typeof UpdateWorkZonePolicyRequest>;

const KnownModel = z.object({ id: z.string(), displayName: z.string() });

/** `GET/PUT /api/v1/work-zone-policy` response: the policy plus the models the org's devices reported. */
export const WorkZonePolicyView = WorkZonePolicy.extend({
  knownModels: z.object({ "claude-code": z.array(KnownModel), codex: z.array(KnownModel) }),
  /** 07.17.1.1 (D-07): this server's `OCW_ATTACHMENT_MAX_BYTES`, the ceiling of `botFileMaxBytes` (the field says it). */
  serverFileMaxBytes: z.number().int().positive().optional(),
});
export type WorkZonePolicyView = z.infer<typeof WorkZonePolicyView>;
