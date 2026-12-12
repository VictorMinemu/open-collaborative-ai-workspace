"use client";

import type { SessionSkillsView } from "@ocw/contracts";
import { Puzzle } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import { scopeWords } from "@/lib/skills-model";
import { cn } from "@/lib/utils";
import { ControlChip, ControlSurface, useSheetSurface } from "./control-surface";

/**
 * 07.27 (D-23, D-24, D-58, U-24; UI-SPEC § 12): the session footer's skills chip, after the browser chip. It says how
 * many skills the session loaded and opens the list (a popover; a sheet below 640). The list is per viewer: the API
 * sends only the names this viewer may read (a link to the skill when it carries an id) and counts the rest in
 * `hidden`, which the list's last line states as it is, never computed here. A session without skills shows no
 * chip (N2); a runtime too old for skills reads "Skills off" and says who can update it. The chip is the only Work Zone
 * UI of skills: the composer is untouched.
 */

export interface SkillsChipProps {
  /** The per-viewer `GET /work-sessions/:id/skills` answer; null/undefined before it arrives or from an older API. */
  view: SessionSkillsView | null | undefined;
  /** The device owner's name and the device's, for "Ask {owner} to update the runtime on {device}." */
  ownerName: string;
  deviceName: string;
  /** Overrides the view's `deviceOwner` when the caller already knows it. */
  isDeviceOwner?: boolean;
  /** Overrides the view's `shared` when the caller already knows it. */
  sharedSession?: boolean;
}

const TITLE = "Skills in this session";
const UPDATE_SENTENCE = "Update the runtime to use skills.";

const plural = (n: number) => (n === 1 ? "1 skill" : `${n} skills`);

export function SkillsChip(props: SkillsChipProps) {
  const [open, setOpen] = useState(false);
  const sheet = useSheetSurface();
  const { view } = props;
  if (!view || view.state === "none") return null;

  const off = view.state === "runtime_too_old";
  const total = view.skills.length + view.hidden;
  if (!off && total === 0) return null;

  const label = off ? "Skills off: update the runtime" : `${plural(total)} loaded`;
  const trigger = (
    <ControlChip
      data-testid="session-skills-chip"
      data-state={off ? "off" : view.state}
      aria-label={label}
      title={off ? UPDATE_SENTENCE : TITLE}
      className="group h-full shrink-0 justify-center rounded-full bg-transparent px-0 hover:bg-transparent data-popup-open:bg-transparent max-sm:-mx-2 max-sm:min-h-11 max-sm:min-w-11 sm:min-w-0"
    >
      <span
        className={cn(
          "inline-flex h-6 min-w-0 max-w-full items-center gap-1 rounded-full px-2 font-medium text-[12px] transition-colors group-focus-visible:ring-[3px] group-focus-visible:ring-ring/40",
          off
            ? "bg-muted/60 text-muted-foreground group-hover:bg-accent group-data-popup-open:bg-accent"
            : "bg-muted text-foreground group-hover:bg-accent group-data-popup-open:bg-accent",
        )}
      >
        <Puzzle aria-hidden className="size-3.5 shrink-0" />
        {off ? (
          <span className="truncate max-sm:sr-only">Skills off</span>
        ) : (
          <span className="truncate tabular-nums">
            {total}
            <span className="max-sm:sr-only">{total === 1 ? " skill" : " skills"}</span>
          </span>
        )}
      </span>
    </ControlChip>
  );

  const isOwner = props.isDeviceOwner ?? view.deviceOwner;
  const shared = props.sharedSession ?? view.shared;

  return (
    <ControlSurface
      trigger={trigger}
      title={TITLE}
      testId="session-skills-popover"
      open={open}
      onOpenChange={setOpen}
      className="w-80 max-w-[calc(100vw-1rem)]"
    >
      <div className="grid gap-1 px-1.5 py-1 sm:px-1">
        {sheet ? null : <p className="px-1 pt-1 pb-0.5 font-medium text-[13px]">{TITLE}</p>}
        {off ? (
          <div className="grid gap-2 px-1 py-1">
            <p className="text-[13px] leading-snug">{UPDATE_SENTENCE}</p>
            {isOwner ? (
              <Link
                href="/settings/devices"
                data-testid="session-skills-update"
                data-surface-item
                className={cn(
                  buttonVariants({ variant: "outline", size: "sm" }),
                  "justify-self-start max-sm:h-11",
                )}
              >
                Update the runtime
              </Link>
            ) : (
              <p data-testid="session-skills-update" className="text-muted-foreground text-xs leading-snug">
                {`Ask ${props.ownerName} to update the runtime on ${props.deviceName}.`}
              </p>
            )}
          </div>
        ) : (
          <>
            {view.skills.length > 0 ? (
              <ul aria-label={TITLE} className="grid gap-0.5">
                {view.skills.map((s, i) => (
                  <li
                    key={s.id ?? `${s.title}-${i}`}
                    className="flex min-w-0 items-baseline gap-2 rounded-lg px-1 py-1.5 max-sm:min-h-11 max-sm:items-center max-sm:py-0"
                  >
                    {s.id ? (
                      <Link
                        href={`/skills/${s.id}`}
                        data-surface-item
                        className="min-w-0 truncate rounded-sm font-medium text-[13px] text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/30 max-sm:leading-11"
                      >
                        {s.title}
                      </Link>
                    ) : (
                      <span className="min-w-0 truncate font-medium text-[13px]">{s.title}</span>
                    )}
                    <span className="shrink-0 text-muted-foreground text-xs">
                      {scopeWords(s.scope).short}
                    </span>
                    <span className="shrink-0 font-mono text-muted-foreground text-xs">{s.version}</span>
                    {s.required ? (
                      <span className="ml-auto shrink-0 text-muted-foreground text-xs">Required</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {view.hidden > 0 ? (
              <p className="px-1 text-muted-foreground text-xs">{`and ${view.hidden} more you can't see`}</p>
            ) : null}
            <div className="mt-1 grid gap-1 border-t px-1 pt-2 pb-1 text-muted-foreground text-xs leading-snug">
              <p>Loaded when the session started. New versions apply at the next start or resume.</p>
              {shared ? <p>Your personal skills don't load in shared sessions.</p> : null}
            </div>
          </>
        )}
      </div>
    </ControlSurface>
  );
}
