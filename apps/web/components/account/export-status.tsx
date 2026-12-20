"use client";

import type { PersonalExportExclusion, PersonalExportStatus } from "@ocw/contracts";
import { CircleCheck, Clock3, Download } from "lucide-react";
import type { ReactNode } from "react";
import { formatBytes } from "@/components/chat/attachments/files";
import { Button } from "@/components/ui/button";
import { reviewDate } from "@/lib/delegation-queries";

const reason: Record<PersonalExportExclusion, string> = {
  unverified: "Unverified origin",
  restricted: "Restricted",
  sensitive: "Sensitive",
  other_author: "Other authors",
  unsupported: "Unsupported format",
};
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(5rem,0.38fr)_1fr] gap-x-2 gap-y-1 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="wrap-anywhere">{children}</dd>
    </div>
  );
}
function DateTime({ value }: { value: string }) {
  return <time dateTime={value}>{reviewDate(value)}</time>;
}
const terminal = {
  changed: "An item changed. Prepare a new copy.",
  failed: "We couldn’t prepare this copy. Try again.",
  cancelled: "Copy removed.",
  expired: "Your copy expired. Prepare a new copy.",
  cleanup: "Access ended. The remaining files are being removed.",
};
type StatusProps = {
  value: PersonalExportStatus;
  busy: boolean;
  requested: boolean;
  installed?: boolean;
  cancel: () => void;
  download: () => void;
};
export function CopyStatus({ value, busy, requested, cancel, download, installed }: StatusProps) {
  if ("reason" in value)
    return (
      <div role="status" className="rounded-lg border bg-muted/30 p-3">
        <p className="font-medium">{terminal[value.status]}</p>
        {value.status !== "cleanup" ? (
          <p className="mt-1 text-muted-foreground text-xs">
            Access has ended. File removal may continue in the background.
          </p>
        ) : null}
      </div>
    );
  const ready = value.status === "ready",
    sent = ready && (value.transfer === "started" || value.transfer === "claimed"),
    interrupted = ready && (value.transfer === "failed" || value.transfer === "disconnected");
  return (
    <section className="grid min-w-0 gap-4">
      <div role="status">
        {ready ? (
          <h3 className="flex items-center gap-2 text-base font-medium">
            <CircleCheck className="size-5 text-primary" aria-hidden />
            Ready to download
          </h3>
        ) : (
          <>
            <h3 className="flex items-center gap-2 text-base font-medium">
              <Clock3 className="size-5" aria-hidden />
              Preparing your copy
            </h3>
            <p className="mt-1 text-muted-foreground">
              {value.status === "queued"
                ? "Waiting for a progress update"
                : `${value.completed} of ${value.included} items processed`}
            </p>
          </>
        )}
      </div>
      <dl className="grid min-w-0 gap-2 rounded-lg border p-3">
        <Fact label="Cutoff">
          <DateTime value={value.cutoff} />
        </Fact>
        <Fact label="Included">
          {value.included} {value.included === 1 ? "item" : "items"}
        </Fact>
        <Fact label="Excluded">
          {value.excluded.length ? (
            <ul>
              {value.excluded.map(({ reason: key, count }) => (
                <li key={key}>
                  {reason[key]} · {count}
                </li>
              ))}
            </ul>
          ) : (
            "None"
          )}
        </Fact>
        {ready ? (
          <>
            <Fact label="ZIP size">{formatBytes(value.bytes)}</Fact>
            <Fact label="Expires">
              <DateTime value={value.expiresAt} />
            </Fact>
            <Fact label="SHA-256">
              <code className="break-all text-xs">{value.sha256}</code>
            </Fact>
          </>
        ) : null}
      </dl>
      {ready && value.requiresOriginalSession ? (
        <p>
          Downloads are only available in the session that prepared this copy. Remove it to prepare another.
        </p>
      ) : ready && interrupted ? (
        <p role="alert">The transfer stopped. Request a new download to start again.</p>
      ) : ready && installed && (sent || requested || value.transfer === "completed") ? (
        <p role="status" className="font-medium">
          {requested
            ? "ZIP saved"
            : sent
              ? "Saving ZIP…"
              : "The server sent the ZIP. Check the destination you chose."}
        </p>
      ) : ready && (sent || requested || value.transfer === "completed") ? (
        <div role="status">
          <p className="font-medium">Download requested</p>
          <p className="text-muted-foreground">
            {value.transfer === "completed" ? "The server sent the ZIP. " : ""}Check your browser’s downloads
            to confirm it was saved.
          </p>
        </div>
      ) : null}
      <p className="text-muted-foreground text-xs leading-5">
        Removing the copy ends access immediately. File removal may continue in the background.
      </p>
      <div className="flex flex-wrap gap-2">
        {ready && !value.requiresOriginalSession ? (
          <Button disabled={busy || sent} className="max-lg:min-h-11" onClick={download}>
            <Download aria-hidden />
            {interrupted ? "Request another download" : "Download ZIP"}
          </Button>
        ) : null}
        <Button disabled={busy} variant="outline" className="max-lg:min-h-11" onClick={cancel}>
          {ready ? "Remove copy" : "Cancel preparation"}
        </Button>
      </div>
    </section>
  );
}
