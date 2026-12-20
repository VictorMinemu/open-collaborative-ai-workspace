import type { ReactionSummary, ReactionUpdatedEvent } from "@ocw/contracts";
import type { QueryClient } from "@tanstack/react-query";

type Edits = { confirmed: ReactionSummary | null; pending: ReactionSummary[] };
const edits = new WeakMap<QueryClient, Map<string, Edits>>();

function key(meId: string, messageId: string, emoji: string) {
  return `${meId}:${messageId}:${emoji}`;
}

/** A live count supersedes local estimates, including an echoed removal with count zero.
 * If the viewer falls outside the first 20 names, keep their confirmed membership. */
export function reactionFromEvent(qc: QueryClient, ev: ReactionUpdatedEvent, meId: string) {
  const id = key(meId, ev.messageId, ev.emoji);
  const local = edits.get(qc);
  const entry = local?.get(id);
  local?.delete(id);
  const isMe = (member: ReactionUpdatedEvent["actor"]) => member.kind === "user" && member.id === meId;
  if (isMe(ev.actor)) return ev.added;
  if (ev.members.some(isMe)) return true;
  if (ev.count === ev.members.length) return false;
  return entry ? (entry.confirmed?.mine ?? false) : undefined;
}

function matches(current: ReactionSummary | undefined, expected: ReactionSummary) {
  if (expected.count === 0) return !current;
  return (
    current?.mine === expected.mine &&
    current.count === expected.count &&
    current.members.length === expected.members.length &&
    current.members.every((m, i) => m.kind === expected.members[i]?.kind && m.id === expected.members[i]?.id)
  );
}

/** Only in-flight writes for this viewer and chip can participate in a rollback. */
export function startReactionEdit(
  qc: QueryClient,
  meId: string,
  messageId: string,
  before: ReactionSummary | null,
  optimistic: ReactionSummary,
) {
  const id = key(meId, messageId, optimistic.emoji);
  let local = edits.get(qc);
  if (!local) {
    local = new Map();
    edits.set(qc, local);
  }
  const entry: Edits = local.get(id) ?? { confirmed: before, pending: [] };
  local.set(id, entry);
  entry.pending.push(optimistic);
  return (saved: boolean) => {
    if (local.get(id) !== entry) return;
    const position = entry.pending.indexOf(optimistic);
    if (position < 0) return;
    const latest = position === entry.pending.length - 1;
    if (saved) {
      entry.confirmed = optimistic.count ? optimistic : null;
      entry.pending.splice(0, position + 1);
    } else {
      entry.pending.splice(position, 1);
    }
    if (!entry.pending.length) local.delete(id);
    if (!latest || saved) return;
    const fallback = entry.pending.at(-1) ?? entry.confirmed;
    // A newer REST read may have replaced only one window while the write was pending.
    return (current: ReactionSummary | undefined) => (matches(current, optimistic) ? fallback : undefined);
  };
}
