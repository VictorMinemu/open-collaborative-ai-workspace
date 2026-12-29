import { useSyncExternalStore } from "react";

/** One value of the whole page that parts of it draw from, outside any query or provider (ADR-0163). */
export function pageValue<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  const get = () => value;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  return {
    get,
    set(next: T): void {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of [...listeners]) listener();
    },
    /** The value now, and again when it changes. The server always draws the initial one. */
    use: (): T => useSyncExternalStore(subscribe, get, () => initial),
  };
}
