"use client";

import { Download, File } from "lucide-react";
import { formatBytes } from "@/components/chat/attachments/files";
import { Button } from "@/components/ui/button";

/**
 * A file the viewer does not show (UI-SPEC § 3.2, other): an unknown type, or a text file over the preview limit. The
 * sandbox preview's block, with Download as the way to open it.
 */
export function NoPreviewBody({
  reason,
  size,
  onDownload,
}: {
  reason: "type" | "too_large";
  size?: number;
  onDownload: () => void;
}) {
  const text =
    reason === "too_large"
      ? `This file is too large to show here${size === undefined ? "" : ` (${formatBytes(size)})`}. Download it to open it.`
      : "No preview for this file type.";
  return (
    <div data-testid="no-preview-body" className="min-h-0 flex-1 overflow-y-auto">
      <div className="grid justify-items-start gap-3 px-6 py-6">
        <File aria-hidden className="size-6 text-muted-foreground" />
        <p className="text-[13px] text-muted-foreground">{text}</p>
        <Button variant="outline" size="sm" className="max-md:h-11" onClick={onDownload}>
          <Download aria-hidden /> Download
        </Button>
      </div>
    </div>
  );
}
