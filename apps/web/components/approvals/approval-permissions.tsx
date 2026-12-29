"use client";
import {
  APPROVAL_SCOPE_LABELS,
  type ApprovalDetail,
  type ApprovalFeedback,
  Ok,
  RememberedApprovals,
} from "@ocw/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { ApprovalPushControl } from "@/components/settings/approval-push-control";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api, isApiError } from "@/lib/api";
import { approvalKeys } from "@/lib/approval-queries";
import { useAgents } from "@/lib/bots-queries";
import { clockFormat } from "@/lib/clock";
import { useDesktop } from "@/lib/desktop";
import { shortToolName } from "./tool-call-view";

const DATE = clockFormat("en", { dateStyle: "medium", timeStyle: "short" });

export function ApprovalDeviceAlerts({ desktop }: { desktop: boolean }) {
  return (
    <div className="grid gap-2 border-t pt-4">
      {desktop ? (
        <div className="grid gap-1">
          <h3 className="text-sm font-medium">Approval alerts</h3>
          <p className="text-[13px] leading-5 text-muted-foreground">
            While the desktop app is running, approval requests use your desktop notifications.
          </p>
        </div>
      ) : (
        <ApprovalPushControl />
      )}
      <Link
        href="/settings/notifications"
        className="flex items-center justify-self-start text-[13px] font-medium text-primary hover:underline max-lg:min-h-11"
      >
        Manage notifications and Do not disturb
      </Link>
    </div>
  );
}

export function MyApprovalPermissions() {
  const qc = useQueryClient();
  const desktop = useDesktop();
  const agents = useAgents();
  const list = useQuery({
    queryKey: ["approvals", "consents"],
    queryFn: ({ signal }) => api.get("/api/v1/me/approval-consents", { schema: RememberedApprovals, signal }),
    retry: false,
  });
  const listHeading = useRef<HTMLHeadingElement>(null);
  const revoke = useMutation({
    mutationFn: ({ id }: { id: string; trigger: HTMLButtonElement }) =>
      api.del(`/api/v1/me/approval-consents/${encodeURIComponent(id)}`),
    onSuccess: () => toast.success("Permission revoked"),
    onError: (err) =>
      toast.error(
        isApiError(err, 404)
          ? "This permission is no longer active."
          : "Couldn’t revoke permission. Try again.",
      ),
    onSettled: async (_, err, { trigger }) => {
      await qc.invalidateQueries({ queryKey: approvalKeys.all });
      const heading = listHeading.current;
      if (!heading || (err && !isApiError(err, 404))) return;
      const doc = trigger.ownerDocument;
      // A slow response must not move someone who already changed tabs.
      if (doc.activeElement === doc.body || doc.activeElement === trigger) heading.focus();
    },
  });
  return (
    <section className="grid min-w-0 gap-5" data-testid="my-approval-permissions">
      <div className="grid gap-1">
        <h2
          ref={listHeading}
          tabIndex={-1}
          className="font-semibold text-base focus-visible:ring-2 focus-visible:ring-ring"
        >
          Remembered approvals
        </h2>
        <p className="text-sm leading-5 text-muted-foreground">
          Only the exact action you approved can repeat. Revoking permission stops future repeats. It won’t
          undo completed actions.
        </p>
      </div>
      {list.isPending ? (
        <Skeleton className="h-20" />
      ) : list.isError ? (
        <div role="alert" className="flex items-center gap-3 text-sm">
          Couldn’t load permissions.
          <Button size="sm" variant="outline" className="max-lg:min-h-11" onClick={() => void list.refetch()}>
            Retry
          </Button>
        </div>
      ) : !list.data.items.length ? (
        <p className="text-sm text-muted-foreground">You have no active approvals for repeat actions.</p>
      ) : (
        <ul className="divide-y">
          {list.data.items.map((item) => {
            const bot = agents.data?.agents.find((b) => b.id === item.agentId);
            const name = shortToolName(item.tool);
            return (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="grid min-w-0 flex-1 basis-40 gap-1">
                  <Link
                    href={`/approvals/${item.approvalId}`}
                    className="flex min-w-0 items-center justify-self-start font-medium text-sm underline-offset-4 hover:underline [overflow-wrap:anywhere] max-lg:min-h-11 max-lg:min-w-11"
                  >
                    {bot ? `${bot.name} · ` : ""}
                    {name}
                  </Link>
                  <p className="text-[13px] text-muted-foreground">
                    {item.expiresAt
                      ? `Until ${DATE.format(new Date(item.expiresAt))}`
                      : item.scope === "always"
                        ? "Until revoked"
                        : APPROVAL_SCOPE_LABELS[item.scope]}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Approved {DATE.format(new Date(item.createdAt))}
                  </p>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="max-lg:min-h-11"
                  disabled={revoke.isPending}
                  aria-label={bot ? `Revoke ${name} for ${bot.name}` : `Revoke ${name}`}
                  onClick={(event) => revoke.mutate({ id: item.id, trigger: event.currentTarget })}
                >
                  Revoke
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <ApprovalDeviceAlerts desktop={!!desktop} />
      <p className="text-[13px] text-muted-foreground">
        Manage defaults on each connector. To change a scheduled task’s tools, edit the task in Tools → Jobs.
      </p>
    </section>
  );
}

/** The person reports what they already did. No tool runs from this surface. */
export function ApprovalOutcomeReport({ detail }: { detail: ApprovalDetail }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState<ApprovalFeedback["kind"] | null>(null);
  const save = useMutation({
    mutationFn: (value: ApprovalFeedback["kind"]) =>
      api.post(`/api/v1/approvals/${detail.id}/feedback`, {
        body: { kind: value, actionHash: detail.actionHash },
        schema: Ok,
      }),
    onSuccess: () => {
      toast.success("Outcome recorded");
      setKind(null);
    },
    onError: () => toast.error("Couldn’t record this outcome. Check the latest review."),
    onSettled: () => qc.invalidateQueries({ queryKey: approvalKeys.all }),
  });
  if (detail.status !== "applied") return null;
  return (
    <section className="mt-4 grid gap-2 border-t pt-4" data-testid="approval-outcome">
      <h3 className="font-medium text-sm">What happened afterwards?</h3>
      {detail.feedback ? (
        <p className="text-sm text-muted-foreground">
          {detail.feedback === "undone"
            ? "You reported undoing this action."
            : "You reported editing the result."}
        </p>
      ) : null}
      {kind ? (
        <div className="grid gap-2">
          <p className="text-sm leading-5">
            {kind === "edited"
              ? "Record that you changed this result?"
              : "Record that you already undid this action?"}{" "}
            This updates reliability and revokes matching repeat permissions. Nothing changes in the connected
            service.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              className="max-lg:min-h-11"
              disabled={save.isPending}
              onClick={() => save.mutate(kind)}
            >
              Record outcome
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="max-lg:min-h-11"
              disabled={save.isPending}
              onClick={() => setKind(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : detail.feedback !== "undone" ? (
        <div className="flex flex-wrap gap-2">
          {!detail.feedback ? (
            <Button size="sm" variant="outline" className="max-lg:min-h-11" onClick={() => setKind("edited")}>
              I edited the result
            </Button>
          ) : null}
          <Button size="sm" variant="outline" className="max-lg:min-h-11" onClick={() => setKind("undone")}>
            I undid the action
          </Button>
        </div>
      ) : null}
    </section>
  );
}
