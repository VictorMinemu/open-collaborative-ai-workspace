"use client";

import type { SavedQuota } from "@ocw/contracts";
import { formatBytes } from "@/components/chat/attachments/files";
import { QuotaMeter } from "@/components/sandbox/quota-meter";
import { cn } from "@/lib/utils";

/** From this share of either limit the line turns amber and starts with "Almost full: " (UI-SPEC § 12). */
const NEAR = 0.9;

const count = (n: number) => n.toLocaleString("en-US");

/**
 * The Saved quota sentence (D-07, UI-SPEC § 12): "{used} of {max} · {n} of {max} files" in the sandbox meter's units,
 * `near` from 90 % of the bytes or of the files. The limits come from the server (the bytes limit is overridable).
 */
export function quotaLine(quota: SavedQuota): { text: string; near: boolean; used: string; max: string } {
  const used = formatBytes(quota.usedBytes);
  const max = formatBytes(quota.maxBytes);
  const near =
    (quota.maxBytes > 0 && quota.usedBytes >= quota.maxBytes * NEAR) ||
    (quota.maxCount > 0 && quota.usedCount >= quota.maxCount * NEAR);
  const line = `${used} of ${max} · ${count(quota.usedCount)} of ${count(quota.maxCount)} files`;
  return { text: near ? `Almost full: ${line}` : line, near, used, max };
}

/**
 * The Saved quota line (`data-testid="saved-quota"`): the 6 px meter (`aria-label="Saved files storage"`) over the 12 px
 * sentence, amber from 90 %. Shown at the bottom of the tree pane while Saved is expanded, on the Saved panel and as the
 * last row of the Saved level on phones; the host gives the padding and border.
 */
export function SavedQuotaLine({ quota, className }: { quota: SavedQuota; className?: string }) {
  const line = quotaLine(quota);
  return (
    <div
      data-testid="saved-quota"
      data-near={line.near || undefined}
      className={cn("grid gap-1.5", className)}
    >
      <QuotaMeter
        used={quota.usedBytes}
        max={quota.maxBytes}
        label="Saved files storage"
        valueText={`${line.used} of ${line.max}`}
      />
      <p
        className={cn(
          "text-[12px] tabular-nums",
          line.near ? "text-amber-800 dark:text-amber-300" : "text-muted-foreground",
        )}
      >
        {line.text}
      </p>
    </div>
  );
}
