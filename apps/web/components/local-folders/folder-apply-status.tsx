"use client";

import type { FolderSessionStatus } from "@ocw/contracts";
import type { FolderAppliedSelection, FolderComparison } from "@ocw/contracts/folder-native";
import { CheckCircle2, Clock3, TriangleAlert } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { dateTimeText } from "@/lib/clock";
import { changeName } from "./folder-conflict";
import { type Decisions, reviewSelection } from "./review-api";

const unresolved = (preview: FolderComparison) =>
  preview.items.filter((i) => i.status !== "applied" && i.status !== "kept").length;
export function ApplyControls({
  preview,
  choices,
  viewed,
  now,
  pending,
  cancelling = false,
  cancel,
  apply,
  blocked = false,
}: {
  preview: FolderComparison;
  choices: Decisions;
  viewed: ReadonlySet<string>;
  now: number;
  pending: boolean;
  cancelling?: boolean;
  cancel: () => void;
  apply: () => void;
  blocked?: boolean;
}) {
  const current = now < preview.validUntil;
  const valid = useMemo(
    () => current && !!reviewSelection(preview, choices, viewed, preview.validUntil - 1),
    [current, choices, viewed, preview],
  );
  const removed = [...choices.values()].filter((c) => c.decision === "apply" && c.remove).length;
  return (
    <div className="grid min-w-0 shrink-0 gap-2 border-t pt-3 text-sm md:flex md:items-center md:justify-between">
      <div className="grid gap-1">
        <p role="status" className="font-medium">
          {choices.size} selected · {removed} removed · {unresolved(preview) - choices.size} unresolved
        </p>
        <p className="text-[13px] leading-[18px]">
          Save unsaved editor changes first. An open editor may save a later version to recovery.
        </p>
        {!valid && choices.size > 0 && current ? (
          <p role="alert">Check your choices. Copy names must be new and distinct.</p>
        ) : null}
      </div>
      {pending ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <span role="status">
            {cancelling ? "Stopping at the next safe boundary…" : "Checking and applying files…"}
          </span>
          <Button variant="outline" className="min-h-11" onClick={cancel} disabled={cancelling}>
            Cancel remaining
          </Button>
        </div>
      ) : (
        <Button className="min-h-11 shrink-0" disabled={blocked || !valid} onClick={apply}>
          Apply selected
        </Button>
      )}
    </div>
  );
}
const labels = {
  applied: "Applied",
  kept: "Kept local",
  conflict: "Conflict",
  pending: "Pending",
  failed: "Failed",
};
export function FolderApplyStatus({
  preview,
  result,
  compare,
  recovery,
  synced = false,
}: {
  preview: FolderComparison;
  result: FolderAppliedSelection;
  compare: () => void;
  recovery: ReactNode;
  synced?: boolean;
}) {
  const items = new Map(preview.items.map((i) => [i.itemId, i]));
  const waiting = result.pendingSync && !synced;
  const completed = result.receipt.items.filter(
    (r) => r.outcome === "applied" || r.outcome === "kept",
  ).length;
  const remaining = unresolved(preview) - completed;
  return (
    <div className="grid min-w-0 gap-3 text-sm" data-testid="folder-apply-status">
      <p role="status" className="font-medium">
        {waiting
          ? "Checking applied files"
          : remaining
            ? completed + " completed · " + remaining + " unresolved"
            : "Review complete"}
      </p>
      {waiting ? (
        <p>
          Reconnect this computer to confirm the receipt. Compare again to check the saved files before
          retrying anything.
        </p>
      ) : null}
      <ul className="grid divide-y rounded-lg border">
        {result.receipt.items.map(({ itemId, outcome }) => {
          const item = items.get(itemId);
          const Icon =
            outcome === "applied" || outcome === "kept"
              ? CheckCircle2
              : outcome === "pending"
                ? Clock3
                : TriangleAlert;
          return (
            <li key={itemId} className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2">
              <Icon className="size-4 shrink-0" aria-hidden />
              <span>{labels[outcome]}</span>
              <code className="wrap-anywhere min-w-0 text-[13px]">
                {item ? changeName(item.change) : "Unavailable"}
              </code>
            </li>
          );
        })}
      </ul>
      <p>
        Check recovery copies for an older version or a late editor save. Local copies stay on this computer
        after server expiry.
      </p>
      <div className="flex flex-wrap gap-2">
        {remaining || waiting ? (
          <Button className="min-h-11" variant="outline" onClick={compare}>
            Compare again
          </Button>
        ) : null}
        {remaining && !waiting ? (
          <Button className="min-h-11" onClick={compare}>
            Retry remaining
          </Button>
        ) : null}
        {recovery}
      </div>
    </div>
  );
}

export function DiscardWarning({
  status,
  origin,
  confirm,
  cancel,
  pending,
}: {
  status: FolderSessionStatus;
  origin: string;
  confirm: () => void;
  cancel: () => void;
  pending: boolean;
}) {
  const end = status.expiresAt;
  return (
    <div className="grid gap-4 text-sm">
      <p className="wrap-anywhere">
        Discard returned changes for {origin}, generation {status.generation} (result{" "}
        {status.resultId?.slice(0, 8)})?
        {end ? (
          <>
            {" "}
            The server copy expires <time dateTime={end}>{dateTimeText(new Date(end))}</time>.
          </>
        ) : null}
      </p>
      <p>
        Unapplied changes will be lost. Files already applied and local recovery copies will stay on the
        original computer.
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" className="min-h-11" disabled={pending} onClick={cancel}>
          Cancel
        </Button>
        <Button variant="destructive" className="min-h-11" disabled={pending} onClick={confirm}>
          Confirm discard
        </Button>
      </div>
    </div>
  );
}
