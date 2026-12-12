"use client";

import { Check, ChevronDown, Lock, PinOff, Plus } from "lucide-react";
import { useId, useState } from "react";
import { AiChatMenu, AiChatMenuItem, AiChatMenuSeparator } from "@/components/ai-chat/ai-chat-header";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import type { SkillState } from "@/lib/skills-model";
import { cn } from "@/lib/utils";

/**
 * The one install control (07.27 D-17, D-19, S3, S4, U-5, U-6; UI-SPEC § 1.4, § 2.2, § 5.2), the same on rows, the skill
 * page and bot settings:
 *
 * - **Install**: one tap, no dialog (`outline sm` in rows, `default sm` on the page); "Installing…" while pending; at the
 *   install cap it stays focusable, `aria-disabled`, with the reason under it.
 * - **Installed**: opens the Installed menu (a dropdown, a bottom sheet below 640): Stable · Try new versions (scoped
 *   skills with a candidate) · Pin this version (· Unpin when pinned) · Uninstall.
 * - **Required**: the lock; its popover says who requires it and who can change it. It replaces Install, Uninstall and
 *   the channel choices: the person is never offered an act the server would refuse (S4).
 * - **Always on** (built-in skills) and **Archived** (12 muted text).
 *
 * It renders the state it is given and fires the callbacks; the server decides every act and the wiring plans own the
 * outcomes (toasts, Undo). Row variant below 768: icon-only 44 × 44 controls with their accessible names.
 */

export type SkillRequiredBy = { kind: "unit"; name: string } | { kind: "company" };

export interface SkillStateControlProps {
  state: SkillState;
  /** The skill's title (menu sheet title, accessible names). */
  title: string;
  /** The viewer's channel: stable, or candidates ("Try new versions"). */
  channel: "stable" | "candidate";
  /** The stable version. */
  version: string;
  /** The candidate version, when the skill has one. */
  candidateVersion: string | null;
  /** The version the viewer pinned, or null. */
  pinned: string | null;
  /** Who requires it (state `required`). */
  requiredBy: SkillRequiredBy | null;
  /** The version a rule sets, or null when the rule follows stable. */
  ruleVersion: string | null;
  /** Personal skills have no candidates (D-04): no "Try new versions". */
  isPersonal: boolean;
  /** The viewer reached the install cap. */
  capReached: boolean;
  /** An install is pending. */
  busy: boolean;
  variant: "row" | "page";
  onInstall: () => void;
  /** Follow stable (unpinned) or candidates. Not fired for the choice already in effect. */
  onChannel: (channel: "stable" | "candidate") => void;
  /** Pin the version running now. */
  onPin: () => void;
  onUnpin: () => void;
  onUninstall: () => void;
}

const INSTALL_CAP_REASON = "You've installed 50 skills. Uninstall one to install another.";
const BUILTIN_TOOLTIP = "Built into OCW. Every agent can read it.";

/** Row controls are icon-only 44 × 44 below 768 (the words stay for screen readers through `aria-label`). */
const ROW_ICON_ONLY = "max-md:size-11";
const ROW_LABEL = "max-md:sr-only";
/** 07.27-39: the skill page's control is a 44 px target below 1024, like every other act there. */
const PAGE_TOUCH = "max-lg:h-11";

/** The body of the Required popover (S4): who requires it, its version, who can change it. No acts. */
export function RequiredPopover({
  requiredBy,
  ruleVersion,
}: {
  requiredBy: SkillRequiredBy;
  ruleVersion: string | null;
}) {
  const who = requiredBy.kind === "unit" ? requiredBy.name : "the company";
  return (
    <div data-testid="skill-required-popover" className="grid gap-1.5 text-[13px] leading-snug">
      <p className="font-medium text-foreground">{`Required by ${who}. It's on for you everywhere and can't be removed.`}</p>
      <p className="text-muted-foreground text-xs">
        {ruleVersion ? `Version: ${ruleVersion}, set by the rule` : "Version: follows stable"}
      </p>
      <p className="text-muted-foreground text-xs">
        {requiredBy.kind === "unit"
          ? `Ask a lead of ${requiredBy.name} to change it.`
          : "Ask an admin to change it."}
      </p>
    </div>
  );
}

/** The radio mark of a Version item: a check for the choice in effect, an empty slot otherwise. */
function Mark({ on }: { on: boolean }) {
  return on ? <Check aria-hidden /> : <span aria-hidden className="size-4 shrink-0" />;
}

function InstalledMenu(props: SkillStateControlProps) {
  const { title, channel, version, candidateVersion, pinned, isPersonal, variant } = props;
  const [open, setOpen] = useState(false);
  const current = pinned ? "pinned" : channel;
  const running = channel === "candidate" && candidateVersion ? candidateVersion : version;
  const row = variant === "row";
  const choose = (next: "stable" | "candidate") => {
    if (current !== next) props.onChannel(next);
  };
  return (
    <AiChatMenu
      title={title}
      open={open}
      onOpenChange={setOpen}
      testId="skill-installed-surface"
      contentClassName="w-72"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          data-testid="skill-installed"
          aria-label={row ? `${title} installed, options` : undefined}
          className={cn(row ? ROW_ICON_ONLY : PAGE_TOUCH)}
        >
          <Check aria-hidden />
          <span className={cn(row && ROW_LABEL)}>Installed</span>
          <ChevronDown aria-hidden className={cn("size-3.5 text-muted-foreground", row && "max-md:hidden")} />
        </Button>
      }
    >
      <div data-testid="skill-installed-menu">
        <p
          role="presentation"
          className="px-2 pt-1.5 pb-1 font-medium text-[11px] text-muted-foreground uppercase tracking-wider"
        >
          Version
        </p>
        <AiChatMenuItem
          testId="skill-channel-stable"
          icon={<Mark on={current === "stable"} />}
          description="Gets each new stable version."
          trailing="Recommended"
          onSelect={() => choose("stable")}
        >
          {`Stable · ${version}`}
        </AiChatMenuItem>
        {!isPersonal && candidateVersion ? (
          <AiChatMenuItem
            testId="skill-channel-candidate"
            icon={<Mark on={current === "candidate"} />}
            description="Gets candidates before everyone else."
            onSelect={() => choose("candidate")}
          >
            {`Try new versions · ${candidateVersion}`}
          </AiChatMenuItem>
        ) : null}
        <AiChatMenuItem
          testId="skill-channel-pin"
          icon={<Mark on={current === "pinned"} />}
          description={`Stays on ${pinned ?? running} until you change it.`}
          onSelect={() => {
            if (!pinned) props.onPin();
          }}
        >
          {pinned ? `Pinned · ${pinned}` : `Pin this version · ${running}`}
        </AiChatMenuItem>
        {pinned ? (
          <AiChatMenuItem testId="skill-channel-unpin" icon={<PinOff />} onSelect={props.onUnpin}>
            Unpin
          </AiChatMenuItem>
        ) : null}
        <AiChatMenuSeparator />
        <AiChatMenuItem
          testId="skill-uninstall"
          icon={<span aria-hidden className="size-4 shrink-0" />}
          onSelect={props.onUninstall}
        >
          Uninstall
        </AiChatMenuItem>
      </div>
    </AiChatMenu>
  );
}

function InstallButton(props: SkillStateControlProps) {
  const { title, variant, capReached, busy } = props;
  const reasonId = useId();
  const row = variant === "row";
  return (
    <span className={cn("inline-flex flex-col gap-1", row ? "items-end" : "items-start")}>
      <Button
        variant={row ? "outline" : "default"}
        size="sm"
        data-testid="skill-install"
        aria-label={row ? `Install ${title}` : undefined}
        aria-disabled={capReached || undefined}
        aria-describedby={capReached ? reasonId : undefined}
        aria-busy={busy || undefined}
        onClick={() => {
          if (!capReached && !busy) props.onInstall();
        }}
        className={cn(row ? ROW_ICON_ONLY : PAGE_TOUCH, capReached && "cursor-not-allowed opacity-50")}
      >
        {busy ? <Spinner /> : <Plus aria-hidden />}
        <span className={cn(row && ROW_LABEL)}>{busy ? "Installing…" : "Install"}</span>
      </Button>
      {capReached ? (
        <span id={reasonId} className="text-muted-foreground text-xs">
          {INSTALL_CAP_REASON}
        </span>
      ) : null}
    </span>
  );
}

function RequiredControl(props: SkillStateControlProps) {
  const { title, variant, requiredBy, ruleVersion } = props;
  const row = variant === "row";
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            data-testid="skill-required"
            aria-label={row ? `${title} is required, details` : undefined}
            className={cn(row ? ROW_ICON_ONLY : PAGE_TOUCH)}
          />
        }
      >
        <Lock aria-hidden />
        <span className={cn(row && ROW_LABEL)}>Required</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-3">
        <RequiredPopover requiredBy={requiredBy ?? { kind: "company" }} ruleVersion={ruleVersion} />
      </PopoverContent>
    </Popover>
  );
}

export function SkillStateControl(props: SkillStateControlProps) {
  switch (props.state) {
    case "none":
      return <InstallButton {...props} />;
    case "installed":
    case "hidden":
      return <InstalledMenu {...props} />;
    case "required":
      return <RequiredControl {...props} />;
    case "builtin":
      return (
        <Tooltip content={BUILTIN_TOOLTIP}>
          <span
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip's words must be reachable by keyboard.
            tabIndex={0}
            className="rounded-sm text-muted-foreground text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Always on
          </span>
        </Tooltip>
      );
    case "archived":
      return <span className="text-muted-foreground text-xs">Archived</span>;
  }
}
