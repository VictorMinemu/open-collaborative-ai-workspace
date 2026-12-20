import type { PresenceFrame, WorkActivity } from "@ocw/contracts";

/** One live connection of a user in a topic (D-03). */
export interface PresenceMember {
  userId: string;
  state: "online" | "away";
  activity?: WorkActivity;
}

/** topic → conn → member. Replaced (never mutated) on every change, so React selectors stay stable. */
export interface PresenceSnapshot {
  topics: Record<string, Record<string, PresenceMember>>;
  /** Only numbered Work Zone frames. A replacement socket starts with a clean snapshot. */
  generations?: Record<string, number>;
}

export type PresentUser = PresenceMember;

const same = (a: PresenceMember | undefined, b: PresenceMember) =>
  a?.userId === b.userId && a.state === b.state && a.activity === b.activity;

/** A numbered delta needs a snapshot from this subscription. Delayed snapshots, deltas
 * and unnumbered data cannot supersede a more recent authorized set. */
export function applyPresenceFrame(s: PresenceSnapshot, f: PresenceFrame): PresenceSnapshot {
  const current = s.topics[f.topic];
  const work = f.topic.startsWith("ws:");
  const generation = work ? f.generation : undefined;
  const prev = s.generations?.[f.topic];
  if (prev !== undefined && (generation === undefined || generation <= prev)) return s;
  if (generation !== undefined && !f.full && prev === undefined) return s;

  const next: Record<string, PresenceMember> = f.full ? {} : { ...current };
  let changed = false;
  for (const { conn, userId, state, activity } of f.entries) {
    if (state === "offline") {
      if (next[conn]) {
        delete next[conn];
        changed = true;
      }
      continue;
    }
    const member: PresenceMember = {
      userId,
      state,
      ...(work && activity && state === "online" ? { activity } : {}),
    };
    if (!same(current?.[conn], member)) changed = true;
    next[conn] = member;
  }
  if (f.full && (!current || Object.keys(current).length !== Object.keys(next).length)) changed = true;
  if (!changed && generation === undefined) return s;
  return {
    ...s,
    topics: changed ? { ...s.topics, [f.topic]: next } : s.topics,
    ...(generation === undefined ? {} : { generations: { ...s.generations, [f.topic]: generation } }),
  };
}

const priority: Record<WorkActivity, number> = { controlling: 0, viewing_diff: 1, typing: 2, following: 3 };
function rank(m: PresenceMember) {
  return m.state === "away" ? 5 : m.activity ? priority[m.activity] : 4;
}

/** Collapse tabs per user. Ordinary chat still sorts active before away, retaining its stable order. */
export function aggregatePresence(conns: Record<string, PresenceMember> | undefined): PresentUser[] {
  const byUser = new Map<string, PresentUser>();
  for (const m of Object.values(conns ?? {})) {
    const prev = byUser.get(m.userId);
    if (!prev || rank(m) < rank(prev)) byUser.set(m.userId, m);
  }
  return [...byUser.values()].sort((a, b) => rank(a) - rank(b));
}
