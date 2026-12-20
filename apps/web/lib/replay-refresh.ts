import type { TopicFrame } from "@ocw/realtime-client";
import type { Query, QueryClient, QueryFilters } from "@tanstack/react-query";

/**
 * One parsed frame may reach multiple subscribers in the same client.
 * Keep each consumer's bookkeeping independent and release it with the cache.
 */
export function oncePerClient() {
  const seen = new WeakMap<QueryClient, WeakSet<TopicFrame>>();
  return (qc: QueryClient, frame: TopicFrame) => {
    let delivered = seen.get(qc);
    if (!delivered) {
      delivered = new WeakSet();
      seen.set(qc, delivered);
    }
    if (delivered.has(frame)) return false;
    delivered.add(frame);
    return true;
  };
}

// Replayed frames arrive in separate browser tasks. Cancel outdated responses
// immediately. An 80 ms quiet period groups adjacent updates, and a busy stream
// still gets a read every half second. Only the original cached query can run.
const pending = new WeakMap<Query, { first: number; timer: ReturnType<typeof setTimeout> }>();

/** For ordinary changes only. Access loss must still discard protected data synchronously. */
export function refreshAfterReplay(qc: QueryClient, match: QueryFilters, requireRead?: () => boolean) {
  // Invalidation alone can join a request that started before the event when
  // there is no cached data. Cancelling it also preserves any mounted editors.
  void qc.cancelQueries(match);
  void qc.invalidateQueries({ ...match, refetchType: "none" });
  for (const query of qc.getQueryCache().findAll(match)) {
    const queued = pending.get(query);
    if (queued) clearTimeout(queued.timer);
    if (!query.isActive()) {
      pending.delete(query);
      continue;
    }
    const now = Date.now();
    const first = queued?.first ?? now;
    const delay = Math.max(0, Math.min(80, first + 500 - now));
    const timer = setTimeout(() => {
      pending.delete(query);
      void qc.refetchQueries(
        {
          queryKey: query.queryKey,
          exact: true,
          type: "active",
          // A live cache patch can clear isInvalidated without reading viewer-specific data.
          predicate: (q) => q === query && (requireRead ? requireRead() : q.state.isInvalidated),
        },
        { cancelRefetch: false },
      );
    }, delay);
    pending.set(query, { first, timer });
  }
}
