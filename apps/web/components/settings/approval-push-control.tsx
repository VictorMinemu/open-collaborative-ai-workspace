"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellRing } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  approvalPushKey,
  approvalPushStatus,
  disableApprovalPush,
  enableApprovalPush,
  supportsApprovalPush,
} from "@/lib/approval-push";
import { notificationPermission } from "@/lib/os-notifications";

export function ApprovalPushControl({ onPermission }: { onPermission?: () => void }) {
  const [supported, setSupported] = useState<boolean | null>(null);
  useEffect(() => {
    setSupported(supportsApprovalPush());
  }, []);
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: approvalPushKey,
    queryFn: approvalPushStatus,
    enabled: supported === true,
    retry: false,
  });
  const change = useMutation({
    mutationFn: async () => {
      if (!status.data) return;
      if (status.data.enabled) await disableApprovalPush();
      else await enableApprovalPush(status.data.publicKey);
    },
    onSettled: async () => {
      onPermission?.();
      await qc.invalidateQueries({ queryKey: approvalPushKey });
    },
  });
  const denied = notificationPermission() === "denied";
  const active = status.data?.enabled === true;
  const hint =
    supported === false
      ? "Use a browser that supports push over HTTPS. On iPhone or iPad, add Tandem to your Home Screen and open it there."
      : denied
        ? "Allow notifications for this site in your browser settings."
        : status.isError
          ? "Couldn’t check this device. Try again."
          : active
            ? "This device receives an alert even when Tandem is closed. Approval details stay private."
            : "Get a private alert on this device even when Tandem is closed. Answering closes it everywhere.";
  return (
    <div className="flex flex-wrap items-center justify-between gap-3" data-testid="approval-push-control">
      <div className="min-w-0 flex-1 basis-52">
        <p className="text-sm font-medium">Approval alerts</p>
        <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{hint}</p>
        {change.isError && !denied ? (
          <p role="alert" className="mt-1 text-sm text-destructive">
            Couldn’t update alerts. Check your connection and try again.
          </p>
        ) : null}
      </div>
      {supported ? (
        <Button
          variant="outline"
          size="sm"
          className="max-lg:min-h-11"
          disabled={change.isPending || (!status.isError && !status.data) || (!active && denied)}
          onClick={() => (status.isError ? void status.refetch() : change.mutate())}
        >
          <BellRing />
          {status.isError
            ? "Retry"
            : change.isPending
              ? "Updating…"
              : active
                ? "Turn off alerts"
                : "Turn on alerts"}
        </Button>
      ) : null}
    </div>
  );
}
