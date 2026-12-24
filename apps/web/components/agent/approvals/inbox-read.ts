"use client";

import { Id, INBOX_LIMIT } from "@ocw/contracts";
import { useEffect, useState } from "react";
import { useMe } from "@/lib/queries";

// A local reading aid only. Nothing here mutates a decision, notice or pending count.
// Keep room for one previous page if new requests temporarily displace older ones.
const limit = INBOX_LIMIT * 2;

export function readMarkers(raw: string | null): ReadonlySet<string> {
  if (!raw || raw.length > limit * 40) return new Set();
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value) && value.length <= limit && value.every((id) => Id.safeParse(id).success))
      return new Set<string>(value);
  } catch {
    // Invalid local data is treated as unread.
  }
  return new Set();
}

export function updateMarkers(current: ReadonlySet<string>, ids: string[], read: boolean) {
  const next = new Set(current);
  for (const id of ids) {
    next.delete(id);
    if (read) next.add(id);
  }
  return new Set([...next].slice(-limit));
}

export function useInboxRead() {
  const me = useMe({ enabled: false });
  const key =
    me.data && !me.isError ? `ocw.approvals.read.v1/${me.data.organization.id}/${me.data.user.id}` : null;
  const [saved, setSaved] = useState<{ key: string; ids: ReadonlySet<string> } | null>(null);

  useEffect(() => {
    if (!key) return;
    function sync(event?: StorageEvent) {
      if (!key || (event?.key && event.key !== key)) return;
      try {
        setSaved({ key, ids: readMarkers(window.localStorage.getItem(key)) });
      } catch {
        setSaved({ key, ids: new Set() });
      }
    }
    sync();
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key]);

  if (!key || saved?.key !== key) return null;
  return {
    ids: saved.ids,
    mark(ids: string[], read: boolean) {
      const next = updateMarkers(saved.ids, ids, read);
      setSaved({ key, ids: next });
      try {
        window.localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        // Storage may be blocked. Keep the current view usable until it unmounts.
      }
    },
  };
}
