"use client";

import type { HrManager } from "@ocw/contracts";
import { UserPlus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { errorMessage } from "@/lib/api";
import { useAddHrManager, useHrManagers, useRemoveHrManager } from "@/lib/hr-queries";
import { useMembers } from "@/lib/queries";
import { HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";
import type { PickMember } from "./route-dialog";

export const ADMINS_ONLY_LINE = "Only admins can change HR managers.";

/**
 * HR managers (07.19 D-25, D-37): admins by role and members an admin added with an `hr.manage` user allow rule.
 * Only `rule.manage` holders (admins) add or remove (`canManageManagers` from `GET /hr/access`); the API decides
 * again on every call and answers the new list.
 */
export function HrManagersCard({ canManage }: { canManage: boolean }) {
  const managers = useHrManagers();
  const members = useMembers();
  const add = useAddHrManager();
  const remove = useRemoveHrManager();
  const [busy, setBusy] = useState<string | null>(null);

  if (managers.isPending) return <Skeleton className="h-40 rounded-2xl" />;
  if (managers.isError) {
    return (
      <HrSection title="HR managers" testId="hr-managers">
        <p role="alert" className="text-destructive text-sm">
          {errorMessage(managers.error)}
        </p>
      </HrSection>
    );
  }
  const taken = new Set(managers.data.map((m) => m.userId));
  const candidates = (members.data?.members ?? [])
    .filter((m) => m.status === "active" && !taken.has(m.userId))
    .map((m) => ({ userId: m.userId, displayName: m.displayName }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  const run = (userId: string, op: "add" | "remove") => {
    setBusy(userId);
    const mutation = op === "add" ? add : remove;
    mutation.mutate(userId, {
      onSuccess: () => toast.success(op === "add" ? "HR manager added" : "HR manager removed"),
      onSettled: () => setBusy(null),
    });
  };
  const failed = add.error ?? remove.error;
  return (
    <HrManagersView
      managers={managers.data}
      candidates={candidates}
      canManage={canManage}
      busy={busy}
      error={failed ? errorMessage(failed) : null}
      onAdd={(userId) => run(userId, "add")}
      onRemove={(userId) => run(userId, "remove")}
    />
  );
}

/** The markup (testable in node). `busy` is the person whose change is being saved, or false. */
export function HrManagersView({
  managers,
  candidates,
  canManage,
  busy,
  error,
  onAdd,
  onRemove,
}: {
  managers: readonly HrManager[];
  candidates: readonly PickMember[];
  canManage: boolean;
  busy: string | false | null;
  error: string | null;
  onAdd: (userId: string) => void;
  onRemove: (userId: string) => void;
}) {
  const [pick, setPick] = useState("");
  return (
    <HrSection
      title="HR managers"
      description="They run the month and edit people and settings. Admins always are."
      testId="hr-managers"
      bodyClassName="grid gap-4"
    >
      <ul className="grid divide-y rounded-xl border" aria-label="HR managers">
        {managers.map((m) => (
          <li key={m.userId} className="flex min-h-12 items-center justify-between gap-3 px-3.5 py-2">
            <span className="flex min-w-0 items-center gap-2 text-sm">
              <span className="truncate font-medium">{m.displayName}</span>
              <Badge variant={m.via === "role" ? "outline" : "brand"}>
                {m.via === "role" ? "Admin" : "Added"}
              </Badge>
            </span>
            {canManage && m.removable ? (
              <Button
                variant="ghost"
                className={TOUCH}
                disabled={busy === m.userId}
                onClick={() => onRemove(m.userId)}
              >
                {busy === m.userId ? <Spinner /> : null}
                Remove<span className="sr-only"> {m.displayName}</span>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {canManage ? (
        <form
          className="grid gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!pick) return;
            onAdd(pick);
            setPick("");
          }}
        >
          <Label htmlFor="hr-manager-pick">Add manager</Label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <select
              id="hr-manager-pick"
              value={pick}
              onChange={(e) => setPick(e.target.value)}
              className={NATIVE_SELECT}
            >
              <option value="">Choose a member</option>
              {candidates.map((c) => (
                <option key={c.userId} value={c.userId}>
                  {c.displayName}
                </option>
              ))}
            </select>
            <Button type="submit" className={`${TOUCH} shrink-0`} disabled={!pick || busy === pick}>
              {busy === pick && pick ? <Spinner /> : <UserPlus />}
              Add
            </Button>
          </div>
          {error ? (
            <p role="alert" className="text-[13px] text-destructive">
              {error}
            </p>
          ) : null}
        </form>
      ) : (
        <p className="text-muted-foreground text-sm">{ADMINS_ONLY_LINE}</p>
      )}
    </HrSection>
  );
}
