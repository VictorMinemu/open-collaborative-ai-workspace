"use client";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Undo2, X } from "lucide-react";
import dynamic from "next/dynamic";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { Counts } from "@/components/memory/memory-history";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useMediaQuery } from "@/hooks/use-media-query";
import { isApiError } from "@/lib/api";
import { dateTimeText } from "@/lib/clock";
import type { FileItem, ViewerLocator } from "@/lib/file-actions";
import { fileKeys } from "@/lib/file-query-keys";
import { locatorKey } from "@/lib/file-refs";
import type { FileText } from "@/lib/file-source";
import { useSavedQuota } from "@/lib/files-queries";
import { type HistoryAdapter, type HistoryEntry, useHistoryAdapter } from "@/lib/history-adapters";
import { cn, shortAge } from "@/lib/utils";
import { ChangeBadge } from "./files-changed";
import { SavedQuotaLine } from "./saved-quota-line";

const MemoryDiff = dynamic(() => import("@/components/memory/memory-diff"), {
  ssr: false,
  loading: () => <Skeleton className="h-72" />,
});
const PAGE = 20;
interface Props {
  item: FileItem<ViewerLocator>;
  current: FileText | undefined;
  wide: boolean;
  selected: string | null;
  select: (version: string | null) => void;
  close: () => void;
  reload: () => Promise<unknown>;
  children: ReactNode;
}

function HistoryRetentionNote() {
  const quota = useSavedQuota();
  return (
    <div
      data-testid="history-retention"
      className="grid gap-3 border-t px-4 py-4 text-muted-foreground text-xs leading-5"
    >
      <p>
        Keeps the last 50 versions or 90 days, whichever keeps more. Earlier versions count toward your 1 GB.
        When you’re near the limit, the oldest ones are removed first.
      </p>
      {quota.data ? <SavedQuotaLine quota={quota.data} /> : null}
    </div>
  );
}
function HistoryRow({ row, active, select }: { row: HistoryEntry; active: boolean; select: () => void }) {
  return (
    <button
      type="button"
      data-testid="history-row"
      data-version={row.version}
      aria-pressed={active}
      disabled={!!row.change && !row.change.hasCopy}
      onClick={select}
      className={cn(
        "grid min-h-16 w-full gap-1 border-l-2 border-l-transparent px-4 py-3 text-left text-[13px] outline-none enabled:hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        active && "border-l-primary bg-accent",
      )}
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        {row.change ? <ChangeBadge kind={row.change.kind} /> : null}
        <span className={cn("font-medium", !row.change && "font-mono")}>{row.name}</span>
        <span className="text-muted-foreground">{row.what}</span>
        {row.counts ? (
          <span className="ml-auto">
            <Counts {...row.counts} />
          </span>
        ) : null}
      </span>
      <span className="flex min-w-0 items-center gap-2 text-muted-foreground text-xs">
        {row.who ? <span className="truncate">{row.who}</span> : null}
        <time className="ml-auto shrink-0" dateTime={row.when} title={dateTimeText(new Date(row.when))}>
          {shortAge(row.when)}
        </time>
      </span>
      {row.approvedBy ? (
        <span className="text-muted-foreground text-xs">Approved by {row.approvedBy}</span>
      ) : null}
    </button>
  );
}
function HistoryLoading() {
  return (
    <div className="grid gap-1 p-2" data-testid="history-loading" aria-busy>
      {[1, 2, 3, 4].map((n) => (
        <Skeleton className="h-16" key={n} />
      ))}
    </div>
  );
}

function HistoryComparison({
  item,
  row,
  adapter,
  current,
  back,
  refresh,
}: {
  item: Props["item"];
  row: HistoryEntry;
  adapter: HistoryAdapter;
  current: Props["current"];
  back: () => void;
  refresh: () => Promise<void>;
}) {
  const skill = item.locator.root === "skill";
  const sandbox = item.locator.root === "sandbox";
  const [confirm, setConfirm] = useState(false);
  const compact = useMediaQuery("(max-width: 767px)");
  const earlier = useQuery({
    queryKey: ["history", locatorKey(item.locator), "earlier", row.version],
    queryFn: ({ signal }) => adapter.earlier(row, signal),
    retry: false,
    gcTime: 0,
  });
  const write = useMutation({
    mutationFn: async (acknowledge: boolean) => {
      if (!adapter.restore || current?.version === null || (current?.version === undefined && !skill))
        throw new Error("This version is not restorable");
      await adapter.restore(row, current?.version ?? null, acknowledge);
    },
    onSuccess: async () => {
      if (!skill)
        toast.success(
          sandbox ? "Restored " + item.name + "." : "Restored " + row.name + " as a new version.",
        );
      setConfirm(false);
      back();
      await refresh();
    },
  });
  const conflict = isApiError(write.error, 409);
  const secret = isApiError(write.error, 422) && write.error.code === "secret_detected";
  const changed = sandbox && row.change?.sha256 !== current?.version;
  const restore = skill ? "Roll back to this" : sandbox ? "Restore" : "Restore " + row.name;
  const canWrite =
    adapter.restore &&
    row.canRestore !== false &&
    earlier.isSuccess &&
    current &&
    (skill || current.version !== null);
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-1 text-[13px] max-md:min-h-14"
        data-testid="history-diff-strip"
      >
        <p className="min-w-0 flex-1 basis-36">
          {skill
            ? "Comparing " + row.name + " with the version you’re looking at"
            : sandbox
              ? row.name
              : "Comparing " + row.name + " with the current text"}
        </p>
        <Button variant="ghost" size="sm" onClick={back} className="max-lg:h-11">
          <ArrowLeft />
          Back to current
        </Button>
        {canWrite ? (
          <Button
            size="sm"
            className="max-lg:h-11"
            disabled={write.isPending}
            data-testid="history-restore"
            onClick={() => (skill ? write.mutate(false) : setConfirm(true))}
          >
            <Undo2 />
            {restore}
          </Button>
        ) : null}
      </div>
      {changed ? (
        <p className="bg-muted/40 px-3 py-2 text-amber-800 text-sm dark:text-amber-300">
          This file changed again after the turn. Restoring replaces those changes too.
        </p>
      ) : null}
      {skill && write.isError ? (
        <p role="alert" className="p-3 text-destructive text-sm">
          Couldn’t roll back this skill. Try again.
        </p>
      ) : null}
      <div data-testid="history-diff" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
        {earlier.isError ? (
          <p role="alert" className="p-4 text-muted-foreground text-sm">
            {isApiError(earlier.error, 404)
              ? "This version isn’t kept any more."
              : "Couldn’t load this version."}
          </p>
        ) : earlier.isPending || !current ? (
          <HistoryLoading />
        ) : earlier.data === current.text ? (
          <p className="p-4 text-muted-foreground text-sm">This version is the same as the current text.</p>
        ) : (
          <MemoryDiff
            before={{ doc: earlier.data, label: row.name + " · " + new Date(row.when).toLocaleDateString() }}
            after={{ doc: current.text, label: "Current" }}
            label={"Changes to " + item.name}
            layout={compact ? "unified" : "auto"}
          />
        )}
      </div>
      <Dialog
        open={confirm}
        onOpenChange={(open) => {
          if (!write.isPending) {
            setConfirm(open);
            write.reset();
          }
        }}
      >
        <DialogContent data-testid="restore-version-dialog" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{sandbox ? "Restore " + item.name + "?" : "Restore " + row.name + "?"}</DialogTitle>
            <DialogDescription>
              {sandbox
                ? "It goes back to how it was before " + (item.agent?.name ?? "the agent") + "’s turn."
                : "It becomes the current text as a new version. Nothing in the history is lost."}
            </DialogDescription>
          </DialogHeader>
          {write.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {conflict
                ? "This file changed while you were looking. Look at the newest version, then try again."
                : secret
                  ? "This text may contain a secret. Restore it only if you’re sure."
                  : "Couldn’t restore this version. Try again."}
            </p>
          ) : null}
          <DialogFooter className="max-lg:[&_button]:min-h-11">
            <Button
              variant="outline"
              disabled={write.isPending}
              onClick={() => {
                setConfirm(false);
                write.reset();
              }}
            >
              Cancel
            </Button>
            {conflict ? (
              <Button
                variant="outline"
                onClick={() => {
                  setConfirm(false);
                  write.reset();
                  void refresh();
                }}
              >
                Show newest
              </Button>
            ) : (
              <Button disabled={write.isPending} onClick={() => write.mutate(secret)}>
                {write.isPending ? "Restoring…" : secret ? "Restore anyway" : "Restore"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function FileHistory({
  item,
  current,
  wide,
  selected,
  select,
  close,
  reload,
  children,
}: Props) {
  const qc = useQueryClient();
  const root = item.locator.root;
  const large = useMediaQuery("(min-width: 1024px)") && wide;
  const bottom = useMediaQuery("(max-width: 639px)");
  const [limit, setLimit] = useState(PAGE);
  const { adapter, retry, pending } = useHistoryAdapter(item, current?.version ?? item.version);
  const revisions = useInfiniteQuery({
    queryKey: ["history", locatorKey(item.locator), "list", current?.version ?? item.version],
    queryFn: ({ pageParam, signal }) => {
      if (!adapter) throw new Error("Missing history adapter");
      return adapter.list(pageParam, signal);
    },
    initialPageParam: null as number | null,
    getNextPageParam: (page) => page.next,
    enabled: !!adapter,
    retry: false,
    gcTime: 0,
  });
  const entries = revisions.data?.pages.flatMap((page) => page.entries) ?? [];
  const row = entries.find((entry) => entry.version === selected || entry.name === selected);
  const refresh = async () => {
    await qc.invalidateQueries({
      queryKey:
        root === "saved"
          ? fileKeys.saved
          : root === "memory"
            ? ["memory"]
            : root === "skill"
              ? ["skills"]
              : ["sandbox", item.locator.agentId],
    });
    await reload();
    await revisions.refetch();
  };
  const list = (
    <div data-testid="file-history" data-root={root} className="min-h-0 flex-1 overflow-y-auto">
      {pending || (adapter && revisions.isPending) ? (
        <HistoryLoading />
      ) : !adapter || revisions.isError ? (
        <div className="p-4 text-sm" role="alert">
          Couldn’t load history.{" "}
          <Button
            className="max-lg:min-h-11"
            variant="link"
            onClick={() => void (retry ?? revisions.refetch)()}
          >
            Try again
          </Button>
        </div>
      ) : entries.length ? (
        <div className="divide-y">
          {entries.slice(0, limit).map((r) => (
            <HistoryRow key={r.version} row={r} active={row === r} select={() => select(r.version)} />
          ))}
        </div>
      ) : (
        <p className="p-4 text-muted-foreground text-xs">
          {root === "sandbox"
            ? (item.agent?.name ?? "The agent") + " hasn’t changed this file in a turn it kept."
            : "No earlier versions yet. Each save keeps one."}
        </p>
      )}
      {revisions.hasNextPage || limit < entries.length ? (
        <div className="p-3">
          <Button
            variant="outline"
            className="w-full max-lg:h-11"
            size="sm"
            disabled={revisions.isFetchingNextPage}
            onClick={() => {
              setLimit((n) => n + PAGE);
              if (revisions.hasNextPage) void revisions.fetchNextPage();
            }}
          >
            Show older versions
          </Button>
        </div>
      ) : null}
      {root === "saved" ? (
        <HistoryRetentionNote />
      ) : root === "sandbox" ? (
        <p className="p-4 text-muted-foreground text-xs">
          Keeps up to 30 turns for 7 days. Earlier turns aren’t kept.
        </p>
      ) : null}
    </div>
  );
  const body =
    row && adapter ? (
      <HistoryComparison
        key={row.version}
        item={item}
        row={row}
        adapter={adapter}
        current={current}
        back={() => select(null)}
        refresh={refresh}
      />
    ) : (
      children
    );
  if (large)
    return (
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{body}</div>
        <aside
          aria-label={"History of " + item.name}
          className="flex min-h-0 w-[min(40%,20rem)] shrink-0 flex-col border-l"
        >
          <div className="flex h-11 shrink-0 items-center justify-between border-b px-3">
            <h3 className="font-semibold text-sm">History</h3>
            <Button size="icon-sm" variant="ghost" aria-label="Close history" onClick={close}>
              <X />
            </Button>
          </div>
          {list}
        </aside>
      </div>
    );
  return (
    <>
      {children}
      <Sheet
        open
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        <SheetContent
          side={bottom ? "bottom" : "right"}
          className={cn(
            "sm:w-[28rem]",
            row && "max-md:h-dvh max-md:w-full max-md:max-w-full max-md:rounded-none",
          )}
        >
          <div className="grid gap-1 border-b px-4 py-3 pr-12">
            <SheetTitle>History</SheetTitle>
            <SheetDescription className="truncate">{item.name}</SheetDescription>
          </div>
          {row ? body : list}
        </SheetContent>
      </Sheet>
    </>
  );
}
