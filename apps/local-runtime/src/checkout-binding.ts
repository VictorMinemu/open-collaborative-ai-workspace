import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { CheckoutAdmission } from "@ocw/protocol";
import { z } from "zod";
import { type CheckoutBinding, reserveCheckout } from "./checkout.js";
import {
  ensureSessionWorktree,
  NO_GIT_WORKTREE_MESSAGE,
  type WorktreeJournal,
  type WorktreeResult,
} from "./git.js";

const physicalId = z.string().regex(/^\d{1,24}:\d{1,24}$/);
const record = z
  .strictObject({
    version: z.literal(1),
    subject: z.string().regex(/^[0-9a-f]{64}$/),
    registration: physicalId,
    tree: z.strictObject({ root: physicalId, cwd: physicalId, git: z.boolean() }),
    linked: z
      .strictObject({
        sessionId: z.string().min(1).max(128),
        branch: z.string().regex(/^ocw\/[A-Za-z0-9_-]{1,128}$/),
        common: physicalId,
        root: physicalId,
        admin: physicalId,
      })
      .nullable(),
    admission: CheckoutAdmission.nullable(),
    startCommandId: z.uuid().nullable(),
  })
  .refine((value) => (value.admission === null) === (value.startCommandId === null));
type RecordData = z.infer<typeof record>;
const allocation = z.strictObject({
  version: z.literal(1),
  subject: record.shape.subject,
  registration: physicalId,
  linked: record.shape.linked.unwrap(),
  headSha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
});
type Allocation = z.infer<typeof allocation>;
type CheckoutScope = {
  home: string;
  serverUrl: string;
  /** Authenticated organization and device from this connection's welcome. */
  owner: string;
  project: string;
  projectLocalId: string;
  sessionId: string;
};
type Request = CheckoutScope & {
  commandId: string;
  copyIntent?: string | undefined;
  worktree: boolean;
  resume: boolean;
  negotiated: boolean;
  capture: boolean;
};
export type CheckoutReport = { startCommandId: string; checkout: CheckoutAdmission };
type Selection = {
  cwd: string;
  lease: CheckoutBinding;
  assertBound(): Promise<void>;
  linked?: WorktreeResult;
  admission: CheckoutAdmission | null;
  report?: CheckoutReport;
};

const unavailable = () => new Error("checkout_unavailable");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const maxBytes = 4096;
const privateEntry = (item: { mode: number; uid: number }, mask: number) =>
  process.platform === "win32" || (item.uid === process.getuid?.() && (item.mode & mask) === 0);

async function physical(path: string) {
  const entry = await lstat(path, { bigint: true });
  if (!entry.isDirectory() || !entry.ino || (await realpath(path)) !== path) throw unavailable();
  return `${entry.dev}:${entry.ino}`;
}

// Only opaque, device-local identities go to disk. A colliding session from another owner,
// deployment or registration must fail validation instead of looking like a fresh start.
async function storage(scope: CheckoutScope, create: boolean) {
  const server = new URL(scope.serverUrl);
  if (!["https:", "http:"].includes(server.protocol) || server.username || server.password)
    throw unavailable();
  const owner = z.tuple([z.uuid(), z.uuid()]).parse(scope.owner.split("/"));
  const subject = (worktree: boolean) =>
    digest(
      JSON.stringify([
        "ocw/checkout/1",
        server.origin,
        server.pathname,
        owner,
        scope.projectLocalId,
        scope.sessionId,
        worktree,
      ]),
    );
  const base = await lstat(scope.home);
  if (!base.isDirectory() || !privateEntry(base, 0o022)) throw unavailable();
  const dir = join(await realpath(scope.home), "checkout-bindings");
  if (create) {
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const id = await physical(dir);
  const check = async () => {
    if ((await physical(dir)) !== id || !privateEntry(await lstat(dir), 0o077)) throw unavailable();
  };
  await check();
  const path = join(dir, `${digest(scope.sessionId)}.json`);
  return { dir, path, subject, check };
}
type Storage = Awaited<ReturnType<typeof storage>>;

const read = (store: Storage) => readEntry(store, record);

async function readEntry<T extends RecordData | Allocation>(store: Storage, schema: z.ZodType<T>) {
  const { path } = store;
  let named: Stats;
  try {
    named = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!named.isFile() || named.nlink !== 1 || named.size > maxBytes || !privateEntry(named, 0o077))
    throw unavailable();
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const held = await fd.stat();
    if (
      !held.isFile() ||
      held.nlink !== 1 ||
      held.size !== named.size ||
      held.dev !== named.dev ||
      held.ino !== named.ino ||
      !privateEntry(held, 0o077)
    )
      throw unavailable();
    const buffer = Buffer.alloc(held.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    const end = await fd.stat();
    const current = await lstat(path);
    if (
      end.size !== held.size ||
      end.ctimeMs !== held.ctimeMs ||
      end.nlink !== 1 ||
      !current.isFile() ||
      current.ino !== held.ino ||
      current.dev !== held.dev ||
      current.ctimeMs !== end.ctimeMs
    )
      throw unavailable();
    const parsed = schema.parse(JSON.parse(buffer.toString("utf8")));
    if (parsed.subject !== store.subject(!!parsed.linked)) throw unavailable();
    await store.check();
    return parsed;
  } finally {
    await fd.close();
  }
}

async function publish(store: Storage, data: RecordData | Allocation, check: () => void | Promise<void>) {
  await store.check();
  const value = JSON.stringify(data);
  if (Buffer.byteLength(value) > maxBytes) throw unavailable();
  const temp = join(store.dir, `.${randomUUID()}.tmp`);
  const fd = await open(temp, "wx", 0o600);
  try {
    try {
      await fd.writeFile(value);
      await fd.sync();
    } finally {
      await fd.close();
    }
    await store.check();
    const checking = check();
    if (checking) {
      await checking;
      await store.check();
    }
    // Publish an already complete record without replacing even a concurrent first writer.
    await link(temp, store.path);
  } finally {
    await unlink(temp);
  }
  if (process.platform !== "win32") {
    const parent = await open(store.dir, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  }
  await store.check();
}

// A receipt proves only what Git created under the allocation lock. It grants no
// writer lease, historical reads or authority to publish the session binding.
async function allocationJournal(
  scope: Request,
  store: Storage,
  registration: string,
  authorize: () => void,
): Promise<(WorktreeJournal & { verify(): Promise<void>; finish(): Promise<void> }) | undefined> {
  const pending: Storage = {
    ...store,
    path: `${store.path}.alloc`,
    subject: (worktree) =>
      digest(
        JSON.stringify([
          "ocw/checkout-allocation/1",
          store.subject(worktree),
          scope.commandId,
          scope.copyIntent,
          scope.negotiated,
          scope.capture,
        ]),
      ),
  };
  const load = () => readEntry(pending, allocation);
  if (!scope.worktree) {
    if (await load()) throw unavailable();
    return undefined;
  }
  let proof: Allocation | null = null;
  const verify = async () => {
    if (!proof || JSON.stringify(await load()) !== JSON.stringify(proof)) throw unavailable();
  };
  return {
    authorize,
    async load() {
      proof = await load();
      if (!proof) return null;
      if (proof.registration !== registration || proof.linked.sessionId !== scope.sessionId)
        throw unavailable();
      return { identity: proof.linked, headSha: proof.headSha };
    },
    async save({ identity, headSha }, locked) {
      proof = allocation.parse({
        version: 1,
        subject: pending.subject(true),
        registration,
        linked: identity,
        headSha,
      });
      await publish(pending, proof, async () => {
        if ((await physical(scope.project)) !== registration) throw unavailable();
        await locked();
      });
    },
    verify,
    async finish() {
      await verify();
      await unlink(pending.path);
    },
  };
}

/** A historical diff may only read the original registration and checkout.
 * It never allocates a worktree, opens a writer lease or creates recovery state. */
export async function readCheckout(scope: CheckoutScope, current: () => boolean) {
  try {
    if (!scope.owner || !current()) throw unavailable();
    const store = await storage(scope, false);
    const record = await read(store);
    if (!record || (record.linked && record.linked.sessionId !== scope.sessionId)) throw unavailable();
    const check = async () => {
      if (
        !current() ||
        (await physical(scope.project)) !== record.registration ||
        JSON.stringify(await read(store)) !== JSON.stringify(record) ||
        !current()
      )
        throw unavailable();
    };
    await check();
    return { ...record, check };
  } catch {
    throw unavailable();
  }
}

/** Select, lease and bind before the first adapter effect. A resumed session keeps its original
 * observation even when Git now reports another commit. Historical unknown remains unknown. */
export async function bindCheckout(scope: Request, current: () => boolean): Promise<Selection> {
  let lease: CheckoutBinding | undefined;
  const check = () => {
    if (!current()) throw unavailable();
  };
  try {
    check();
    const registration = await physical(scope.project);
    const store = scope.owner ? await storage(scope, true) : undefined;
    const existing = store ? await read(store) : null;
    if (existing && (existing.registration !== registration || !!existing.linked !== scope.worktree))
      throw unavailable();
    const capture = !!store && scope.negotiated && scope.capture && !scope.resume;
    if (scope.worktree && !existing && (scope.resume || (scope.negotiated && !capture))) throw unavailable();
    const journal =
      store && !existing ? await allocationJournal(scope, store, registration, check) : undefined;
    check();
    const linked = scope.worktree
      ? await ensureSessionWorktree(scope.project, scope.sessionId, existing?.linked ?? undefined, journal)
      : undefined;
    check();
    const cwd = linked?.path ?? scope.project;
    lease = await reserveCheckout(cwd);
    const tree = lease.physical;
    if (
      existing &&
      (existing.tree.root !== tree.root || existing.tree.cwd !== tree.cwd || existing.tree.git !== tree.git)
    )
      throw unavailable();
    if (linked) {
      if (lease.revision.kind !== "commit" || lease.revision.sha !== linked.headSha) throw unavailable();
      await linked.assertSelected();
    }
    await lease.assertCurrent();
    if ((await physical(scope.project)) !== registration) throw unavailable();
    check();
    const { revision } = lease;
    const admission: CheckoutAdmission | null = existing
      ? existing.admission
      : !capture
        ? null
        : revision.kind === "commit"
          ? { kind: "commit", baseSha: revision.sha }
          : revision;
    const startCommandId = existing ? existing.startCommandId : capture ? scope.commandId : null;
    const binding =
      existing ??
      (store
        ? record.parse({
            version: 1,
            subject: store.subject(scope.worktree),
            registration,
            tree,
            linked: linked?.identity ?? null,
            admission,
            startCommandId,
          })
        : null);
    if (store && binding && !existing) {
      await journal?.verify();
      await publish(store, binding, check);
      await journal?.finish();
    }
    // Selection and the native writer claim may both yield. Confirm the protected record
    // under the lease and at each admission check before the adapter can mutate this tree.
    const assertBound = async () => {
      if (store && JSON.stringify(await read(store)) !== JSON.stringify(binding)) throw unavailable();
      check();
    };
    await assertBound();
    const report =
      capture && admission && startCommandId === scope.commandId
        ? { checkout: admission, startCommandId }
        : undefined;
    return {
      cwd,
      lease,
      assertBound,
      admission,
      ...(linked ? { linked } : {}),
      ...(report ? { report } : {}),
    };
  } catch (error) {
    await lease?.release();
    if (
      error instanceof Error &&
      (error.message === "checkout_busy" ||
        error.message === NO_GIT_WORKTREE_MESSAGE ||
        error.message.startsWith("the repository has no commits yet"))
    )
      throw error;
    throw unavailable();
  }
}
