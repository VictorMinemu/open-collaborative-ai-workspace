"use client";

import type { SharedFileRef } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { sharedFilePath } from "@/lib/file-refs";
import { sharedDetail } from "@/lib/file-sharing-queries";
import { useRealtimeStatus } from "@/lib/realtime";
import { readLease, useShareScope } from "@/lib/shared-visibility";

/** A stored message can only nominate a projection. Resolve its name again
 * for this viewer. Do not render a stale title, hidden count or missing chip. */
export function SharedFileChip({ target }: { target: SharedFileRef }) {
  const qc = useQueryClient(),
    scope = useShareScope(),
    status = useRealtimeStatus();
  const { itemId, version, generation } = target;
  const key = scope && status === "open" ? scope + sharedFilePath(target) : null;
  const [current, setCurrent] = useState<{ key: string; name: string }>();
  useEffect(() => {
    if (!key) return;
    const { release, signal } = readLease(qc);
    const ref = { root: "shared" as const, itemId, generation, version };
    void sharedDetail(ref, signal)
      .then((file) => {
        if (!signal.aborted && sharedFilePath(file.ref) === sharedFilePath(ref))
          setCurrent({ key, name: file.name });
      })
      .catch(() => {
        if (!signal.aborted) setCurrent(undefined);
      });
    return release;
  }, [key, itemId, generation, version, qc]);
  if (!key || current?.key !== key) return null;
  return (
    <Link
      href={sharedFilePath(target)}
      prefetch={false}
      className="inline-flex min-h-9 min-w-0 max-w-full items-center gap-1.5 rounded-lg border bg-background px-2 py-1 text-sm hover:bg-muted focus-visible:ring-2 max-lg:min-h-11"
    >
      <FileText aria-hidden className="size-4 shrink-0" />
      <bdi className="truncate">{current.name}</bdi>
    </Link>
  );
}
