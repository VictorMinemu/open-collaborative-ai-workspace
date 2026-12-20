import { canonicalJson, FolderMode } from "@ocw/contracts";
import { readFolderFile } from "./boundary.js";
import { type Journal, LocalChange, loadJournal, recordStep, reserveSpace } from "./journal.js";
import { assertWriterClear } from "./locks.js";
import { FolderFault, type FolderVolume, hostMode, sha256 } from "./native.js";
import { reconcileLocked } from "./recovery.js";

export type FolderLock = Awaited<ReturnType<FolderVolume["lock"]>>;
export type WriteOutcome = "applied" | "conflict";
interface WriteOptions {
  boundary?: (phase: Journal["phase"]) => Promise<void>;
  lock?: FolderLock;
  createParents?: boolean;
  check?: () => boolean;
}

export async function readCurrent(fs: FolderVolume, path: string) {
  try {
    return await readFolderFile(fs, path);
  } catch (e) {
    if (e instanceof FolderFault && e.code === "missing") return null;
    throw e;
  }
}

/** The permit orders server withdrawal against this mutation. The held root
 * lock and the local revision check order changes on the source computer. */
export async function commitFolderChange(
  fs: FolderVolume,
  dir: string,
  input: LocalChange,
  permit: () => Promise<boolean>,
  opts: WriteOptions = {},
): Promise<WriteOutcome> {
  const parsed = LocalChange.safeParse(input);
  if (!parsed.success) throw new FolderFault("invalid");
  const op = parsed.data;
  const request = sha256(canonicalJson(op));
  const lock = opts.lock ?? (await fs.lock());
  try {
    lock.assertHeld();
    await assertWriterClear(dir, fs.identity);
    const old = await loadJournal(dir, op.id);
    if (old) {
      if (old.request !== request) throw new FolderFault("stale");
      return reconcileLocked(fs, dir, old);
    }
    const current = await readCurrent(fs, op.path);
    if (op.before.kind === "absent" ? current !== null : !current || current.sha256 !== op.before.sha256)
      return "conflict";
    if (
      (op.beforeMode !== undefined && op.beforeMode !== current?.mode) ||
      (op.identity && op.identity !== current?.identity) ||
      (op.parent !== undefined && current && op.parent !== current.parent)
    )
      return "conflict";
    // Windows stores one permission bit (ADR-0107). Journal the mode the host reports.
    const mode = hostMode(op.mode ?? current?.mode ?? 0o600);
    if (!FolderMode.safeParse(mode).success || (current && !FolderMode.safeParse(current.mode).success))
      throw new FolderFault("unsupported");
    const bytes = op.text === null ? null : Buffer.from(op.text);
    await reserveSpace(dir, (bytes?.length ?? 0) + (current?.bytes.length ?? 0) + 16384);
    const j: Journal = {
      id: op.id,
      ...(op.scope ? { scope: op.scope } : {}),
      path: op.path,
      request,
      rootIdentity: fs.identity,
      vaultIdentity: fs.vaultIdentity,
      parent: current?.parent ?? op.parent ?? "",
      before: op.before,
      oldIdentity: current?.identity ?? null,
      oldMode: current?.mode ?? null,
      candidate: null,
      after: bytes ? sha256(bytes) : null,
      mode,
      createdAt: new Date().toISOString(),
      phase: "intent",
    };
    const step = async (phase: Journal["phase"]) => {
      await recordStep(dir, j, phase);
      await opts.boundary?.(phase);
    };
    await step("intent");
    if (bytes) {
      const staged = await fs.stage(op.id, bytes, mode);
      if (staged.mode !== mode || sha256(staged.bytes) !== j.after) throw new FolderFault("conflict");
      j.candidate = staged.identity;
    }
    await step("staged");
    if (!(await permit()) || opts.check?.() === false) {
      await step("conflict");
      throw new FolderFault("denied");
    }
    lock.assertHeld();
    try {
      if (opts.createParents && !current) {
        if (op.parent === undefined) throw new FolderFault("conflict");
        j.parent = (await fs.parents(op.path, op.parent, op.id)).parent;
        await recordStep(dir, j, "staged");
      }
      if (current) {
        const live = await readCurrent(fs, op.path);
        if (
          !live ||
          live.identity !== current.identity ||
          live.parent !== current.parent ||
          live.mode !== current.mode ||
          live.sha256 !== current.sha256
        )
          throw new FolderFault("conflict");
        lock.assertHeld();
        if (opts.check?.() === false) throw new FolderFault("conflict");
        await fs.reserve(op.path, op.id, current.identity, current.parent);
        await step("reserved");
        const displaced = await fs.recovery(op.id);
        if (
          displaced.identity !== current.identity ||
          sha256(displaced.bytes) !== current.sha256 ||
          displaced.mode !== current.mode
        )
          throw new FolderFault("conflict");
      }
      if (opts.check?.() === false) throw new FolderFault("conflict");
      lock.assertHeld();
      if (bytes) {
        const staged = await fs.staged(op.id);
        if (staged.identity !== j.candidate || sha256(staged.bytes) !== j.after || staged.mode !== mode)
          throw new FolderFault("conflict");
        // The pipe or grant can retire while the helper verifies staged bytes.
        lock.assertHeld();
        if (opts.check?.() === false) throw new FolderFault("conflict");
        await fs.publish(op.path, op.id, staged.identity, j.parent);
      }
      await step("published");
      const landed = await readCurrent(fs, op.path);
      if (
        bytes
          ? !landed || landed.identity !== j.candidate || landed.sha256 !== j.after || landed.mode !== mode
          : landed !== null
      )
        throw new FolderFault("conflict");
      await step("receipted");
      return "applied";
    } catch (e) {
      if (!(e instanceof FolderFault) || !["missing", "conflict", "unsupported"].includes(e.code)) throw e;
      return reconcileLocked(fs, dir, j);
    }
  } finally {
    if (!opts.lock) await lock.release();
  }
}
