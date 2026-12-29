"use client";

import type { FolderExportPreview } from "@ocw/contracts/folder-native";
import { FileCheck2, Server } from "lucide-react";
import { timeText } from "@/lib/clock";

export function FolderSnapshotPreview({ preview: p }: { preview: FolderExportPreview }) {
  const { selection: s, exclusions: e } = p;
  return (
    <div className="grid min-w-0 gap-4 text-sm" data-testid="folder-transfer-preview">
      <div className="grid gap-2 rounded-lg border bg-muted/30 p-3">
        <div className="flex items-start gap-2">
          <FileCheck2 aria-hidden className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0">
            <p className="break-words font-medium">{p.alias}</p>
            <p>{s.source.kind === "git" ? `Git revision · ${s.source.ref}` : "Folder archive"}</p>
            {p.commit ? <code className="block break-all text-xs">{p.commit}</code> : null}
            <p>
              {p.files} {p.files === 1 ? "file" : "files"} · {p.bytes.toLocaleString()} bytes
            </p>
          </div>
        </div>
        <div className="flex items-start gap-2 border-t pt-2">
          <Server aria-hidden className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0">
            <p className="break-words font-medium">{p.serviceName}</p>
            <p className="break-words">
              {s.runtime === "codex" ? "Codex" : "Claude Code"} · {s.model}
            </p>
            <p>Workspace account · Workspace usage limits apply.</p>
          </div>
        </div>
      </div>
      <p>
        You and the server owner, <strong>{p.serviceOwnerName}</strong>, can view the session.{" "}
        {p.administrators} {p.administrators === 1 ? "administrator has" : "administrators have"} audited
        access.
      </p>
      <div className="grid gap-1">
        <p className="font-medium">Excluded from this copy</p>
        <p className="text-muted-foreground">
          {e.protected} protected · {e.binary} binary · {e.unsafe} unsupported
        </p>
      </div>
      <div>
        <p className="font-medium">Baseline SHA-256</p>
        <code className="block break-all text-xs">{p.baseline}</code>
      </div>
      <p>
        Tandem keeps this folder in use until the server stops and returns the work or you discard it.
        Returned changes stay available for 7 days for review on this computer.
      </p>
      <p className="text-muted-foreground">
        This preview expires at{" "}
        <time dateTime={new Date(p.expiresAt).toISOString()}>{timeText(new Date(p.expiresAt))}</time>. Confirm
        the same details on this computer to send.
      </p>
    </div>
  );
}
