"use client";

import { FolderKanban, FolderPlus, Laptop, type LucideIcon, Server } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { TOUCH } from "../new-session-sections";
import { folderCallback } from "../projects/new-project/model";
import { NewProjectDialog } from "../projects/new-project-dialog";
import type { NoFolderCase } from "./model";

const CASES: Record<NoFolderCase, { icon: LucideIcon; title: string }> = {
  create: { icon: FolderPlus, title: "Create your first project" },
  "no-device": { icon: Server, title: "No computer is ready for projects yet" },
  "cannot-create": { icon: FolderKanban, title: "No folders yet" },
};

function bodyText(kind: NoFolderCase, canPair: boolean): string {
  if (kind === "create")
    return "A project is a shared folder for your team's work. We set it up on a computer for you.";
  if (kind === "no-device") {
    return canPair
      ? "Connect a computer, or ask an admin to turn on project creation on a server."
      : "Ask an admin to turn on project creation on a server.";
  }
  return "Ask your team lead to add you to a project.";
}

/**
 * What New session shows with no folder to start on (UI-SPEC § 1.8, D-12), in place of the prompt and the chips: create
 * a first project (the New project dialog, whose new folder comes back chosen), no computer ready for projects yet (the way to pair for those who
 * may), or no right to create anywhere. Never a console command.
 */
export function NoFolderState({
  case: kind,
  canPair,
  onNavigate,
  onProjectCreated,
}: {
  case: NoFolderCase;
  canPair: boolean;
  /** A link leaves the dialog: close it first. */
  onNavigate?: (() => void) | undefined;
  /** The folder of a project created from here: New session returns to its normal layout with it chosen (§ 1.8). */
  onProjectCreated?: ((folderId: string) => void) | undefined;
}) {
  // Mounted on first use only: the dialog fetches the units the viewer may create in when it opens.
  const [creating, setCreating] = useState<boolean | null>(null);
  const { icon: Icon, title } = CASES[kind];
  return (
    <div
      data-testid="new-session-empty"
      data-case={kind}
      className="grid justify-items-center gap-3 px-5 py-10 text-center"
    >
      <span className="flex size-10 items-center justify-center rounded-xl border bg-card text-primary shadow-xs">
        <Icon aria-hidden className="size-5" />
      </span>
      <div className="grid max-w-sm gap-1">
        <p className="font-medium text-sm">{title}</p>
        <p className="text-[13px] text-muted-foreground leading-relaxed">{bodyText(kind, canPair)}</p>
      </div>
      {kind === "create" ? (
        <Button
          type="button"
          size="sm"
          data-testid="new-session-create-project"
          onClick={() => setCreating(true)}
          className={TOUCH}
        >
          <FolderPlus aria-hidden /> Create project
        </Button>
      ) : null}
      {kind === "no-device" && canPair ? (
        <Link
          href="/settings/devices?add=1"
          onClick={onNavigate}
          className={buttonVariants({ size: "sm", variant: "outline", className: TOUCH })}
        >
          <Laptop aria-hidden /> Add a device
        </Link>
      ) : null}
      {kind === "create" && creating !== null ? (
        <NewProjectDialog
          open={creating}
          onOpenChange={(o) => setCreating(o)}
          onCreated={folderCallback(onProjectCreated)}
        />
      ) : null}
    </div>
  );
}
