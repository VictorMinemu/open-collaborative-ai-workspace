"use client";
import { MemoryFolder, type MemoryIndexEntry, type MemoryReferences } from "@ocw/contracts";
import { ArrowLeft, FileText, Folder, UserRound } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { useMemoryIndex } from "@/lib/memory-queries";
import { memoryHref } from "@/lib/memory-tree";

export function generatedFolder(path: string | null, index: string | null) {
  if (!path || index !== "1" || !(path === "INDEX.md" || path.endsWith("/INDEX.md"))) return null;
  const folder = path.slice(0, -"INDEX.md".length);
  return !folder || MemoryFolder.safeParse(folder).success ? folder : null;
}
const linkClass =
  "inline-flex min-w-0 items-center gap-2 rounded-md py-1 text-sm text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11 [overflow-wrap:anywhere]";
type Target = { scopeId: string; onNavigate?: () => void };

export function FolderIndexLink({ scopeId, path, onNavigate }: Target & { path: string }) {
  const folder = path.slice(0, path.lastIndexOf("/") + 1);
  return (
    <Link
      className={linkClass}
      prefetch={false}
      onNavigate={onNavigate}
      href={`${memoryHref(scopeId, `${folder}INDEX.md`)}?index=1`}
    >
      <Folder className="size-4 shrink-0" aria-hidden />
      Open folder index
    </Link>
  );
}

export function RelatedFiles({ scopeId, references, onNavigate }: Target & { references: MemoryReferences }) {
  if (!references.length) return null;
  return (
    <section className="mt-6 border-t pt-4" aria-label="Related files">
      <h2 className="mb-2 font-medium text-sm">Related files</h2>
      <ul className="grid gap-1">
        {references.map(({ path, kind, label }) => (
          <li key={`${kind}:${path}`}>
            <Link
              prefetch={false}
              onNavigate={onNavigate}
              className={linkClass}
              href={memoryHref(scopeId, path) + (kind === "index" ? "?index=1" : "")}
            >
              {kind === "index" ? (
                <Folder className="size-4 shrink-0" aria-hidden />
              ) : kind === "person" ? (
                <UserRound className="size-4 shrink-0" aria-hidden />
              ) : (
                <FileText className="size-4 shrink-0" aria-hidden />
              )}
              <span>
                {label}
                {(kind === "continuation" || kind === "person") && (
                  <span className="ml-2 text-muted-foreground text-xs">{path}</span>
                )}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function IndexEntries({
  scopeId,
  folder,
  entries,
  more,
  busy,
  onMore,
  onNavigate,
}: Target & {
  folder: string;
  entries: MemoryIndexEntry[];
  more: boolean;
  busy: boolean;
  onMore: () => void;
}) {
  if (!entries.length) return <p className="py-4 text-muted-foreground text-sm">No files in this folder.</p>;
  return (
    <>
      <ul className="divide-y">
        {entries.map((entry) => (
          <li key={`${entry.kind}:${entry.path}`}>
            <Link
              prefetch={false}
              className={`${linkClass} w-full py-2`}
              onNavigate={onNavigate}
              href={memoryHref(scopeId, folder + entry.path) + (entry.kind === "folder" ? "?index=1" : "")}
            >
              {entry.kind === "folder" ? (
                <Folder className="size-4 shrink-0" aria-hidden />
              ) : entry.kind === "person" ? (
                <UserRound className="size-4 shrink-0" aria-hidden />
              ) : (
                <FileText className="size-4 shrink-0" aria-hidden />
              )}
              <span>
                {entry.label}
                {entry.kind === "person" && (
                  <span className="block text-muted-foreground text-xs">{folder + entry.path}</span>
                )}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {more && (
        <Button className="mt-4 max-lg:h-11" variant="outline" disabled={busy} onClick={onMore}>
          {busy ? "Loading…" : "Load more"}
        </Button>
      )}
    </>
  );
}

export function MemoryIndexView({
  scopeId,
  folder,
  onBack,
  onNavigate,
}: Target & { folder: string; onBack?: () => void }) {
  const q = useMemoryIndex(scopeId, folder);
  const heading = useRef<HTMLHeadingElement>(null);
  const ready = q.isSuccess && (!q.isFetching || q.isFetchingNextPage);
  useEffect(() => {
    if (ready) heading.current?.focus({ preventScroll: true });
  }, [ready]);
  return (
    <section
      data-testid="memory-folder-index"
      className="scrollbar-thin min-h-0 min-w-0 flex-1 overflow-y-auto"
    >
      <header className="flex min-h-14 items-center gap-2 border-b px-4 lg:px-6">
        {onBack && (
          <Button variant="ghost" size="icon" className="size-11" aria-label="Back to files" onClick={onBack}>
            <ArrowLeft />
          </Button>
        )}
        <h1
          ref={heading}
          tabIndex={-1}
          className="rounded-sm font-medium text-base outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          Folder index
        </h1>
        <span className="text-muted-foreground text-xs">Read only</span>
      </header>
      <div className="mx-auto max-w-[760px] px-4 py-6 lg:px-6">
        {q.isError ? (
          <p role="alert">This folder doesn’t exist or you can’t open it.</p>
        ) : !ready ? (
          <p role="status">Loading…</p>
        ) : (
          <>
            {folder && (
              <p className="mb-2 text-muted-foreground text-sm [overflow-wrap:anywhere]">{folder}</p>
            )}
            <IndexEntries
              scopeId={scopeId}
              folder={folder}
              entries={q.data.pages.flatMap((page) => page.entries)}
              onNavigate={onNavigate}
              more={q.hasNextPage}
              busy={q.isFetchingNextPage}
              onMore={() => void q.fetchNextPage()}
            />
          </>
        )}
      </div>
    </section>
  );
}
