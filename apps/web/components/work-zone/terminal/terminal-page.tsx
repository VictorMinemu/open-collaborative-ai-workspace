"use client";

import { useQueryClient } from "@tanstack/react-query";
import { Columns2, SquareTerminal } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { EmptyState } from "@/components/common/empty-state";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsDesktop } from "@/hooks/use-media-query";
import { signedInMe, useMe } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { composerDrafts, DRAFT_MAX_CHARS, draftScopeKey } from "@/lib/work-composer-drafts";
import {
  besideHref,
  projectPlaces,
  quoteOutput,
  sessionPlace,
  sessionsNear,
  terminalHref,
  worksInFolder,
} from "@/lib/work-terminals";
import { sessionHref } from "@/lib/work-zone-routes";
import { useWorkSessions } from "@/lib/workzone-queries";
import { TerminalPane } from "./terminal-pane";
import { useTerminals } from "./terminals-context";

/** `/work-zone/terminal/<id>`, with up to two more beside it (`?with=<id>`) on a wide screen (ADR-0203). */

const MAX_PANES = 3;

export function TerminalPage({ id }: { id: string }) {
  const { ready, terminals, devices, projects, open } = useTerminals();
  const sessions = useWorkSessions().data ?? [];
  const me = signedInMe(useMe({ enabled: false }));
  const wide = useIsDesktop();
  const router = useRouter();
  const qc = useQueryClient();
  const search = useSearchParams();
  const terminal = terminals.find((t) => t.id === id);
  const title = terminal?.name ?? "Terminal";
  useEffect(() => {
    document.title = `${title} · Work Zone`;
  }, [title]);

  if (!terminal)
    return ready ? (
      <EmptyState
        icon={SquareTerminal}
        title="This terminal is closed"
        description="It ended, or terminals were turned off for it."
      >
        <Link href="/work-zone" className={cn(buttonVariants({ variant: "outline" }), "max-md:h-11")}>
          Back to Work Zone
        </Link>
      </EmptyState>
    ) : (
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4" data-testid="terminal-loading">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-3 w-56" />
      </div>
    );

  const beside = [...new Set((search.get("with") ?? "").split(","))]
    .filter((other) => other !== id && terminals.some((t) => t.id === other))
    .slice(0, MAX_PANES - 1);
  const panes = [terminal, ...(wide ? terminals.filter((t) => beside.includes(t.id)) : [])];
  const others = terminals.filter((t) => !panes.includes(t));
  const session = terminal.sessionId ? sessions.find((s) => s.id === terminal.sessionId) : undefined;
  const [here] = session
    ? sessionPlace(devices, session)
    : projectPlaces(devices, projects, { projectId: terminal.projectId });
  const place = here?.reason === null ? here : null;
  const scope = draftScopeKey(me);

  return (
    <div className="flex min-h-0 flex-1 divide-x" data-testid="terminal-page">
      {panes.map((t) => {
        const project = projects?.find((p) => p.id === t.projectId);
        const own = t.sessionId ? sessions.find((s) => s.id === t.sessionId) : undefined;
        return (
          <TerminalPane
            key={t.id}
            terminal={t}
            main={t.id === id}
            where={[own?.title ?? project?.name, project?.deviceName].filter(Boolean).join(" · ")}
            notice={worksInFolder(t, sessions) ? "A session is working in this folder." : null}
            sessions={scope ? sessionsNear(t, sessions) : []}
            place={place}
            split={
              t.id === id && panes.length < MAX_PANES && (place || others.length > 0) ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={<Button size="icon-sm" variant="ghost" className="text-muted-foreground" />}
                    aria-label="Show another beside"
                    title="Show another beside"
                    data-testid="terminal-split"
                  >
                    <Columns2 />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {place ? (
                      <DropdownMenuItem
                        data-testid="terminal-split-new"
                        onClick={() =>
                          open(place, (made) => router.replace(besideHref(id, [...beside, made.id])))
                        }
                      >
                        <SquareTerminal /> New terminal
                      </DropdownMenuItem>
                    ) : null}
                    {place && others.length > 0 ? <DropdownMenuSeparator /> : null}
                    {others.map((o) => (
                      <DropdownMenuItem
                        key={o.id}
                        onClick={() => router.replace(besideHref(id, [...beside, o.id]))}
                      >
                        <span className="max-w-60 truncate">{o.name}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null
            }
            {...(t.id === id
              ? {}
              : {
                  onHide: () =>
                    router.replace(
                      besideHref(
                        id,
                        beside.filter((o) => o !== t.id),
                      ),
                    ),
                })}
            onStep={(by) => {
              const at = terminals.findIndex((o) => o.id === id);
              const next = terminals[(at + by + terminals.length) % terminals.length];
              if (next && next.id !== id) router.push(terminalHref(next.id));
            }}
            onRefused={() => void qc.invalidateQueries({ queryKey: ["wz", "terminals"] })}
            onAddToMessage={(sessionId, text) => {
              if (!scope) return;
              const draft = composerDrafts.read(scope, sessionId)?.text ?? "";
              // A draft has a limit; the end of the output is what matters.
              const room = Math.max(0, DRAFT_MAX_CHARS - draft.length - 200);
              composerDrafts.write(scope, sessionId, quoteOutput(draft, text.slice(-room)), null);
              router.push(sessionHref(sessionId));
            }}
          />
        );
      })}
    </div>
  );
}
