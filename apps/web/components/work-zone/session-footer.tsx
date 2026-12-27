"use client";

import type { WorkSession, WorkspaceMcpStatus as WorkspaceView } from "@ocw/contracts";
import { FolderGit2, GitPullRequestArrow, Laptop } from "lucide-react";
import { Tooltip } from "@/components/ui/tooltip";
import { useDeviceOwnerName, useSessionSkills } from "@/lib/skill-surface-queries";
import { cn } from "@/lib/utils";
import { BrowserStatusChip } from "./browser/browser-status-chip";
import { SkillsChip } from "./skills-chip";
import { WorkspaceMcpStatus } from "./workspace-mcp-status";

/**
 * The checkout type, diff totals and session tools stay close to the composer.
 * Host, runtime, settings and branch appear once, in the header. Skills come from the per-viewer `GET
 * /work-sessions/:id/skills` (never the `ws:` session object); whether the viewer owns the device and whether the
 * session is shared come from that answer. No chip while it loads or when none were loaded.
 */
export function SessionFooter({
  session,
  workspace,
  plain = false,
}: {
  session: WorkSession;
  workspace?: WorkspaceView | undefined;
  /** Inside the phone's options sheet: no strip attached to the composer's card. */
  plain?: boolean;
}) {
  const d = session.diffStat;
  const skills = useSessionSkills(session.id).data;
  const ownerName = useDeviceOwnerName(session.deviceId);
  return (
    <div
      data-testid="session-footer"
      className={cn(
        "scrollbar-thin flex h-8 min-w-0 items-center gap-3 overflow-x-auto text-[12px] text-muted-foreground max-sm:h-11 max-sm:gap-2",
        plain ? "h-11 border-t px-3" : "mx-3 rounded-b-xl border border-t-0 bg-muted/30 px-3.5 sm:mx-5",
      )}
    >
      <Tooltip content={session.worktree ? "Own git worktree" : "Project checkout"}>
        <span className="flex shrink-0 items-center gap-1.5">
          {session.worktree ? (
            <FolderGit2 aria-hidden className="size-3.5 shrink-0" />
          ) : (
            <Laptop aria-hidden className="size-3.5 shrink-0" />
          )}
          <span className="shrink-0 max-sm:sr-only">{session.worktree ? "Worktree" : "Local"}</span>
        </span>
      </Tooltip>
      <BrowserStatusChip state={session.browser} />
      <WorkspaceMcpStatus key={session.id} view={workspace} />
      <SkillsChip view={skills} ownerName={ownerName ?? "the device owner"} deviceName={session.deviceName} />
      <span className="flex-1" />
      {d && d.files > 0 ? (
        <span
          data-testid="footer-diffstat"
          title={`${d.files} changed file${d.files === 1 ? "" : "s"}`}
          className="inline-flex shrink-0 items-center gap-1 font-mono tabular-nums"
        >
          <GitPullRequestArrow aria-hidden className="size-3.5 text-muted-foreground" />
          <span className="text-emerald-800 dark:text-emerald-300">+{d.additions}</span>{" "}
          <span className="text-red-700 dark:text-red-300">−{d.deletions}</span>
        </span>
      ) : null}
    </div>
  );
}
