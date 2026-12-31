"use client";

import type { WorkTerminal } from "@ocw/contracts";
import { MoreHorizontal, PencilLine, RotateCw, SquareTerminal, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRef, useState } from "react";
import { sectionItemClass } from "@/components/shell/section-sidebar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { openTerminalOf, terminalHref, terminalStateText } from "@/lib/work-terminals";
import { opensRowMenu, ROW_LINK_RESERVE, ROW_SLOT_STEP_ASIDE } from "../session-actions/row-actions";
import { useTerminals } from "./terminals-context";

/** Terminals in the Work Zone sidebar (ADR-0203), under the sessions of their project, in the sessions' own look. */

export function TerminalMenuItems({ terminal }: { terminal: WorkTerminal }) {
  const { rename, restart, close } = useTerminals();
  return (
    <>
      <DropdownMenuItem className="max-md:min-h-11" onClick={() => rename(terminal)}>
        <PencilLine /> Rename…
      </DropdownMenuItem>
      {terminal.state === "exited" ? (
        <DropdownMenuItem className="max-md:min-h-11" onClick={() => restart(terminal)}>
          <RotateCw /> Restart
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuSeparator />
      <DropdownMenuItem
        data-testid="close-terminal"
        className="max-md:min-h-11"
        onClick={() => close(terminal)}
      >
        <X /> Close
      </DropdownMenuItem>
    </>
  );
}

function TerminalRow({ terminal }: { terminal: WorkTerminal }) {
  const { devices } = useTerminals();
  const active = openTerminalOf(usePathname()) === terminal.id;
  const [menu, setMenu] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const offline = devices.find((d) => d.deviceId === terminal.deviceId)?.refusal === "offline";
  const state = terminalStateText(terminal, offline);
  const failed = terminal.state === "exited" && !!terminal.exitCode;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: shortcuts to the menu its ⋯ button opens
    <div
      ref={row}
      className="group/row relative"
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(true);
      }}
      onKeyDown={(e) => {
        if (!opensRowMenu(e, row.current)) return;
        e.preventDefault();
        setMenu(true);
      }}
    >
      <Link
        href={terminalHref(terminal.id)}
        data-testid="terminal-row"
        data-state={terminal.state}
        aria-current={active ? "page" : undefined}
        aria-label={`${terminal.name}, terminal, ${state}`}
        className={cn(
          sectionItemClass(active),
          "h-7 gap-2 pr-2.5 pl-8 max-md:h-11 max-md:pl-11",
          ROW_LINK_RESERVE,
          terminal.state === "exited" && !active && "text-muted-foreground",
        )}
      >
        <SquareTerminal
          aria-hidden
          className={cn(
            "size-3 shrink-0",
            terminal.busy && terminal.state === "running" && !offline
              ? "text-primary"
              : "text-muted-foreground",
          )}
        />
        <span title={terminal.name} className="min-w-0 flex-1 truncate">
          {terminal.name}
        </span>
        <span
          data-testid="terminal-row-state"
          className={cn(
            "shrink-0 text-[12px] text-muted-foreground tabular-nums",
            terminal.busy && !offline && "text-primary",
            failed && "text-destructive",
            ROW_SLOT_STEP_ASIDE,
          )}
        >
          {state}
        </span>
      </Link>
      <DropdownMenu open={menu} onOpenChange={setMenu}>
        <DropdownMenuTrigger
          aria-label={`Terminal actions for ${terminal.name}`}
          data-testid="terminal-row-actions"
          data-row-actions=""
          className="absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none transition-opacity hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 data-popup-open:bg-sidebar-accent data-popup-open:text-foreground pointer-coarse:right-0 pointer-coarse:size-11 pointer-fine:opacity-0 pointer-fine:data-popup-open:opacity-100 pointer-fine:focus-visible:opacity-100 pointer-fine:group-hover/row:opacity-100 pointer-fine:group-has-[:focus-visible]/row:opacity-100 [@media(hover:none)]:size-11"
        >
          <MoreHorizontal aria-hidden className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <TerminalMenuItems terminal={terminal} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function List({ label, terminals }: { label: string; terminals: readonly WorkTerminal[] }) {
  if (terminals.length === 0) return null;
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics under `list-style: none` (UI-SPEC).
    <ul role="list" aria-label={label} data-testid="terminal-list" className="grid grid-cols-1 gap-px">
      {terminals.map((t) => (
        <li key={t.id}>
          <TerminalRow terminal={t} />
        </li>
      ))}
    </ul>
  );
}

/** The terminals of one project or repository; a folded one keeps only the terminal that is open. */
export function ProjectTerminals({
  name,
  where,
  collapsed,
}: {
  name: string;
  where: { projectId: string } | { teamProjectId: string };
  collapsed: boolean;
}) {
  const { terminals, projects } = useTerminals();
  const open = openTerminalOf(usePathname());
  if (terminals.length === 0) return null;
  const ids =
    "projectId" in where
      ? [where.projectId]
      : (projects ?? []).filter((p) => p.teamProject?.id === where.teamProjectId).map((p) => p.id);
  return (
    <List
      label={`Terminals in ${name}`}
      terminals={terminals.filter((t) => ids.includes(t.projectId) && (!collapsed || t.id === open))}
    />
  );
}

/** The ones whose project has no row on screen now (a folded section, a long list): never out of reach. */
export function OtherTerminals({ teams, repos }: { teams: readonly string[]; repos: readonly string[] }) {
  const { terminals, projects } = useTerminals();
  const other = terminals.filter((t) => {
    const team = projects?.find((p) => p.id === t.projectId)?.teamProject?.id;
    return !repos.includes(t.projectId) && !(team && teams.includes(team));
  });
  if (other.length === 0) return null;
  return (
    <section aria-labelledby="wz-terminals" className="grid grid-cols-1 gap-px">
      <h3 id="wz-terminals" className="px-2.5 py-1 font-medium text-[12px] text-muted-foreground">
        Terminals
      </h3>
      <List label="Terminals" terminals={other} />
    </section>
  );
}
