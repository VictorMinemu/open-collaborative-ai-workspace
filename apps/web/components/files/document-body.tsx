"use client";
import { Download, FileText, Info, Loader2 } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

const reasons: Record<string, string> = {
  unavailable: "Preview needs the sandbox service",
  timeout: "This document took too long to convert.",
  too_large: "This document is too large to preview.",
  rate_limited: "You've previewed a lot of documents this hour. Try again later.",
  busy: "The server is busy converting documents. Try again in a moment.",
  update_pending: "The sandbox is updating. Try again shortly.",
};
export function DocumentBody({
  status,
  name,
  onDownload,
  onRetry,
  children,
}: {
  status: string;
  name: string;
  onDownload: () => void;
  onRetry?: () => void;
  children?: ReactNode;
}) {
  if (status === "ready")
    return (
      <>
        <p
          data-testid="document-preview-note"
          className="flex items-center gap-1 border-b px-3 py-1.5 text-muted-foreground text-xs"
        >
          <Info className="size-3" />
          PDF preview of the document. Download the original to edit it.
        </p>
        {children}
      </>
    );
  if (status === "converting")
    return (
      <div
        role="status"
        data-testid="document-converting"
        className="m-auto grid max-w-full justify-items-center gap-2 px-4 text-center"
      >
        <FileText className="size-12 text-muted-foreground" />
        <p className="max-w-full break-words font-semibold text-sm">Converting {name} to show it…</p>
        <p className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <Loader2 className="size-3 motion-safe:animate-spin" />
          This can take up to a minute.
        </p>
      </div>
    );
  return (
    <div
      data-testid={status === "unavailable" ? "document-no-sandbox" : "document-error"}
      className="m-auto grid justify-items-center gap-3 px-4 text-center"
    >
      <FileText className="size-6 text-muted-foreground" />
      <p className="font-semibold text-sm">{reasons[status] ?? "Couldn't show this document."}</p>
      {status === "unavailable" ? (
        <p className="text-muted-foreground text-[13px]">
          Ask an admin to turn on sandboxes, or download the file.
        </p>
      ) : null}
      <div className="flex gap-2">
        {onRetry && !["too_large", "rate_limited", "unavailable"].includes(status) ? (
          <Button variant="outline" size="sm" className="max-lg:min-h-11" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
        <Button variant="outline" size="sm" className="max-lg:min-h-11" onClick={onDownload}>
          <Download />
          Download
        </Button>
      </div>
    </div>
  );
}
