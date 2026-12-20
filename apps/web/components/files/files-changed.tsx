"use client";
import type { SandboxTurnChange } from "@ocw/contracts";
import { useQuery } from "@tanstack/react-query";
import { Download, FilePen, GitCompareArrows, Undo2 } from "lucide-react";
import dynamic from "next/dynamic";
import { useId, useState } from "react";
import { toast } from "sonner";
import { formatBytes } from "@/components/chat/attachments/files";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/panel-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useMediaQuery } from "@/hooks/use-media-query";
import { isApiError } from "@/lib/api";
import { useSandboxText } from "@/lib/files-queries";
import {
  canRestoreSnapshot,
  fetchSnapshotFile,
  useRestoreSandboxFiles,
  useSandboxTurnChanges,
} from "@/lib/snapshot-queries";
import { shortAge } from "@/lib/utils";

const MemoryDiff = dynamic(() => import("@/components/memory/memory-diff"), {
  ssr: false,
  loading: () => <Skeleton className="h-52" />,
});
const badges = {
  added: ["A", "Added", "success"],
  modified: ["M", "Changed", "warning"],
  deleted: ["D", "Deleted", "destructive"],
  renamed: ["R", "Moved", "outline"],
} as const;
type Turn = { agentId: string; eventId: string; name: string; time?: string };
const filename = (path: string) => path.split("/").at(-1) ?? path;
function sizes(row: SandboxTurnChange) {
  if (row.before === undefined) return "new · " + formatBytes(row.after ?? 0);
  if (row.after === undefined) return "was " + formatBytes(row.before);
  return formatBytes(row.before) + " → " + formatBytes(row.after);
}
export function ChangeBadge({ kind }: { kind: SandboxTurnChange["kind"] }) {
  const [code, label, variant] = badges[kind];
  return (
    <Badge variant={variant} className="font-mono">
      <span aria-hidden>{code}</span>
      <span className="sr-only">{label}</span>
    </Badge>
  );
}

function undoDescription(row: SandboxTurnChange, name: string) {
  switch (row.kind) {
    case "added":
      return filename(row.path) + " was created in this turn. Restoring removes it.";
    case "renamed":
      return "It moves back to " + row.oldPath + ".";
    case "deleted":
      return "It comes back as it was before " + name + "’s turn.";
    case "modified":
      return "It goes back to how it was before " + name + "’s turn.";
  }
}

export function RestoreFilesDialog({
  turn,
  rows,
  close,
  done,
}: {
  turn: Turn;
  rows: SandboxTurnChange[];
  close: () => void;
  done: () => void;
}) {
  const restore = useRestoreSandboxFiles(turn.agentId, turn.eventId);
  const one = rows.length === 1 ? rows[0] : undefined;
  const label = one ? filename(one.path) : rows.length + " files";
  const added = rows.some((row) => row.kind === "added");
  function confirm() {
    restore.mutate(rows, {
      onSuccess: () => {
        toast.success("Restored " + label + ".");
        done();
      },
    });
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !restore.isPending) close();
      }}
    >
      <DialogContent data-testid="restore-files-dialog" showClose={!restore.isPending}>
        <DialogHeader>
          <DialogTitle>Restore {label}?</DialogTitle>
          <DialogDescription>
            {one
              ? undoDescription(one, turn.name)
              : "These files go back to how they were before " +
                turn.name +
                "’s turn." +
                (added ? " Files created during that turn will be removed." : "")}
          </DialogDescription>
        </DialogHeader>
        {!one || restore.isError ? (
          <DialogBody>
            {!one ? (
              <ul className="space-y-1 break-all font-mono text-xs">
                {rows.slice(0, 6).map((row) => (
                  <li key={row.path}>{row.path}</li>
                ))}
                {rows.length > 6 ? <li>and {rows.length - 6} more</li> : null}
              </ul>
            ) : null}
            {restore.isError ? (
              <p role="alert" className="text-destructive text-sm">
                {isApiError(restore.error, 409)
                  ? label + " changed just now. Look at it again, then restore."
                  : isApiError(restore.error, 0)
                    ? "You’re offline. Reconnect and try again."
                    : "Couldn’t restore the files. Try again."}
              </p>
            ) : null}
          </DialogBody>
        ) : null}
        <DialogFooter className="max-lg:[&_button]:min-h-11">
          <Button variant="outline" disabled={restore.isPending} onClick={close}>
            Cancel
          </Button>
          <Button
            variant={rows.every((row) => row.kind === "added") ? "destructive" : "default"}
            disabled={restore.isPending}
            onClick={confirm}
          >
            {restore.isPending ? "Restoring…" : "Restore"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function asText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
function SnapshotDiffDialog({
  turn,
  row,
  close,
  restore,
}: {
  turn: Turn;
  row: SandboxTurnChange;
  close: () => void;
  restore: (row: SandboxTurnChange) => void;
}) {
  const compact = useMediaQuery("(max-width: 767px)");
  const file = filename(row.path);
  const old = useQuery({
    queryKey: ["snapshots", turn.agentId, "earlier", turn.eventId, row.path],
    queryFn: ({ signal }) =>
      row.kind === "added"
        ? new Uint8Array()
        : fetchSnapshotFile(turn.agentId, turn.eventId, row.path, signal),
    retry: false,
    gcTime: 0,
  });
  const current = useSandboxText(turn.agentId, row.path);
  const absent = isApiError(current.error, 404);
  const ready = old.data && (absent || !!current.data) && !current.isFetching;
  const before = old.data ? asText(old.data) : null;
  const after = absent ? "" : current.data?.kind === "text" ? current.data.text : null;
  const now = absent ? null : current.data?.kind === "text" ? current.data.version : row.sha256;
  const changed = now !== row.sha256;
  function download() {
    if (!old.data) return;
    const url = URL.createObjectURL(new Blob([new Uint8Array(old.data)]));
    const a = document.createElement("a");
    a.href = url;
    a.download = file;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        data-testid="snapshot-diff"
        className="h-[min(85dvh,48rem)] sm:max-w-3xl max-md:inset-0 max-md:h-dvh max-md:max-h-dvh max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none"
      >
        <DialogHeader>
          <DialogTitle className="break-all">Changes to {file}</DialogTitle>
          <DialogDescription>
            In {turn.name}’s turn{turn.time ? " · " + shortAge(turn.time) : ""}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex min-h-0 flex-1 flex-col gap-2">
          {ready && changed ? (
            <p role="alert" className="text-amber-800 text-sm dark:text-amber-300">
              This file changed again after the turn. Restoring replaces those changes too.
            </p>
          ) : null}
          {old.isError || (current.isError && !absent) ? (
            <p role="alert">Couldn’t load these changes.</p>
          ) : !ready ? (
            <Skeleton className="h-52" />
          ) : before === null || after === null ? (
            <div className="space-y-2 text-muted-foreground text-sm">
              <p>Binary file · {sizes(row)}. Download both to compare.</p>
              {row.hasCopy ? (
                <Button size="sm" variant="ghost" onClick={download}>
                  <Download />
                  Download earlier copy
                </Button>
              ) : null}
            </div>
          ) : (
            <MemoryDiff
              before={{ doc: before, label: "Before" }}
              after={{ doc: after, label: "Now" }}
              label={"Changes to " + file}
              layout={compact ? "unified" : "auto"}
            />
          )}
        </DialogBody>
        <DialogFooter className="max-lg:[&_button]:min-h-11">
          <Button variant="outline" onClick={close}>
            Close
          </Button>
          <Button
            disabled={!ready || (row.kind === "added" && !now)}
            onClick={() => restore({ ...row, sha256: now })}
          >
            <Undo2 />
            Restore
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
export function ChangedFileRow({
  row,
  view,
  restore,
  restored,
}: {
  row: SandboxTurnChange;
  view: () => void;
  restore: () => void;
  restored?: string;
}) {
  const path = row.oldPath ? row.oldPath + " → " + row.path : row.path;
  const name = filename(row.path);
  return (
    <li className="@container grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1 py-2">
      <div className="flex flex-wrap items-center gap-x-2">
        <ChangeBadge kind={row.kind} />
        <span dir="rtl" className="min-w-24 flex-1 truncate text-left font-mono text-[13px]" title={path}>
          <bdi dir="ltr">{path}</bdi>
        </span>
        <span className="text-muted-foreground text-xs tabular-nums">{sizes(row)}</span>
        {restored ? (
          <span className="text-muted-foreground text-xs">Restored by you · {shortAge(restored)}</span>
        ) : canRestoreSnapshot(row) ? (
          <div className="flex flex-wrap items-center gap-1 @max-lg:w-full @max-lg:justify-end">
            <Button
              variant="ghost"
              size="sm"
              aria-label={"View changes to " + name}
              data-testid="files-changed-view"
              className="max-lg:h-11"
              onClick={view}
            >
              <GitCompareArrows />
              View changes
            </Button>
            <Button
              variant="outline"
              size="sm"
              aria-label={"Restore " + name}
              data-testid="files-changed-restore"
              className="max-lg:h-11"
              onClick={restore}
            >
              <Undo2 />
              Restore
            </Button>
          </div>
        ) : (
          <span className="text-muted-foreground text-xs" data-testid="files-changed-nocopy">
            Changed by a command, no earlier copy kept
          </span>
        )}
      </div>
    </li>
  );
}
export function FilesChanged({ turn, count }: { turn: Turn; count: number }) {
  const id = useId();
  const q = useSandboxTurnChanges(turn.agentId, turn.eventId);
  const [view, setView] = useState<SandboxTurnChange | null>(null);
  const [restore, setRestore] = useState<SandboxTurnChange[] | null>(null);
  const [done, setDone] = useState(new Map<string, string>());
  const [shown, setShown] = useState(50);
  const rows = q.data?.changes ?? [];
  const copies = rows.filter((r) => r.hasCopy && !done.has(r.path));
  return (
    <section
      aria-labelledby={id}
      data-testid="files-changed"
      data-count={count}
      className="min-w-0 px-3 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id} className="flex items-center gap-1.5 font-semibold text-[13px]">
          <FilePen aria-hidden className="size-3.5" />
          Files changed ({count})
        </h2>
        {!q.data?.expired && copies.length > 1 && copies.length <= 50 ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="files-changed-restore-all"
            className="max-lg:h-11"
            onClick={() => setRestore(copies)}
          >
            <Undo2 />
            Restore all {copies.length}
          </Button>
        ) : null}
      </div>
      {q.isPending ? (
        [1, 2, 3].map((n) => <Skeleton className="my-1 h-11" key={n} />)
      ) : q.isError ? (
        <p role="alert">
          Couldn’t load changes.{" "}
          <Button className="max-lg:min-h-11" variant="link" onClick={() => void q.refetch()}>
            Try again
          </Button>
        </p>
      ) : q.data.expired ? (
        <p className="py-2 text-muted-foreground text-xs">
          Earlier copies from this turn aren’t kept any more.
        </p>
      ) : (
        <ul className="min-w-0 divide-y">
          {rows.slice(0, shown).map((row) => (
            <ChangedFileRow
              key={row.path}
              row={row}
              restored={done.get(row.path)}
              view={() => setView(row)}
              restore={() => setRestore([row])}
            />
          ))}
        </ul>
      )}
      {shown < rows.length ? (
        <Button variant="outline" size="sm" onClick={() => setShown((s) => s + 50)}>
          Show more
        </Button>
      ) : null}
      {view ? (
        <SnapshotDiffDialog
          turn={turn}
          row={view}
          close={() => setView(null)}
          restore={(row) => {
            setView(null);
            setRestore([row]);
          }}
        />
      ) : null}
      {restore ? (
        <RestoreFilesDialog
          turn={turn}
          rows={restore}
          close={() => setRestore(null)}
          done={() => {
            setDone((prev) => {
              const next = new Map(prev);
              for (const row of restore) next.set(row.path, new Date().toISOString());
              return next;
            });
            setRestore(null);
          }}
        />
      ) : null}
    </section>
  );
}
