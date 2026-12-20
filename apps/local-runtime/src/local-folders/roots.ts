import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { canonicalFileName, FolderAlias, FolderGrants, folderPathRefusal } from "@ocw/contracts";
import { z } from "zod";
import { assertProjectDirAllowed, projectDirRefusal } from "../project-dir.js";
import { FolderFault, type FolderHelper, probeFolderVolume } from "./native.js";
import { loadState, ordered, privateDirectory, saveState } from "./state.js";

const Pairing = z.strictObject({
  organizationId: z.uuid(),
  ownerId: z.uuid(),
  origin: z.url(),
  deviceId: z.uuid(),
  pairingId: z.string().min(32).max(64),
});
export type FolderPairing = z.infer<typeof Pairing>;
const RecordSchema = z.strictObject({
  folderId: z.uuid(),
  pairing: Pairing,
  alias: FolderAlias,
  root: z.string().refine(isAbsolute),
  identity: z.string().min(1),
  vaultIdentity: z.string().min(1),
  revision: z.int().nonnegative(),
  grants: FolderGrants,
  pendingSync: z.boolean(),
  revoked: z.boolean().default(false),
  nonce: z.uuid(),
});
export type RootRecord = z.infer<typeof RecordSchema>;
export function samePairing(a: FolderPairing, b: FolderPairing) {
  return (
    a.organizationId === b.organizationId &&
    a.ownerId === b.ownerId &&
    a.deviceId === b.deviceId &&
    a.origin === b.origin &&
    a.pairingId === b.pairingId
  );
}
export function overlapsPath(one: string, two: string) {
  const a = canonicalFileName(resolve(one)),
    b = canonicalFileName(resolve(two));
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}
const registryFile = "folders.json";
const registry = z.array(RecordSchema).max(128);
const localProjects = z.object({ projects: z.array(z.object({ path: z.string().refine(isAbsolute) })) });

async function assertUnregistered(home: string, path: string) {
  const dir = join(home, "folders");
  const info = await lstat(join(dir, registryFile)).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw new FolderFault("busy");
  });
  if (!info) return;
  const physical = await realpath(path).catch(() => resolve(path));
  for (const folder of (await loadState(dir, registryFile, registry)) ?? []) {
    if (overlapsPath(physical, folder.root) || overlapsPath(path, folder.root)) throw new FolderFault("busy");
  }
}
/** Ordinary projects cannot name a registered root, including through a link or
 * an ancestor. Keep reservations across re-pairing and offline revocation. */
export function assertProjectClear(home: string, path: string) {
  return assertUnregistered(home, path);
}

/** Both the CLI and the daemon acquire the same kernel lock before recording a
 * path. Each reads the other registry again while holding it. */
export async function withFolderCatalog<T>(
  home: string,
  helper: FolderHelper | null,
  work: () => Promise<T>,
) {
  const dir = join(home, "folders");
  return ordered(join(dir, "admission"), async () => {
    if (!helper) return work();
    await privateDirectory(dir);
    const gate = await privateDirectory(join(dir, "admission"));
    const vault = await privateDirectory(join(dir, "vault"));
    const volume = await probeFolderVolume(helper, gate, vault);
    const lock = await volume.lock();
    try {
      lock.assertHeld();
      return await work();
    } finally {
      await lock.release();
    }
  });
}
export class FolderRoots {
  readonly directory: string;
  constructor(
    private readonly home: string,
    readonly pairing: FolderPairing,
    private readonly helper: FolderHelper,
    private readonly projects: () => string[] = () => [],
  ) {
    this.directory = join(home, "folders");
    Pairing.parse(pairing);
  }
  private async all() {
    return (await loadState(this.directory, registryFile, registry)) ?? [];
  }
  async list() {
    return (await this.all()).filter((x) => samePairing(x.pairing, this.pairing));
  }
  async update(folderId: string, fn: (item: RootRecord) => Promise<RootRecord>) {
    return ordered(this.directory, async () => {
      const items = await this.all();
      const i = items.findIndex(
        (item) => item.folderId === folderId && samePairing(this.pairing, item.pairing),
      );
      if (i < 0) throw new FolderFault("denied");
      const prev = items[i]!,
        next = RecordSchema.parse(await fn(prev));
      if (
        next.folderId !== folderId ||
        next.root !== prev.root ||
        next.identity !== prev.identity ||
        !samePairing(next.pairing, this.pairing) ||
        next.vaultIdentity !== prev.vaultIdentity ||
        next.alias !== prev.alias ||
        (prev.revoked && !next.revoked) ||
        (next.revoked && next.grants.length > 0) ||
        next.revision < prev.revision
      )
        throw new FolderFault("stale");
      items[i] = next;
      await saveState(this.directory, registryFile, items);
      return next;
    });
  }
  async inspect(path: string) {
    try {
      const checked = await assertProjectDirAllowed(path, { forbidden: [resolve(this.directory, "..")] });
      if (
        !isAbsolute(path) ||
        checked !== path ||
        projectDirRefusal(path, homedir()) ||
        overlapsPath(path, resolve(this.directory, "..")) ||
        /^\/(?:Applications|System|Library|bin|boot|dev|etc|lib|proc|sys|root|sbin|usr|private\/etc)(?:\/|$)/i.test(
          path,
        ) ||
        path
          .split(sep)
          .filter(Boolean)
          .some((segment) => folderPathRefusal(segment) !== null)
      )
        throw new FolderFault("denied");
      const onDisk = await loadState(this.home, "projects.json", localProjects);
      for (const project of new Set([...this.projects(), ...(onDisk?.projects ?? []).map((r) => r.path)])) {
        const physical = await realpath(project).catch(() => resolve(project));
        if (overlapsPath(path, physical)) throw new FolderFault("busy");
      }
      return checked;
    } catch (e) {
      throw e instanceof FolderFault ? e : new FolderFault("denied");
    }
  }
  async preview(path: string) {
    const root = await this.inspect(path);
    const vault = await privateDirectory(join(this.directory, "vault"));
    return { root, volume: await probeFolderVolume(this.helper, root, vault) };
  }
  async register(path: string, alias: string, expectedIdentity?: string) {
    return withFolderCatalog(this.home, this.helper, () =>
      ordered(this.directory, async () => {
        const { root, volume } = await this.preview(path);
        if (expectedIdentity && volume.identity !== expectedIdentity) throw new FolderFault("stale");
        const items = await this.all();
        if (items.some((item) => overlapsPath(item.root, root) || item.identity === volume.identity))
          throw new FolderFault("busy");
        const folderId = randomUUID();
        const record = RecordSchema.parse({
          folderId,
          pairing: this.pairing,
          root,
          identity: volume.identity,
          vaultIdentity: volume.vaultIdentity,
          alias,
          revision: 0,
          grants: [],
          pendingSync: false,
          nonce: randomUUID(),
        });
        await saveState(this.directory, registryFile, registry.parse([...items, record]));
        return { folderId, alias: record.alias };
      }),
    );
  }
  async pinFolderRoot(folderId: string) {
    const record = (await this.list()).find((r) => r.folderId === folderId);
    if (!record) throw new FolderFault("denied");
    const { volume } = await this.preview(record.root);
    if (volume.identity !== record.identity || volume.vaultIdentity !== record.vaultIdentity)
      throw new FolderFault("stale");
    return { record, volume };
  }
}
