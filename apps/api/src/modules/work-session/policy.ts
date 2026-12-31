import { isIP } from "node:net";
import {
  BOT_FILE_LIMITS,
  BOT_WORK_ZONE_LIMITS,
  type BotFileLimit,
  CloneHostEntry,
  DEFAULT_ARTIFACT_POLICY,
  DEFAULT_CLONE_HOSTS,
  DEFAULT_WORK_ZONE_POLICY,
  EffortLevel,
  effectiveBotFileMaxBytes,
  fileSizeLabel,
  PermissionMode,
  type RuntimeId,
  RuntimeUpdatesLevel,
  UpdateWorkZonePolicyRequest,
  WORK_PROJECT_LIMITS,
  type WorkZonePolicy,
  type WorkZonePolicyView,
} from "@ocw/contracts";
import { devices, type Tx, tenantOf, workZonePolicies } from "@ocw/db";
import { isRefusedName, normalizeHost, PLATFORM_SERVICE_NAMES, REFUSED_NAMES } from "@ocw/egress-policy";
import { isNull } from "drizzle-orm";
import { z } from "zod";
import type { Env } from "../../config/env";
import type { Core } from "../../core";
import { badRequest, conflict, forbidden, HttpError } from "../../lib/errors";
import { lockArtifactPolicy, StoredArtifacts } from "../artifact";
import {
  AuthzDeniedError,
  decidePermission,
  loadPrincipalFacts,
  loadRules,
  orgResource,
} from "../organization";
import { catalogsOf } from "./controls";

/**
 * The organization's Work Zone policy (Phase 03.2, D-02, D-11; ADR-0012): one `work_zone_policies` row per org,
 * `DEFAULT_WORK_ZONE_POLICY` when it is absent (Full access and fast mode off). Its restriction always wins: it is
 * one input of every controls intersection, every settings request and every turn (controls.ts).
 */

type PolicyRow = typeof workZonePolicies.$inferSelect;
type ResolvedPolicy = WorkZonePolicy & z.infer<typeof StoredArtifacts>;
const RUNTIMES: readonly RuntimeId[] = ["claude-code", "codex"];
const ListedMode = PermissionMode.exclude(["fullAccess"]);
const ModelIds = z.array(z.string().max(200)).max(100);

/**
 * 07.13.1.1 (D-08, PD-16): a naming rule as stored (the organization's or a project's): trimmed, blank = null. The text
 * is untrusted wording data: stored and returned as plain text, never logged or audited.
 */
export function storedRule(rule: string | null | undefined): string | null {
  const text = (rule ?? "").trim();
  return text.length === 0 ? null : text;
}

/**
 * 07.22 (D-06; T-07.22-10-01): whether a Git site entry is one the shared egress rule (`@ocw/egress-policy`) refuses, so
 * an admin can never point members' devices at a local, metadata or platform host. The contract's grammar
 * (`CloneHostEntry`) already refuses single labels, IPv4 forms and a last label `localhost`; this is the API's own
 * check behind it, for whatever reaches it:
 * - an address literal of any class (a Git site is a name; private, loopback and metadata addresses are what
 *   `classifyAddress` refuses, and a public literal is refused as well, which is stricter);
 * - `localhost`, `*.localhost` and the cloud metadata names (`isRefusedName`), and the platform's compose service
 *   names (`PLATFORM_SERVICE_NAMES`), after a leading `*.` is stripped;
 * - a wildcard whose suffix covers a refused name (`*.google.internal` would reach `metadata.google.internal`).
 */
export function cloneHostRefused(entry: string): boolean {
  const host = normalizeHost(entry);
  // Any address literal, public ones too: a Git site is a name, and an address would skip the name checks below.
  if (isIP(host) !== 0) return true;
  const wildcard = host.startsWith("*.");
  const name = wildcard ? host.slice(2) : host;
  if (name.length === 0 || isRefusedName(name)) return true;
  if ((PLATFORM_SERVICE_NAMES as readonly string[]).includes(name)) return true;
  if (wildcard) {
    for (const refused of [...REFUSED_NAMES, ...PLATFORM_SERVICE_NAMES]) {
      if (refused.endsWith(`.${name}`)) return true;
    }
  }
  return false;
}

/** 400 `clone_host_refused` with the first refused entry (host name only); nothing is written. */
function assertCloneHostsAllowed(hosts: readonly string[]): void {
  const refused = hosts.find(cloneHostRefused);
  if (refused !== undefined) {
    throw new HttpError(400, "clone_host_refused", "Private and local addresses can't be added", {
      host: refused,
    });
  }
}

/**
 * Tolerant, fail-closed read of the stored Git sites: an entry that no longer parses or passes the egress check is
 * dropped (never replaced by the defaults, which could widen the list); duplicates and anything past the bound go too.
 */
function storedCloneHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_CLONE_HOSTS];
  const out: string[] = [];
  for (const raw of value) {
    const entry = CloneHostEntry.safeParse(raw);
    if (!entry.success || cloneHostRefused(entry.data) || out.includes(entry.data)) continue;
    if (out.length >= WORK_PROJECT_LIMITS.cloneHostsMax) break;
    out.push(entry.data);
  }
  return out;
}

/** Tolerant read: every stored key that no longer parses falls back to its default. */
function fromRow(row: PolicyRow | undefined): ResolvedPolicy {
  const d = structuredClone(DEFAULT_WORK_ZONE_POLICY);
  // 07.16 (D-15, PD-22): the org cap on bot-started sessions; absent row = the default (10).
  const botSessionsMax = BOT_WORK_ZONE_LIMITS.orgSessionsDefault;
  // 07.17.1.1 (D-07, PD-11): the largest file a bot moves; absent row = 25 MiB (the column's default too).
  const botFileMaxBytes = BOT_FILE_LIMITS.defaultMaxBytes;
  if (!row)
    return {
      ...d,
      ...DEFAULT_ARTIFACT_POLICY,
      botSessionsMax,
      botFileMaxBytes,
      sessionNamingRule: null,
      updatedAt: null,
    };
  const modes = z.array(ListedMode).min(1).max(4).safeParse(row.allowedPermissionModes);
  const models = (row.allowedModels ?? {}) as Record<string, unknown>;
  const efforts = (row.maxEffort ?? {}) as Record<string, unknown>;
  const allowedModels = { ...d.allowedModels };
  const maxEffort = { ...d.maxEffort };
  for (const rt of RUNTIMES) {
    const m = ModelIds.safeParse(models[rt]);
    if (m.success) allowedModels[rt] = m.data;
    const e = EffortLevel.nullable().safeParse(efforts[rt]);
    if (e.success) maxEffort[rt] = e.data;
  }
  const runtimeUpdates = RuntimeUpdatesLevel.safeParse(row.runtimeUpdates);
  return {
    // A missing or malformed legacy tuple cannot grant persistence.
    ...(StoredArtifacts.safeParse(row).data ?? DEFAULT_ARTIFACT_POLICY),
    allowedPermissionModes: modes.success ? [...new Set(modes.data)] : d.allowedPermissionModes,
    allowFullAccess: row.allowFullAccess,
    allowedModels,
    maxEffort,
    allowFastMode: row.allowFastMode,
    runtimeUpdates: runtimeUpdates.success ? runtimeUpdates.data : d.runtimeUpdates,
    botSessionsMax: row.botSessionsMax,
    botFileMaxBytes: Number(row.botFileMaxBytes),
    // 07.13 (D-10): the organization's browser switch; the column defaults to off.
    allowBrowser: row.allowBrowser,
    allowTerminals: row.allowTerminals,
    // 07.13.1.1 (D-08, PD-16): the organization's naming rule for session titles; null = none.
    sessionNamingRule: storedRule(row.sessionNamingRule),
    completedArchiveDays: row.completedArchiveDays,
    scratchRetentionDays: row.scratchRetentionDays,
    continueAfterRestart: row.continueAfterRestart,
    // 07.22 (D-06): the Git sites members may copy from; the column defaults to the four public hosts.
    allowedCloneHosts: storedCloneHosts(row.allowedCloneHosts),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

/** ADR-0203: the organization switched terminals on or off; the message is its id. Read by the work-terminal module. */
export const TERMINAL_POLICY_CHANNEL = "ocw:wt:policy";

export async function loadWorkZonePolicy(tx: Tx): Promise<WorkZonePolicy> {
  const [row] = await tx.select().from(workZonePolicies).limit(1);
  return fromRow(row);
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** Top-level keys that differ between two policies. */
function changedKeys(before: WorkZonePolicy, after: WorkZonePolicy): string[] {
  const out: string[] = [];
  if (!sameList(before.allowedPermissionModes, after.allowedPermissionModes))
    out.push("allowedPermissionModes");
  if (before.artifactStorageMode !== after.artifactStorageMode) out.push("artifactStorageMode");
  if (before.artifactRetentionDays !== after.artifactRetentionDays) out.push("artifactRetentionDays");
  if (before.completedArchiveDays !== after.completedArchiveDays) out.push("completedArchiveDays");
  if (before.scratchRetentionDays !== after.scratchRetentionDays) out.push("scratchRetentionDays");
  if (before.continueAfterRestart !== after.continueAfterRestart) out.push("continueAfterRestart");
  if (before.allowFullAccess !== after.allowFullAccess) out.push("allowFullAccess");
  if (RUNTIMES.some((rt) => !sameList(before.allowedModels[rt], after.allowedModels[rt])))
    out.push("allowedModels");
  if (RUNTIMES.some((rt) => before.maxEffort[rt] !== after.maxEffort[rt])) out.push("maxEffort");
  if (before.allowFastMode !== after.allowFastMode) out.push("allowFastMode");
  if (before.runtimeUpdates !== after.runtimeUpdates) out.push("runtimeUpdates");
  if (before.botSessionsMax !== after.botSessionsMax) out.push("botSessionsMax");
  if (before.botFileMaxBytes !== after.botFileMaxBytes) out.push("botFileMaxBytes");
  if ((before.allowBrowser ?? false) !== (after.allowBrowser ?? false)) out.push("allowBrowser");
  if ((before.allowTerminals ?? false) !== (after.allowTerminals ?? false)) out.push("allowTerminals");
  // 07.13.1.1 (D-08): the key only; the audit never carries the rule's text.
  if ((before.sessionNamingRule ?? null) !== (after.sessionNamingRule ?? null)) out.push("sessionNamingRule");
  // 07.22 (D-06): order does not matter; the audit carries the added and removed host names (`cloneHostChanges`).
  if (
    !sameList(before.allowedCloneHosts ?? DEFAULT_CLONE_HOSTS, after.allowedCloneHosts ?? DEFAULT_CLONE_HOSTS)
  )
    out.push("allowedCloneHosts");
  return out;
}

/** 07.22 (D-06): the Git sites a change adds and removes, host names only, in list order. */
export interface CloneHostChanges {
  added: string[];
  removed: string[];
}

function cloneHostChanges(before: readonly string[], after: readonly string[]): CloneHostChanges {
  return {
    added: after.filter((h) => !before.includes(h)),
    removed: before.filter((h) => !after.includes(h)),
  };
}

/** 07.17.1.1 (D-07, PD-11): this server's ceiling for every bot file limit, `OCW_ATTACHMENT_MAX_BYTES`. */
export function serverFileMaxBytes(env: Pick<Env, "OCW_ATTACHMENT_MAX_BYTES">): number {
  return env.OCW_ATTACHMENT_MAX_BYTES;
}

/**
 * 07.17.1.1 (D-07, PD-11, E7): the per-file limit one bot file call applies, recomputed at every call from the bot's
 * stored profile value (null = none), the organization's stored value and the server's ceiling, so an organization
 * that lowered its limit after the bot saved a higher one wins at once. The one place every file call asks.
 */
export async function loadBotFileLimit(
  tx: Tx,
  profile: { fileMaxBytes: number | null } | null,
  serverMaxBytes: number,
): Promise<BotFileLimit> {
  return effectiveBotFileMaxBytes({
    bot: profile?.fileMaxBytes ?? null,
    organization: (await loadWorkZonePolicy(tx)).botFileMaxBytes,
    server: serverMaxBytes,
  });
}

/** Only revisions leave this process. Subscribers always re-read under their tenant. */
export interface ArtifactPolicyChange {
  revision: number;
  disabledRevision: number;
  cleanup: boolean;
}
export function artifactPolicyChannel(organizationId: string): string {
  return `work-artifact-policy:${organizationId}`;
}

export { type ArtifactStorageCheck, decideArtifactStorage, lockArtifactPolicy } from "../artifact";

/** The two policy fields that restrict nothing, changed by an administrator from chat (ADR-0161); audited like the page. */
export async function changeSessionDefaults(
  tx: Tx,
  core: Pick<Core, "audit" | "env">,
  patch: Pick<UpdateWorkZonePolicyRequest, "sessionNamingRule" | "completedArchiveDays">,
  userId: string,
): Promise<void> {
  const { sessionNamingRule, completedArchiveDays } = patch;
  const { changed } = await saveWorkZonePolicy(
    tx,
    {
      ...(sessionNamingRule !== undefined ? { sessionNamingRule } : {}),
      ...(completedArchiveDays !== undefined ? { completedArchiveDays } : {}),
    },
    userId,
    { serverFileMaxBytes: serverFileMaxBytes(core.env) },
  );
  if (changed.length > 0)
    await core.audit.record(tx, {
      action: "work_zone_policy.updated",
      resourceType: "work_zone_policy",
      resourceId: tenantOf(tx).organizationId,
      metadata: { changed },
    });
}

/**
 * Upsert the policy. Returns the new policy and the changed top-level keys (empty = nothing written). 400
 * `empty_modes` when no mode would remain (the contract already refuses `[]`; kept as the domain rule). 400
 * `invalid_work_zone_policy` with `details.field` when `botFileMaxBytes` is above this server's ceiling (PD-11): the
 * contract only knows the 1 GiB maximum; `OCW_ATTACHMENT_MAX_BYTES` is known to the API alone. 07.22 (D-06): 400
 * `clone_host_refused` with `details.host` when a Git site is one the egress rule refuses, and `cloneHosts` (the added
 * and removed host names, for the audit) when the list changed. Nothing is written on a refusal.
 */
export async function saveWorkZonePolicy(
  tx: Tx,
  patch: UpdateWorkZonePolicyRequest,
  actorUserId: string | null,
  opts: {
    serverFileMaxBytes: number;
    onArtifactPolicyChange?: (change: ArtifactPolicyChange) => Promise<void>;
  },
): Promise<{ policy: WorkZonePolicy; changed: string[]; cloneHosts?: CloneHostChanges }> {
  const parsed = UpdateWorkZonePolicyRequest.safeParse(patch);
  if (!parsed.success) throw badRequest("Invalid policy change", "invalid_work_zone_policy");
  patch = parsed.data;
  if (patch.allowedCloneHosts !== undefined) assertCloneHostsAllowed(patch.allowedCloneHosts);
  if (patch.botFileMaxBytes !== undefined && patch.botFileMaxBytes > opts.serverFileMaxBytes) {
    throw new HttpError(
      400,
      "invalid_work_zone_policy",
      `Bots can move files up to ${fileSizeLabel(opts.serverFileMaxBytes)} on this server`,
      { field: "botFileMaxBytes" },
    );
  }
  const ctx = tenantOf(tx);
  if (!actorUserId || ctx.userId !== actorUserId) throw forbidden();
  // The advisory lock covers first creation. A row lock also serializes older writers.
  await lockArtifactPolicy(tx, "write");
  const [existing] = await tx.select().from(workZonePolicies).limit(1).for("update");
  // Request-scoped facts from the pre-handler can predate a blocked write.
  const principal = await loadPrincipalFacts(tx, { kind: "user", userId: actorUserId });
  const access = decidePermission(principal, orgResource(), await loadRules(tx), "work_zone.manage");
  if (!access.allowed || principal.orgRole !== "admin")
    throw new AuthzDeniedError(
      access.denial ?? { permission: "work_zone.manage", layer: "role", reason: "missing_permission" },
    );
  const before = fromRow(existing);
  if (
    patch.expectedArtifactPolicyRevision !== undefined &&
    patch.expectedArtifactPolicyRevision !== before.artifactPolicyRevision
  ) {
    throw conflict("Artifact settings have changed. Reload the policy and retry.", "artifact_policy_changed");
  }
  const trimEffort = (e: string | null) => (e === null ? null : e.trim());
  const next: ResolvedPolicy = {
    artifactStorageMode: patch.artifactStorageMode ?? before.artifactStorageMode,
    artifactRetentionDays: patch.artifactRetentionDays ?? before.artifactRetentionDays,
    artifactPolicyRevision: before.artifactPolicyRevision,
    allowedPermissionModes: patch.allowedPermissionModes
      ? [...new Set(patch.allowedPermissionModes)]
      : before.allowedPermissionModes,
    allowFullAccess: patch.allowFullAccess ?? before.allowFullAccess,
    allowedModels: patch.allowedModels
      ? {
          "claude-code": [...new Set(patch.allowedModels["claude-code"].map((m) => m.trim()))],
          codex: [...new Set(patch.allowedModels.codex.map((m) => m.trim()))],
        }
      : before.allowedModels,
    maxEffort: patch.maxEffort
      ? {
          "claude-code": trimEffort(patch.maxEffort["claude-code"]),
          codex: trimEffort(patch.maxEffort.codex),
        }
      : before.maxEffort,
    allowFastMode: patch.allowFastMode ?? before.allowFastMode,
    runtimeUpdates: patch.runtimeUpdates ?? before.runtimeUpdates,
    botSessionsMax: patch.botSessionsMax ?? before.botSessionsMax ?? BOT_WORK_ZONE_LIMITS.orgSessionsDefault,
    botFileMaxBytes: patch.botFileMaxBytes ?? before.botFileMaxBytes ?? BOT_FILE_LIMITS.defaultMaxBytes,
    // 07.13 (D-10): absent in the request = unchanged.
    allowBrowser: patch.allowBrowser ?? before.allowBrowser ?? false,
    allowTerminals: patch.allowTerminals ?? before.allowTerminals ?? false,
    // 07.13.1.1 (D-08): absent = unchanged; blank or null = no rule.
    sessionNamingRule:
      patch.sessionNamingRule === undefined
        ? (before.sessionNamingRule ?? null)
        : storedRule(patch.sessionNamingRule),
    completedArchiveDays:
      patch.completedArchiveDays === undefined
        ? (before.completedArchiveDays ?? null)
        : patch.completedArchiveDays,
    scratchRetentionDays: patch.scratchRetentionDays ?? before.scratchRetentionDays ?? 14,
    continueAfterRestart: patch.continueAfterRestart ?? before.continueAfterRestart ?? true,
    // 07.22 (D-06): absent = unchanged; `[]` = copying off.
    allowedCloneHosts: patch.allowedCloneHosts
      ? [...patch.allowedCloneHosts]
      : (before.allowedCloneHosts ?? [...DEFAULT_CLONE_HOSTS]),
    updatedAt: before.updatedAt,
  };
  if (next.allowedPermissionModes.length === 0) {
    throw badRequest("Allow at least one permission mode", "empty_modes");
  }
  const changed = changedKeys(before, next);
  if (changed.length === 0) return { policy: before, changed };

  const artifactChanged =
    changed.includes("artifactStorageMode") || changed.includes("artifactRetentionDays");
  if (artifactChanged) {
    if (before.artifactPolicyRevision === 2_147_483_647)
      throw conflict("Artifact policy revision exhausted", "artifact_policy_changed");
    next.artifactPolicyRevision++;
  }
  const disabled = changed.includes("artifactStorageMode") && next.artifactStorageMode === "disabled";
  const disabledRevision = disabled ? next.artifactPolicyRevision : (existing?.artifactDisabledRevision ?? 0);
  // Preserve even legacy fields whose tolerant read normalized a value.
  const values = {
    ...(artifactChanged
      ? {
          artifactStorageMode: next.artifactStorageMode,
          artifactRetentionDays: next.artifactRetentionDays,
          artifactPolicyRevision: next.artifactPolicyRevision,
          artifactDisabledRevision: disabledRevision,
        }
      : {}),
    ...(changed.includes("allowedPermissionModes")
      ? { allowedPermissionModes: next.allowedPermissionModes }
      : {}),
    ...(changed.includes("allowFullAccess") ? { allowFullAccess: next.allowFullAccess } : {}),
    ...(changed.includes("allowedModels") ? { allowedModels: next.allowedModels } : {}),
    ...(changed.includes("maxEffort") ? { maxEffort: next.maxEffort } : {}),
    ...(changed.includes("allowFastMode") ? { allowFastMode: next.allowFastMode } : {}),
    ...(changed.includes("runtimeUpdates") ? { runtimeUpdates: next.runtimeUpdates } : {}),
    ...(changed.includes("botSessionsMax") ? { botSessionsMax: next.botSessionsMax } : {}),
    ...(changed.includes("botFileMaxBytes") ? { botFileMaxBytes: next.botFileMaxBytes } : {}),
    ...(changed.includes("allowBrowser") ? { allowBrowser: next.allowBrowser } : {}),
    ...(changed.includes("allowTerminals") ? { allowTerminals: next.allowTerminals } : {}),
    ...(changed.includes("sessionNamingRule") ? { sessionNamingRule: next.sessionNamingRule } : {}),
    ...(changed.includes("completedArchiveDays") ? { completedArchiveDays: next.completedArchiveDays } : {}),
    ...(changed.includes("scratchRetentionDays") ? { scratchRetentionDays: next.scratchRetentionDays } : {}),
    ...(changed.includes("continueAfterRestart") ? { continueAfterRestart: next.continueAfterRestart } : {}),
    ...(changed.includes("allowedCloneHosts") ? { allowedCloneHosts: next.allowedCloneHosts } : {}),
    updatedBy: actorUserId,
    updatedAt: new Date().toISOString(),
  };
  const [row] = await tx
    .insert(workZonePolicies)
    .values({ organizationId: tenantOf(tx).organizationId, ...values })
    .onConflictDoUpdate({ target: workZonePolicies.organizationId, set: values })
    .returning();
  // The retirement trigger has already shortened stored deadlines and invalidated
  // older grants here. Notification is only a hint to other API instances.
  const cloneHosts = changed.includes("allowedCloneHosts")
    ? cloneHostChanges(before.allowedCloneHosts ?? DEFAULT_CLONE_HOSTS, next.allowedCloneHosts ?? [])
    : undefined;
  if (artifactChanged && opts.onArtifactPolicyChange) {
    const publish = opts.onArtifactPolicyChange;
    const change = {
      revision: next.artifactPolicyRevision,
      disabledRevision,
      cleanup:
        disabled ||
        next.artifactRetentionDays < before.artifactRetentionDays ||
        (changed.includes("artifactStorageMode") && next.artifactStorageMode === "encrypted_only"),
    };
    ctx.afterCommit(() => publish(change));
  }
  return { policy: fromRow(row), changed, ...(cloneHosts ? { cloneHosts } : {}) };
}

/** Every model the organization's (non-revoked) devices reported, per runtime, by id (for the admin page). */
export async function knownModels(tx: Tx): Promise<WorkZonePolicyView["knownModels"]> {
  const rows = await tx
    .select({ catalog: devices.runtimeCatalog })
    .from(devices)
    .where(isNull(devices.revokedAt));
  const out: WorkZonePolicyView["knownModels"] = { "claude-code": [], codex: [] };
  for (const r of rows) {
    for (const c of catalogsOf(r.catalog)) {
      const list = out[c.runtime];
      for (const m of c.models) {
        if (!list.some((k) => k.id === m.id)) list.push({ id: m.id, displayName: m.displayName });
      }
    }
  }
  return out;
}
