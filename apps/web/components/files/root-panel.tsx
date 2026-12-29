"use client";

import type { SandboxBlocked, SavedQuota } from "@ocw/contracts";
import {
  Container,
  FolderDown,
  HardDrive,
  type LucideIcon,
  Moon,
  PowerOff,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { sandboxIs } from "@/lib/sandbox-words";
import { cn } from "@/lib/utils";
import { SavedQuotaLine } from "./saved-quota-line";

/**
 * What a root's panel says (UI-SPEC § 2.3): the sandbox's state as the Files page sees it (`timeout` = still starting
 * after 60 s, `stale` = its files are the last ones that arrived, `bot_off`, `org_off` and `killed` = the switch that
 * keeps it from starting), and Saved with or without files.
 */
export type RootPanelState =
  | "asleep"
  | "starting"
  | "timeout"
  | "absent"
  | "full"
  | "error"
  | "stale"
  | SandboxBlocked
  | "running"
  | "empty"
  | "ready";

export interface RootPanelProps {
  root: "sandbox" | "saved";
  state: RootPanelState;
  agentName: string;
  /** The viewer may start the sandbox (`viewerCan.control`): only then does Wake it show. */
  canControl?: boolean;
  /** The viewer may open the organization's Sandbox & Browser settings. */
  canOpenSettings?: boolean;
  /** The wake request is running. */
  waking?: boolean;
  /** Try again is running. */
  retrying?: boolean;
  /** The switch-on request is running. */
  turningOn?: boolean;
  /** Why the last Wake it or Turn it on failed. */
  error?: string | null;
  /** Saved: the quota line (absent while it loads or when it fails). */
  quota?: SavedQuota | null;
  onWake?: () => void;
  onRetry?: () => void;
  onTurnOn?: () => void;
  /** `panel`: centred in the viewer pane; `inline`: above a phone level's rows. */
  variant?: "panel" | "inline";
  className?: string;
}

/** Whether a root has something to say in its panel (otherwise opening it only toggles it, UI-SPEC § 2.2). */
export function rootPanelHasContent(root: RootPanelProps["root"], state: RootPanelState): boolean {
  return root === "saved" || state !== "running";
}

/**
 * A root's panel in the viewer pane (UI-SPEC § 2.3, D-31): the sandbox asleep (Wake it only for people who control
 * it, through the lifecycle the Sandbox tab already uses), waking, not woken in 60 s, not created yet, full, failing or
 * switched off; Saved empty or with its quota line. Every sandbox state says what a sandbox is and what the person can do
 * (ADR-0155); nothing here decides access.
 */
export function RootPanel({
  root,
  state,
  agentName,
  canControl = false,
  canOpenSettings = false,
  waking = false,
  retrying = false,
  turningOn = false,
  error = null,
  quota,
  onWake,
  onRetry,
  onTurnOn,
  variant = "panel",
  className,
}: RootPanelProps) {
  const retry = onRetry ? (
    <Button
      variant="outline"
      size="sm"
      data-testid="sandbox-retry"
      className="max-lg:h-11"
      disabled={retrying}
      onClick={onRetry}
    >
      {retrying ? <Spinner className="size-3.5" /> : <RotateCcw />}
      {retrying ? "Trying…" : "Try again"}
    </Button>
  ) : null;
  const what = sandboxIs(agentName);
  const settings = canOpenSettings ? (
    <Button
      variant="outline"
      size="sm"
      className="max-lg:h-11"
      nativeButton={false}
      render={<Link href="/settings/sandbox" />}
    >
      Open settings
    </Button>
  ) : null;

  let body: { icon: LucideIcon; title: ReactNode; text?: string; action?: ReactNode; busy?: boolean } | null =
    null;
  if (root === "saved") {
    body =
      state === "empty"
        ? {
            icon: FolderDown,
            title: "Nothing saved yet",
            text: "Use Save to Docs on any attachment to keep a copy here. Copies stay even if the message is deleted.",
          }
        : { icon: FolderDown, title: "Saved" };
  } else {
    switch (state) {
      case "asleep":
        body = {
          icon: Moon,
          title: `${agentName}'s sandbox is asleep`,
          text: `${what} You can open its files while it sleeps, and it wakes when ${agentName} needs it.`,
          action: canControl ? (
            <Button
              variant="outline"
              size="sm"
              data-testid="sandbox-wake"
              className="max-lg:h-11"
              disabled={waking}
              onClick={onWake}
            >
              {waking ? (
                <>
                  <Spinner className="size-3.5" />
                  Waking…
                </>
              ) : (
                "Wake it"
              )}
            </Button>
          ) : null,
        };
        break;
      case "starting":
        body = { icon: Moon, title: "Waking the sandbox…", text: what, busy: true };
        break;
      case "timeout":
        body = { icon: Moon, title: `${agentName}'s sandbox didn't wake up.`, text: what, action: retry };
        break;
      case "absent":
        body = {
          icon: Container,
          title: `${agentName} has no sandbox yet`,
          text: `${what} It's created the first time ${agentName} needs it.`,
        };
        break;
      case "full":
        body = { icon: HardDrive, title: "Disk full", text: `${what} Delete files to make room.` };
        break;
      case "error":
        body = {
          icon: TriangleAlert,
          title: `Couldn't load ${agentName}'s sandbox.`,
          text: `${what} It isn't answering right now. This page keeps trying.`,
          action: retry,
        };
        break;
      case "stale":
        body = {
          icon: TriangleAlert,
          title: "These files may be out of date",
          text: `${agentName}'s sandbox isn't answering right now, so you see its last files. This page keeps trying.`,
          action: retry,
        };
        break;
      case "bot_off":
        body = {
          icon: PowerOff,
          title: `${agentName}'s sandbox is turned off`,
          text: `${what} Files already there are kept.`,
          action: onTurnOn ? (
            <Button
              size="sm"
              data-testid="sandbox-turn-on"
              className="max-lg:h-11"
              disabled={turningOn}
              onClick={onTurnOn}
            >
              {turningOn ? <Spinner className="size-3.5" /> : null}
              {turningOn ? "Turning on…" : "Turn it on"}
            </Button>
          ) : null,
        };
        break;
      case "org_off":
        body = {
          icon: PowerOff,
          title: "Sandboxes are off in your organization",
          text: canOpenSettings
            ? `${what} You can turn them on for everyone in Settings › Sandbox & Browser.`
            : `${what} Ask an admin to turn them on in Settings › Sandbox & Browser.`,
          action: settings,
        };
        break;
      case "killed":
        body = {
          icon: PowerOff,
          title: "An admin stopped every sandbox",
          text: canOpenSettings
            ? `${what} Files are kept. You can start them again in Settings › Sandbox & Browser.`
            : `${what} Files are kept. Ask an admin when they start again.`,
          action: settings,
        };
        break;
      default:
        body = null;
    }
  }
  if (!body) return null;
  const Icon = body.icon;
  const showQuota = root === "saved" && quota;

  return (
    <section
      data-testid="files-root-panel"
      data-root={root}
      data-state={state}
      aria-busy={body.busy || waking || undefined}
      className={cn(
        "flex flex-col items-center text-center",
        variant === "panel" ? "flex-1 justify-center px-6 py-12" : "border-b px-4 py-5",
        className,
      )}
    >
      <span
        aria-hidden
        className="mb-3 flex size-10 items-center justify-center rounded-xl bg-muted text-muted-foreground"
      >
        <Icon className="size-5" />
      </span>
      <h2 className="flex items-center gap-2 font-semibold text-[15px] leading-snug">
        {body.busy ? <Spinner className="size-3.5" /> : null}
        {body.title}
      </h2>
      {body.text ? (
        <p className="mt-1 max-w-sm text-balance text-[13px] text-muted-foreground">{body.text}</p>
      ) : null}
      {error && root === "sandbox" ? (
        <p role="alert" className="mt-3 max-w-sm text-balance text-[13px] text-destructive">
          {error}
        </p>
      ) : null}
      {body.action ? <div className="mt-4">{body.action}</div> : null}
      {showQuota ? <SavedQuotaLine quota={quota} className="mt-5 w-full max-w-xs text-left" /> : null}
    </section>
  );
}
