// Compare live observations before discarding the identifiers. This is a
// functional assertion shared by the disposable API and Electron fixtures.
// It has no credentials or installation authority.
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const id = z.uuid();
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const lease = z.strictObject({
  pid: z.int().positive(),
  instance: id,
  device: id,
  session: id,
  waiting: id,
  approval: id,
  mode: z.literal("plan"),
  base: sha,
});
const snapshot = z.array(z.strictObject({ sessionId: id, localSeq: z.int().positive() })).length(2);
const trace = z.strictObject({
  runtime: z.enum(["claude-code", "codex"]),
  start: lease,
  restored: lease,
  head: sha,
  status: z.literal("running"),
  approval: z.literal("pending"),
  inventory: z.array(id).length(2),
  prior: snapshot,
  resumed: snapshot,
  competing: z.strictObject({
    choices: z.tuple([z.literal("copy"), z.literal("retry"), z.literal("cancel")]),
    copied: z.literal(true),
    originalLaunches: z.literal(1),
    copyLaunches: z.literal(1),
  }),
  queue: z.tuple([id, id, id]),
  executed: z.tuple([id, id]),
  completed: z.tuple([id, id]),
  acknowledged: z.literal(2),
  seq: z.array(z.int().positive()).min(2).max(10000),
  rejected: id,
  retired: z.strictObject({
    memberDenied: z.literal(true),
    deviceDenied: z.literal(true),
    staleDispatches: z.literal(0),
    cachedCommands: z.literal(0),
  }),
});
const unavailable = () => new Error("Desktop continuity unavailable");
function check(ok: unknown) {
  if (!ok) throw unavailable();
}

export function compareContinuity(input: unknown) {
  try {
    const row = trace.parse(input);
    check(isDeepStrictEqual(row.start, row.restored));
    const { session, waiting, base } = row.start;
    check(session !== waiting && base !== row.head);
    for (const current of [session, waiting]) {
      check(row.inventory.includes(current));
      const cursor = row.prior.find((item) => item.sessionId === current);
      check(cursor && row.resumed.some((item) => isDeepStrictEqual(item, cursor)));
    }
    const [first, rejected, follow] = row.queue;
    check(new Set(row.queue).size === 3 && row.rejected === rejected);
    check(isDeepStrictEqual(row.executed, [first, follow]) && isDeepStrictEqual(row.completed, row.executed));
    check(row.seq.every((n, i) => i === 0 || row.seq[i - 1]! < n));
    return { runtime: row.runtime, writers: 1, copies: 1, completed: 2, rejected: 1, approvals: 1 };
  } catch {
    throw unavailable();
  }
}
