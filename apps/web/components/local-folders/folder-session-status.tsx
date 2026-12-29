"use client";

import { FOLDER_LIMITS as L, type FolderSessionStatus as Status } from "@ocw/contracts";
import { Clock3, FolderCheck, LockKeyhole, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { dateTimeText } from "@/lib/clock";
import { FolderReviewActions } from "./folder-change-review";
import { useFolderStatus } from "./folder-status-provider";
import { FolderStopDialog } from "./folder-stop";
import { sourceHeld } from "./snapshot-api";

export function folderLabel(s: Status, now = Date.now()) {
  if (!s.releasedAt || s.phase !== "released") return "In use on server";
  switch (s.disposition) {
    case "pending":
      return s.expiresAt && Date.parse(s.expiresAt) <= now ? "Expired" : "Changes ready";
    case "discarded":
      return "Discarded";
    case "applied":
      return "Review complete";
    case "empty":
      return "No changes";
    case "expired":
      return "Expired";
    case "waiting":
      return "Checking server status";
  }
}
function elapsed(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (!minutes) return "less than a minute";
  return minutes < 60 ? minutes + " min" : Math.floor(minutes / 60) + " h " + (minutes % 60) + " min";
}
function line(s: Status, defensive: boolean) {
  if (defensive) return "Checking server status";
  if (s.returnFailed) return "A complete return could not be saved. Retry after checking the server.";
  switch (s.phase) {
    case "preparing":
      return !s.frozenAt ? "Preparing snapshot" : "Sending snapshot";
    case "staged":
      return "Checking the server copy";
    case "executing":
      return "Server work is active";
    case "closing":
      return "Waiting for server to stop";
    case "stopped":
      return "Saving returned changes";
    default:
      return null;
  }
}
const time = (iso: string) => dateTimeText(new Date(iso));
export function FolderSessionStatus({
  status: s,
  connected = true,
  now,
  service,
  origin,
  onRetry,
  onClose,
  retrying = false,
  review,
}: {
  status: Status;
  now: number;
  connected?: boolean;
  service: string;
  origin: string;
  onRetry: () => void;
  onClose: (action: "return" | "discard") => void;
  retrying?: boolean;
  review?: ReactNode;
}) {
  const operatorId = useId();
  const released = s.phase === "released" && !!s.releasedAt;
  const unavailable =
    !released && (!connected || (!!s.lastContactAt && now - Date.parse(s.lastContactAt) >= L.executionMs));
  const caption = line(s, unavailable);
  const label = folderLabel(s, now);
  const Icon = released ? FolderCheck : LockKeyhole;
  return (
    <section
      className="grid min-w-0 gap-2 rounded-lg border bg-background p-3 text-[13px] leading-[18px]"
      aria-label="Server copy"
      data-testid="folder-session-status"
    >
      <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Icon className="size-4 shrink-0" aria-hidden />
        <strong className="font-medium text-sm">{label}</strong>
        {caption ? <span className="text-muted-foreground">{caption}</span> : null}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
        <span className="wrap-anywhere">
          {service} · generation {s.generation}
        </span>
        <span title={s.baseline}>
          Baseline <code>{s.baseline.slice(0, 12)}</code>
        </span>
        <span className="inline-flex items-center gap-1">
          <Clock3 className="size-3.5" aria-hidden />
          {elapsed((s.releasedAt ? Date.parse(s.releasedAt) : now) - Date.parse(s.createdAt))}
        </span>
        {s.releasedAt ? (
          <span>
            Confirmed <time dateTime={s.releasedAt}>{time(s.releasedAt)}</time>
          </span>
        ) : (
          <span>
            Last contact{" "}
            {s.lastContactAt ? (
              <time dateTime={s.lastContactAt}>{time(s.lastContactAt)}</time>
            ) : (
              "not yet confirmed"
            )}
          </span>
        )}
      </div>
      {unavailable ? <p>The folder is still locked. Reconnect the server to verify it stopped.</p> : null}
      {released && !s.originReleasedAt ? (
        <p className="wrap-anywhere">
          Waiting for {origin} to confirm release. Reconnect it before editing here.
        </p>
      ) : null}
      {label === "Changes ready" ? (
        <>
          {s.expiresAt ? (
            <p>
              Server copy expires <time dateTime={s.expiresAt}>{time(s.expiresAt)}</time>.
            </p>
          ) : null}
          {!review ? <p className="wrap-anywhere">Review on {origin}</p> : null}
        </>
      ) : null}
      {review}
      {label === "Expired" ? (
        <p>The server review expired. Existing local recovery copies stay on the original computer.</p>
      ) : null}
      {sourceHeld(s) ? (
        <div className="flex flex-wrap items-center gap-2">
          {!released &&
          s.disposition !== "discarded" &&
          s.phase !== "closing" &&
          (s.phase !== "stopped" || s.returnFailed) ? (
            <Button className="min-h-11" variant="outline" onClick={() => onClose("return")}>
              {s.phase === "preparing" && !s.dispatchedAt
                ? "Cancel transfer"
                : s.returnFailed
                  ? "Retry return"
                  : "Return changes"}
            </Button>
          ) : null}
          {!released && s.dispatchedAt && s.disposition !== "discarded" ? (
            <Button className="min-h-11 text-destructive" variant="ghost" onClick={() => onClose("discard")}>
              Stop and discard
            </Button>
          ) : null}
          <Button className="min-h-11" variant="ghost" onClick={onRetry} disabled={retrying}>
            <RefreshCw className="size-4" />
            {retrying ? "Checking…" : "Retry status"}
          </Button>
          {unavailable || s.returnFailed ? (
            <a
              className="inline-flex min-h-11 items-center underline"
              href={"#" + operatorId}
              onClick={() => document.getElementById(operatorId)?.setAttribute("open", "")}
            >
              Operator guidance
            </a>
          ) : null}
        </div>
      ) : null}
      {unavailable || s.returnFailed ? (
        <details id={operatorId} className="text-muted-foreground">
          <summary className="inline-flex min-h-11 cursor-pointer items-center">Reconnect the server</summary>
          <p>
            Ask its operator to restart the same paired runtime with its private storage intact. Keep the
            server copy until the stop and return are verified. Then retry status.
          </p>
        </details>
      ) : null}
    </section>
  );
}
export function FolderStatusCard({
  status,
  originName,
  serviceName,
  serviceOnline,
}: {
  status: Status;
  originName?: string;
  serviceName?: string;
  serviceOnline?: boolean;
}) {
  const { devices, refresh, refreshing } = useFolderStatus();
  const [now, setNow] = useState(() => Date.now());
  const [intent, setIntent] = useState<"return" | "discard" | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  const server = devices.get(status.serviceDeviceId),
    source = devices.get(status.originDeviceId);
  const origin = originName ?? source?.name ?? "the original computer";
  return (
    <>
      <FolderSessionStatus
        status={status}
        now={now}
        service={serviceName ?? server?.name ?? "Paired server"}
        origin={origin}
        review={<FolderReviewActions status={status} now={now} origin={origin} />}
        connected={serviceOnline ?? server?.status !== "offline"}
        onRetry={() => void refresh()}
        retrying={refreshing}
        onClose={setIntent}
      />
      {intent && !status.releasedAt ? (
        <FolderStopDialog
          status={status}
          refresh={refresh}
          initialDiscard={intent === "discard"}
          close={() => setIntent(null)}
        />
      ) : null}
    </>
  );
}
export function SessionFolderStatus({
  id,
  serviceName,
  serviceOnline,
}: {
  id: string;
  serviceName: string;
  serviceOnline: boolean;
}) {
  const { bySession } = useFolderStatus();
  const snapshot = bySession.get(id);
  if (!snapshot) return null;
  return (
    <aside className="mx-3 mb-1 max-h-[35dvh] overflow-y-auto" aria-label="Local folder">
      <FolderStatusCard
        key={snapshot.preparationId}
        status={snapshot}
        serviceName={serviceName}
        serviceOnline={serviceOnline}
      />
    </aside>
  );
}
