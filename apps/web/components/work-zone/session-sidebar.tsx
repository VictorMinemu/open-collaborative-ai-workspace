"use client";
import { History } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useShell } from "@/components/shell/shell-context";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tooltip } from "@/components/ui/tooltip";
import { sessionHref } from "@/lib/work-zone-routes";
import { useWorkHistory } from "@/lib/workzone-queries";
import { FolderStatusProvider } from "../local-folders/folder-status-provider";

import { WorkZoneSidebar } from "./sidebar/work-zone-sidebar";

/**
 * The Work Zone sidebar entry point. Its body is `WorkZoneSidebar` since Phase 07.10 (sections by department, D-01);
 * the export name stays so the shell's import does not change. The pure helpers moved to `sidebar/model.ts` and the
 * kept rows (`SettledRow`, `ProjectBadge`) to `sidebar/session-rows.tsx`; both stay importable from here. The old
 * three-line active row was retired in 07.10-04.
 */
export function SessionSidebar() {
  return (
    <FolderStatusProvider>
      <WorkZoneSidebar historyAction={<HistoryAction />} />
    </FolderStatusProvider>
  );
}

export {
  elapsedLabel,
  isActiveSession,
  orderActiveSessions,
  projectInitials,
  rowProject,
  shortAgo,
} from "./sidebar/model";
export { ProjectBadge, SettledRow } from "./sidebar/session-rows";

function HistoryAction() {
  const history = useWorkHistory();
  return history.viewer ? <HistorySearch key={history.viewer} history={history} /> : null;
}

function HistorySearch({ history }: { history: ReturnType<typeof useWorkHistory> }) {
  const [open, setOpen] = useState(false);
  const [q, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const { closeMobileNav } = useShell();
  const router = useRouter();
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) {
      history.clear();
      setQuery("");
    }
  };
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <Tooltip content="Search history">
        <DialogTrigger
          render={<Button size="icon-xs" variant="ghost" className="max-md:size-11" />}
          aria-label="Search history"
          data-testid="work-history-open"
        >
          <History />
        </DialogTrigger>
      </Tooltip>
      <DialogContent initialFocus={input} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Search history</DialogTitle>
          <DialogDescription>
            Find titles, prompts and answers in active and archived sessions.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (q.trim() && !history.pending) history.search(q.trim());
          }}
        >
          <Input
            ref={input}
            data-testid="work-history-query"
            aria-label="Search history"
            autoComplete="off"
            maxLength={160}
            value={q}
            onChange={(event) => {
              history.clear();
              setQuery(event.target.value);
            }}
          />
          <Button type="submit" disabled={!q.trim() || history.pending}>
            Search
          </Button>
        </form>
        <div
          className="scrollbar-thin grid min-h-0 gap-1 overflow-y-auto text-sm"
          aria-busy={history.pending}
        >
          {history.pending ? <p role="status">Searching…</p> : null}
          {history.error ? <p role="alert">History could not be loaded. Search again.</p> : null}
          {history.data?.items.length === 0 ? (
            <p role="status" data-testid="work-history-empty">
              No matches found.
            </p>
          ) : null}
          {history.data?.items.map((hit) => (
            <button
              key={hit.cursor}
              data-testid="work-history-hit"
              type="button"
              className="min-h-11 rounded-md border px-3 py-2 text-left whitespace-pre-wrap [overflow-wrap:anywhere] hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset"
              onClick={() => {
                if (!history.open(hit)) return;
                changeOpen(false);
                closeMobileNav();
                router.push(sessionHref(hit.sessionId));
              }}
            >
              {hit.snippet}
            </button>
          ))}
          {history.data?.nextCursor ? (
            <Button
              variant="outline"
              disabled={history.pending}
              onClick={() => history.search(q.trim(), true)}
            >
              More results
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
