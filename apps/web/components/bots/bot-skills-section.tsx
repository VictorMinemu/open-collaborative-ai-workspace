"use client";

import { type BotSkillsView, type SkillVersionRef, STORE_SKILL_LIMITS } from "@ocw/contracts";
import { Lock, Plus, X } from "lucide-react";
import Link from "next/link";
import { ScopeChip } from "@/components/skills/scope-chip";
import { SkillBadges } from "@/components/skills/skill-badges";
import { Button, buttonVariants } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/**
 * 07.27 (D-17, D-22, D-58, U-19, U-33; UI-SPEC § 9): the content of a bot's **Skills** section, which plan 35 puts in
 * `SheetSection title="Skills"` after Capabilities. A team bot lists its Required skills (lock, who requires it, no
 * acts) and the skills Installed on it (scope chip, the version it follows, Remove), with "{n} of 50" and Install a
 * skill…; a viewer without `bot.configure` (the view's `canConfigure`) reads the same lists without a control. A
 * personal agent uses its owner's skills, so it shows one line and a link to Skills, never a list (N1). Presentational:
 * the caller loads the view and runs every decision through the API.
 */

/** What a row's version Select asks for: follow stable, follow candidates, or stay on one version. */
export type BotSkillChannelChoice = "stable" | "candidate" | { pin: SkillVersionRef };

type Installed = BotSkillsView["installed"][number];
type Required = BotSkillsView["required"][number];

export interface BotSkillsSectionProps {
  agentName: string;
  view: BotSkillsView | null;
  state: "loading" | "error" | "ready";
  /** The row whose install, channel change or removal is in flight. */
  busySkillId: string | null;
  onInstallOpen: () => void;
  onRemove: (skillId: string) => void;
  /** Fired only for a choice other than the one in effect. */
  onChannel: (skillId: string, choice: BotSkillChannelChoice) => void;
  onRetry: () => void;
  /**
   * The version each installed skill runs on the bot now, when the caller knows it: the Select then offers "Pin {v}"
   * for it. A pinned row always offers its pin.
   */
  runningVersions?: Readonly<Record<string, SkillVersionRef>>;
}

const MUTED = "text-[13px] text-muted-foreground leading-relaxed";
const CAP = STORE_SKILL_LIMITS.installs;

function requiredByWords(row: Required): string {
  return row.requiredBy.kind === "org"
    ? "Required by the company"
    : `Required by ${row.requiredBy.unitName ?? "a team"}`;
}

/** The Select's items: values, and the words the trigger shows ("Stable" / "New versions" / "Pinned {v}"). */
function channelItems(row: Installed, running: SkillVersionRef | undefined) {
  const pin = row.pinnedVersion ?? running ?? null;
  const items = [
    { value: "stable", label: "Stable", option: "Stable" },
    { value: "candidate", label: "New versions", option: "Try new versions" },
  ];
  if (pin)
    items.push({ value: `pin:${pin.seq}`, label: `Pinned ${pin.version}`, option: `Pin ${pin.version}` });
  return { items, pin };
}

function currentValue(row: Installed): string {
  return row.pinnedVersion ? `pin:${row.pinnedVersion.seq}` : row.channel;
}

function versionWords(row: Installed): string {
  if (row.pinnedVersion) return `Pinned ${row.pinnedVersion.version}`;
  return row.channel === "candidate" ? "New versions" : "Stable";
}

export function BotSkillsSection(props: BotSkillsSectionProps) {
  const { agentName, view, state } = props;

  if (state === "loading" || (state === "ready" && !view)) {
    return (
      <div data-testid="bot-skills-section" aria-busy="true" className="grid gap-2">
        {["w-2/3", "w-1/2", "w-3/4"].map((w) => (
          <Skeleton key={w} className={cn("h-9 motion-reduce:animate-none", w)} />
        ))}
      </div>
    );
  }

  if (state === "error" || !view) {
    return (
      <div data-testid="bot-skills-section" className="grid justify-items-start gap-2">
        <p className={MUTED}>Couldn't load this bot's skills.</p>
        <Button variant="outline" size="sm" data-testid="bot-skills-retry" onClick={props.onRetry}>
          Try again
        </Button>
      </div>
    );
  }

  if (view.personal) {
    return (
      <div data-testid="bot-skills-section">
        <p
          data-testid="bot-skills-personal"
          className={cn(MUTED, "flex flex-wrap items-center gap-x-2 gap-y-1")}
        >
          <span>{`${agentName} uses your skills: ${view.inUse ?? 0} in use.`}</span>
          <Link
            href="/skills"
            className={cn(buttonVariants({ variant: "link", size: "sm" }), "h-auto px-0 max-sm:min-h-11")}
          >
            Manage them in Skills
          </Link>
        </p>
      </div>
    );
  }

  const configure = view.canConfigure;
  return (
    <div data-testid="bot-skills-section" className="grid gap-5">
      {view.required.length > 0 ? (
        <div className="grid gap-1.5">
          <h4 className="font-medium text-[13px]">Required</h4>
          <ul
            data-testid="bot-skills-required"
            aria-label="Required"
            className="grid divide-y rounded-lg border"
          >
            {view.required.map((row) => (
              <li key={row.skillId} className="flex min-w-0 items-center gap-2.5 px-3 py-2.5">
                <Lock aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-sm">{row.title}</span>
                  <span className="block truncate text-muted-foreground text-xs">{requiredByWords(row)}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div data-testid="bot-skills-installed" className="grid gap-1.5">
        <div className="flex items-baseline justify-between gap-3">
          <h4 className="min-w-0 truncate font-medium text-[13px]">{`Installed on ${agentName}`}</h4>
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">{`${view.installedCount} of ${CAP}`}</span>
        </div>
        {view.installed.length === 0 ? (
          <p className={MUTED}>{`No skills installed on ${agentName}. Required skills still apply.`}</p>
        ) : (
          <ul aria-label={`Installed on ${agentName}`} className="grid divide-y rounded-lg border">
            {view.installed.map((row) => (
              <InstalledRow
                key={row.skillId}
                row={row}
                agentName={agentName}
                configure={configure}
                busy={props.busySkillId === row.skillId}
                running={props.runningVersions?.[row.skillId]}
                onChannel={props.onChannel}
                onRemove={props.onRemove}
              />
            ))}
          </ul>
        )}
        {configure ? (
          <div>
            <Button
              variant="outline"
              size="sm"
              data-testid="bot-skills-install"
              className="max-sm:h-11 max-sm:w-full"
              onClick={props.onInstallOpen}
            >
              <Plus aria-hidden />
              Install a skill…
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function InstalledRow({
  row,
  agentName,
  configure,
  busy,
  running,
  onChannel,
  onRemove,
}: {
  row: Installed;
  agentName: string;
  configure: boolean;
  busy: boolean;
  running: SkillVersionRef | undefined;
  onChannel: BotSkillsSectionProps["onChannel"];
  onRemove: BotSkillsSectionProps["onRemove"];
}) {
  const { items, pin } = channelItems(row, running);
  const current = currentValue(row);
  const pick = (value: string | null) => {
    if (!value || value === current) return;
    if (value === "stable" || value === "candidate") onChannel(row.skillId, value);
    else if (pin && value === `pin:${pin.seq}`) onChannel(row.skillId, { pin });
  };
  return (
    <li
      data-testid="bot-skill-row"
      data-skill-id={row.skillId}
      className="grid gap-2 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-3"
    >
      <span className="grid min-w-0 gap-1">
        <span className="truncate font-medium text-sm">{row.title}</span>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <ScopeChip
            scope={row.scope.kind}
            unitName={row.scope.unitName}
            projectName={row.scope.projectName}
          />
          <SkillBadges
            outside={false}
            warnings={0}
            archived={row.archived}
            hidden={false}
            followsCandidates={false}
            pinnedVersion={null}
          />
        </span>
      </span>
      {configure ? (
        <span className="flex items-center gap-1.5">
          <Select items={items} value={current} onValueChange={pick} disabled={busy}>
            <SelectTrigger
              data-testid="bot-skill-channel"
              aria-label={`Version of ${row.title} on ${agentName}`}
              className="h-8 min-w-0 flex-1 sm:w-40 sm:flex-none max-sm:h-11"
            />
            <SelectContent>
              {items.map((i) => (
                <SelectItem key={i.value} value={i.value}>
                  {i.option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove ${row.title} from ${agentName}`}
            disabled={busy}
            className="shrink-0 max-sm:size-11"
            onClick={() => onRemove(row.skillId)}
          >
            {busy ? <Spinner /> : <X aria-hidden />}
          </Button>
        </span>
      ) : (
        <span className="text-muted-foreground text-xs sm:text-right">{versionWords(row)}</span>
      )}
    </li>
  );
}
