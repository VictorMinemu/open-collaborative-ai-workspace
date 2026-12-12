"use client";

import type { BotSkillCandidate, BotSkillCandidateReason } from "@ocw/contracts";
import { CircleCheck, Search } from "lucide-react";
import { ScopeChip } from "@/components/skills/scope-chip";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/**
 * 07.27 (D-17, D-22, D-58; UI-SPEC § 9): Install a skill on a bot. The rows are the skills the viewer can read, each
 * with its scope chip and owner; the server says which ones the bot can take (`canInstall`) and, when not, why (a
 * reason code mapped here to the § 9 sentence). Everyone who talks to a bot may meet its skills, so a skill some of
 * them can't read, a personal skill or a flagged version is refused by the server, never by this dialog.
 * Presentational: the caller searches (`onQuery`), installs and keeps the ids it installed in this sitting.
 */

export interface InstallOnBotDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  agentName: string;
  /** null while the first answer loads. */
  candidates: readonly BotSkillCandidate[] | null;
  query: string;
  onQuery: (query: string) => void;
  busySkillId: string | null;
  /** Skills installed from this dialog: their rows read Installed. */
  installedIds: readonly string[];
  onInstall: (skillId: string) => void;
  /** The viewer's id, so their own skills read "by you". */
  viewerId?: string;
}

/** Why a candidate can't go on the bot, in the § 9 words (one map, every code of `BOT_SKILL_CANDIDATE_REASONS`). */
export function candidateReason(reason: BotSkillCandidateReason | undefined, agentName: string): string {
  switch (reason) {
    case "audience_too_wide":
      return `Not everyone who talks to ${agentName} can read it.`;
    case "personal_scope":
      return "Personal skills can't be installed on a team bot.";
    case "outside_content":
      return "Mark it as reviewed first.";
    case "already_installed":
      return "Already installed.";
    case "archived":
      return "Archived skills can't be installed.";
    case "install_cap":
      return `${agentName} has 50 skills. Remove one to install another.`;
    default:
      return `This skill can't be installed on ${agentName}.`;
  }
}

export function InstallOnBotDialog(props: InstallOnBotDialogProps) {
  const { agentName, candidates, query } = props;
  const installed = new Set(props.installedIds);
  const q = query.trim();
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="bot-skills-install-dialog">
        <DialogHeader>
          <DialogTitle className="break-words">{`Install a skill on ${agentName}`}</DialogTitle>
          <DialogDescription>
            {`${agentName} can use it with everyone who talks to it, so it must be readable by all of them.`}
          </DialogDescription>
        </DialogHeader>
        <div className="relative">
          <Search
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            placeholder="Search skills"
            aria-label="Search skills"
            data-testid="bot-skills-install-search"
            className="h-10 pl-9"
            value={query}
            onChange={(e) => props.onQuery(e.target.value)}
          />
        </div>
        <DialogBody className="-mt-1 grid min-h-40 content-start">
          {candidates === null ? (
            <div aria-busy="true" className="grid gap-2 py-1">
              {["w-3/4", "w-2/3", "w-1/2"].map((w) => (
                <Skeleton key={w} className={cn("h-12 motion-reduce:animate-none", w)} />
              ))}
            </div>
          ) : candidates.length === 0 ? (
            <p className="px-2 py-10 text-center text-muted-foreground text-sm">
              {q ? `No skills match “${q}”.` : "No skills to install yet."}
            </p>
          ) : (
            <ul aria-label="Skills" className="grid divide-y">
              {candidates.map((c) => (
                <CandidateRow
                  key={c.skillId}
                  candidate={c}
                  agentName={agentName}
                  installed={installed.has(c.skillId)}
                  busy={props.busySkillId === c.skillId}
                  viewerId={props.viewerId}
                  onInstall={props.onInstall}
                />
              ))}
            </ul>
          )}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

function CandidateRow({
  candidate: c,
  agentName,
  installed,
  busy,
  viewerId,
  onInstall,
}: {
  candidate: BotSkillCandidate;
  agentName: string;
  installed: boolean;
  busy: boolean;
  viewerId: string | undefined;
  onInstall: (skillId: string) => void;
}) {
  const refused = !c.canInstall;
  const reasonId = `bot-skill-reason-${c.skillId}`;
  return (
    <li
      data-testid="bot-skills-candidate"
      data-skill-id={c.skillId}
      className="flex min-w-0 items-center gap-3 py-2.5"
    >
      <span className="grid min-w-0 flex-1 gap-1">
        <span className="truncate font-medium text-sm">{c.title}</span>
        <ScopeChip
          scope={c.scope.kind}
          unitName={c.scope.unitName}
          projectName={c.scope.projectName}
          owner={c.owner ? { name: c.owner.name, isViewer: c.owner.id === viewerId } : null}
        />
        {refused && !installed ? (
          <span id={reasonId} className="text-muted-foreground text-xs leading-snug">
            {candidateReason(c.reason, agentName)}
          </span>
        ) : null}
      </span>
      {installed ? (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[13px] text-emerald-700 dark:text-emerald-400">
          <CircleCheck aria-hidden className="size-4" />
          Installed
        </span>
      ) : (
        <Button
          variant="outline"
          size="sm"
          aria-label={`Install ${c.title} on ${agentName}`}
          aria-describedby={refused ? reasonId : undefined}
          disabled={refused || busy}
          className="shrink-0 max-sm:h-11"
          onClick={() => onInstall(c.skillId)}
        >
          {busy ? <Spinner /> : null}
          {busy ? "Installing…" : "Install"}
        </Button>
      )}
    </li>
  );
}
