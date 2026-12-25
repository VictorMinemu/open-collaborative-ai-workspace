import { minMode, PERMISSION_MODE_RANK, type PermissionMode } from "@ocw/contracts";
import { deviceGrants, devices, projectGrants, projects, type Tx, workSessions } from "@ocw/db";
import { and, count, eq, isNull, ne } from "drizzle-orm";
import {
  deviceResource,
  loadPrincipalFacts,
  loadPrincipalFactsMany,
  type ResourceFacts,
} from "../organization";

/**
 * A member's cap on a device (Phase 03.2, ADR-0012, P-06, P-07). The pure functions decide; `loadDeviceAccess`
 * loads the organization's grants and the member's unit paths once per request (RLS scopes both reads).
 */

export interface GrantRow {
  deviceId: string;
  principalKind: "user" | "unit";
  principalId: string;
  maxMode: PermissionMode;
  revokedAt: string | null;
}

/** A grant on one folder of a device (ADR-0127). */
export interface ProjectGrantRow extends GrantRow {
  projectId: string;
  /** The folder is private to its creator and the people it is shared with (ADR-0106): the device's own grants say nothing. */
  personal: boolean;
}

export interface CapPrincipal {
  userId: string;
  /** Ancestor path (root→self) of every unit the member belongs to. */
  memberUnitPaths: readonly (readonly string[])[];
}

export interface CapDevice {
  /** When given, grant rows of any other device are ignored. */
  id?: string;
  ownerUserId: string;
  shared: boolean;
  shareMaxMode: PermissionMode;
}

/** The P-07 upper bound of the floor for controllers with no relation to the device (mirrors controls.ts). */
const FLOOR_BOUND: PermissionMode = "acceptEdits";

const higher = (a: PermissionMode | null, b: PermissionMode): PermissionMode =>
  a === null || PERMISSION_MODE_RANK[b] > PERMISSION_MODE_RANK[a] ? b : a;

/** The row names this member: their user grant, or a unit grant on one of their unit paths. */
function matches(g: Pick<GrantRow, "principalKind" | "principalId">, p: CapPrincipal): boolean {
  if (g.principalKind === "user") return g.principalId === p.userId;
  return p.memberUnitPaths.some((path) => path.includes(g.principalId));
}

/**
 * PURE (P-06). Owner → fullAccess; otherwise the highest of `shareMaxMode` (when shared with everyone) and every
 * matching current grant on the device. Revoked rows never match. null = no access.
 */
export function deviceModeCap(
  device: CapDevice,
  grants: readonly GrantRow[],
  principal: CapPrincipal,
): PermissionMode | null {
  if (device.ownerUserId === principal.userId) return "fullAccess";
  let cap: PermissionMode | null = device.shared ? device.shareMaxMode : null;
  for (const g of current(device, grants)) {
    if (matches(g, principal)) cap = higher(cap, g.maxMode);
  }
  return cap;
}

/**
 * PURE (P-07). The cap of an in-session controller with no relation to the device:
 * min(acceptEdits, shareMaxMode, the lowest maxMode among the device's current grants), so an unlisted member
 * never gets more than any listed grantee and the owner can lower it with `shareMaxMode`.
 */
export function deviceControllerFloor(
  device: { id?: string; shareMaxMode: PermissionMode },
  grants: readonly GrantRow[],
): PermissionMode {
  let floor = minMode(FLOOR_BOUND, device.shareMaxMode);
  for (const g of current(device, grants)) floor = minMode(floor, g.maxMode);
  return floor;
}

/** PURE. A revoked row (of the device's rows) names this member (user row, or unit row on one of their paths). */
export function isRevokedPrincipal(grants: readonly GrantRow[], principal: CapPrincipal): boolean {
  return grants.some((g) => g.revokedAt !== null && matches(g, principal));
}

/**
 * PURE (ADR-0127). The cap on one folder of the device: the member's own cap on the device or a higher grant on the
 * folder. On a private folder only the folder's grants count. `grants` are the folder's rows, revoked ones included.
 */
export function projectModeCap(
  device: CapDevice,
  deviceCap: PermissionMode | null,
  grants: readonly ProjectGrantRow[],
  principal: CapPrincipal,
): PermissionMode | null {
  if (device.ownerUserId === principal.userId) return deviceCap;
  let cap = grants.some((g) => g.personal) ? null : deviceCap;
  for (const g of grants) {
    if (g.revokedAt === null && matches(g, principal)) cap = higher(cap, g.maxMode);
  }
  return cap;
}

/** The device's current (non-revoked) rows. */
function current(device: { id?: string }, grants: readonly GrantRow[]): GrantRow[] {
  return grants.filter((g) => g.revokedAt === null && (device.id === undefined || g.deviceId === device.id));
}

type DeviceRow = Pick<
  typeof devices.$inferSelect,
  "id" | "ownerUserId" | "shared" | "shareMaxMode" | "revokedAt"
>;

/** One member's access to every device of the organization (loaded once per request). */
export interface DeviceAccess {
  readonly principal: CapPrincipal;
  /** The member's cap on the device (P-06); null = no access of their own. */
  capOf(row: DeviceRow): PermissionMode | null;
  /** The device's floor for unlisted in-session controllers (P-07). */
  floorOf(row: DeviceRow): PermissionMode;
  /** A revoked grant on the device names the member. */
  revokedOn(row: DeviceRow): boolean;
  /** Resolver facts with the member's cap (owner / grantee / full_access_grantee, revoked state). */
  facts(row: DeviceRow): ResourceFacts;
  /**
   * The same access for work in one folder of the device, where a grant on that folder counts too (ADR-0127). Without it
   * a decision is about the whole device, which a folder's grant never opens.
   */
  onProject(projectId: string): DeviceAccess;
  /** The devices on which the member is granted at least one folder. */
  readonly grantedDevices: ReadonlySet<string>;
}

const grantColumns = {
  deviceId: deviceGrants.deviceId,
  principalKind: deviceGrants.principalKind,
  principalId: deviceGrants.principalId,
  maxMode: deviceGrants.maxMode,
  revokedAt: deviceGrants.revokedAt,
};

const projectGrantColumns = {
  projectId: projectGrants.projectId,
  deviceId: projectGrants.deviceId,
  principalKind: projectGrants.principalKind,
  principalId: projectGrants.principalId,
  maxMode: projectGrants.maxMode,
  revokedAt: projectGrants.revokedAt,
};

/** Folder rows by folder. A transaction that cannot read a folder it holds a row of treats it as private (fail closed). */
async function loadProjectGrants(tx: Tx, deviceId?: string): Promise<Map<string, ProjectGrantRow[]>> {
  const rows = await tx
    .select({ ...projectGrantColumns, personal: projects.personal })
    .from(projectGrants)
    .leftJoin(projects, eq(projects.id, projectGrants.projectId))
    .where(deviceId === undefined ? undefined : eq(projectGrants.deviceId, deviceId));
  return Map.groupBy(
    rows.map((r) => ({ ...r, personal: r.personal ?? true })),
    (r) => r.projectId,
  );
}

/**
 * A policy sweep can decide all losses on one device with the same cap rule. Never grant from this
 * projection. Every remaining session, including a missing principal, still takes the full re-check.
 */
export async function lostDeviceAccess(
  tx: Tx,
  deviceId: string,
  sessions: readonly { id: string; createdBy: string; projectId: string }[],
) {
  if (!sessions.length) return null;
  const [device] = await tx
    .select({
      id: devices.id,
      name: devices.name,
      ownerUserId: devices.ownerUserId,
      shared: devices.shared,
      shareMaxMode: devices.shareMaxMode,
    })
    .from(devices)
    .where(eq(devices.id, deviceId));
  if (!device) return null;
  /** By session: whether a revoked grant (of the device or of the folder) names its creator. */
  const bySession = new Map<string, boolean>();
  const byProject = await loadProjectGrants(tx, deviceId);
  if (device.shared && !byProject.size) return { name: device.name, bySession };
  const grants = await tx.select(grantColumns).from(deviceGrants).where(eq(deviceGrants.deviceId, deviceId));
  const facts = await loadPrincipalFactsMany(tx, [...new Set(sessions.map((s) => s.createdBy))]);
  for (const s of sessions) {
    const fact = facts.get(s.createdBy);
    if (!fact) continue;
    const principal = { userId: s.createdBy, memberUnitPaths: fact.memberUnitPaths };
    const folder = byProject.get(s.projectId) ?? [];
    if (projectModeCap(device, deviceModeCap(device, grants, principal), folder, principal) === null)
      bySession.set(s.id, isRevokedPrincipal([...grants, ...folder], principal));
  }
  return { name: device.name, bySession };
}

export async function loadDeviceAccess(tx: Tx, userId: string): Promise<DeviceAccess> {
  // Sequential: one transaction = one connection.
  const rows = await tx.select(grantColumns).from(deviceGrants);
  const byProject = await loadProjectGrants(tx);
  const facts = await loadPrincipalFacts(tx, { kind: "user", userId });
  const principal: CapPrincipal = { userId, memberUnitPaths: facts.memberUnitPaths };
  const byDevice = Map.groupBy(rows, (g) => g.deviceId);
  const grantedDevices = new Set(
    [...byProject.values()]
      .flat()
      .filter((g) => g.revokedAt === null && matches(g, principal))
      .map((g) => g.deviceId),
  );
  const build = (folder: readonly ProjectGrantRow[]): DeviceAccess => {
    const of = (row: DeviceRow): GrantRow[] => [
      ...(byDevice.get(row.id) ?? []),
      ...folder.filter((g) => g.deviceId === row.id),
    ];
    const capOf = (row: DeviceRow) =>
      projectModeCap(
        row,
        deviceModeCap(row, byDevice.get(row.id) ?? [], principal),
        folder.filter((g) => g.deviceId === row.id),
        principal,
      );
    return {
      principal,
      grantedDevices,
      capOf,
      floorOf: (row) => deviceControllerFloor(row, of(row)),
      // A private folder has no controllers beyond the people it is shared with: never the floor for unlisted ones.
      revokedOn: (row) =>
        isRevokedPrincipal(of(row), principal) || (folder.some((g) => g.personal) && capOf(row) === null),
      facts: (row) =>
        deviceResource(
          {
            ownerUserId: row.ownerUserId,
            shared: row.shared,
            revoked: row.revokedAt !== null,
            cap: capOf(row),
          },
          userId,
        ),
      onProject: (projectId) => build(byProject.get(projectId) ?? []),
    };
  };
  return build([]);
}

/** Archived sessions release a personal slot. The physical folder still counts against the server until expiry. */
export async function liveScratchSessions(tx: Tx, userId: string) {
  const [owned] = await tx
    .select({ n: count() })
    .from(projects)
    .innerJoin(workSessions, eq(workSessions.projectId, projects.id))
    .where(
      and(
        eq(projects.kind, "scratch"),
        eq(projects.createdBy, userId),
        isNull(projects.removedAt),
        ne(workSessions.status, "archived"),
      ),
    );
  return owned?.n ?? 0;
}
