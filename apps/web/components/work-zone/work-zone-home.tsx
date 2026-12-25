"use client";

import type { WorkSession } from "@ocw/contracts";
import {
  ArrowRight,
  FolderKanban,
  FolderPlus,
  Laptop,
  Plus,
  Server,
  ShieldCheck,
  SquareTerminal,
  Users,
} from "lucide-react";
import Link from "next/link";
import { EmptyState } from "@/components/common/empty-state";
import { PageHeader } from "@/components/shell/page-header";
import { Button, buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCan } from "@/lib/permissions";
import { useMe } from "@/lib/queries";
import { cn, relativeTime } from "@/lib/utils";
import { useWorkProjects } from "@/lib/work-project-queries";
import { useDevices, useProjects, useWorkSessions } from "@/lib/workzone-queries";
import { OnlineDot, RuntimeLogo, StatusChip } from "./meta";
import { VisibilityMarker, VisibilitySrSuffix } from "./visibility/visibility-marker";
import { useWorkZone } from "./work-zone-context";

/** What the Work Zone home shows (UI-SPEC § 9). */
export type HomeState =
  | "connect"
  | "no-computer"
  | "create-first"
  | "no-folders"
  | "first-session"
  | "sessions";

/**
 * No device: pairing for viewers who may pair, else "No computer is ready yet" (D-02 standard members). Devices but no
 * folder: "Create your first project" for every member who may create (D-01, D-12), else who to ask.
 */
export function homeState(v: {
  hasDevice: boolean;
  hasProject: boolean;
  hasSessions: boolean;
  canCreate: boolean;
  canPair: boolean;
}): HomeState {
  if (!v.hasDevice) return v.canPair ? "connect" : "no-computer";
  if (!v.hasProject) return v.canCreate ? "create-first" : "no-folders";
  return v.hasSessions ? "sessions" : "first-session";
}

/** The home's empty states; never a console command (D-12, T-07.22-32-02). */
export function WorkZoneHomeEmpty({
  state,
  onCreateProject,
  onNewSession,
}: {
  state: Exclude<HomeState, "sessions">;
  onCreateProject: () => void;
  onNewSession: () => void;
}) {
  switch (state) {
    case "connect":
      return (
        <EmptyState
          icon={Laptop}
          title="Connect your computer"
          description="Pair a device to run Claude Code or Codex on your repositories, with your own subscription. Your team follows, prompts and approves from here."
        >
          <Link href="/settings/devices?add=1" className={buttonVariants()} data-testid="connect-device">
            <Laptop /> Add a device
          </Link>
        </EmptyState>
      );
    case "no-computer":
      return (
        <EmptyState
          icon={Server}
          title="No computer is ready yet"
          description="Ask an admin to connect a server for your team."
        />
      );
    case "create-first":
      return (
        <EmptyState
          icon={FolderPlus}
          title="Create your first project"
          description="A project is a shared folder for your team's work. We set it up on a computer for you."
        >
          <Button onClick={onCreateProject} className="max-md:h-11" data-testid="create-first-project">
            <FolderPlus /> Create project
          </Button>
        </EmptyState>
      );
    case "no-folders":
      return (
        <EmptyState
          icon={FolderKanban}
          title="No folders yet"
          description="Ask your team lead to add you to a project."
        />
      );
    case "first-session":
      return (
        <EmptyState
          icon={SquareTerminal}
          title="Start your first session"
          description="Pick a project, an agent and who can see it. People who can see a session queue prompts together."
        >
          <Button onClick={onNewSession} data-testid="new-session-empty">
            <Plus /> New session
          </Button>
        </EmptyState>
      );
  }
}

export function WorkZoneHome() {
  const devices = useDevices({ folders: true });
  const projects = useProjects();
  const sessions = useWorkSessions();
  const index = useWorkProjects();
  const canPair = useCan("device.pair");
  const { openNewSession, openNewProject } = useWorkZone();
  const viewerId = useMe().data?.user.id ?? null;

  const hasDevice = (devices.data?.length ?? 0) > 0;
  const hasProject = (projects.data ?? []).some((p) => p.available);
  const list = sessions.data ?? [];
  // The index (who may create) matters only while there is a device and no folder yet.
  const loading =
    devices.isLoading ||
    projects.isLoading ||
    sessions.isLoading ||
    (hasDevice && !hasProject && index.isLoading);
  const state = homeState({
    hasDevice,
    hasProject,
    hasSessions: list.length > 0,
    canCreate: index.data?.viewerCan.create === true,
    canPair,
  });

  return (
    <>
      <PageHeader
        title="Work Zone"
        icon={<SquareTerminal />}
        description="Coding agents on your team's computers, steered together"
        actions={
          hasProject ? (
            <Button size="sm" onClick={() => openNewSession()} data-testid="new-session">
              <Plus /> New session
            </Button>
          ) : null
        }
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        {loading ? (
          <div className="mx-auto grid w-full max-w-4xl gap-3 p-6">
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
          </div>
        ) : state !== "sessions" ? (
          <WorkZoneHomeEmpty
            state={state}
            onCreateProject={() => openNewProject()}
            onNewSession={() => openNewSession()}
          />
        ) : (
          <div className="mx-auto grid w-full max-w-4xl gap-6 px-4 py-6 sm:px-6">
            <div className="grid gap-2 sm:grid-cols-3 sm:gap-3">
              {[
                {
                  icon: Laptop,
                  title: "Runs locally",
                  text: "On the device that has the code. Paths never leave it.",
                },
                {
                  icon: Users,
                  title: "Steered together",
                  text: "A shared queue: prompts run one at a time, in order.",
                },
                {
                  icon: ShieldCheck,
                  title: "You approve",
                  text: "Edits and commands wait for an explicit yes.",
                },
              ].map((f) => (
                <div key={f.title} className="flex gap-3 rounded-xl border bg-card p-3 sm:block sm:p-4">
                  <f.icon className="mt-0.5 size-4 shrink-0 text-primary sm:mt-0 sm:mb-2" />
                  <div>
                    <p className="font-medium text-sm">{f.title}</p>
                    <p className="mt-0.5 text-muted-foreground text-xs">{f.text}</p>
                  </div>
                </div>
              ))}
            </div>
            <section className="grid gap-2">
              <h2 className="font-semibold text-[15px] tracking-tight">Recent sessions</h2>
              <div className="grid gap-2">
                {list.slice(0, 12).map((s) => (
                  <RecentSessionRow key={s.id} s={s} viewerId={viewerId} />
                ))}
              </div>
            </section>
          </div>
        )}
      </div>
    </>
  );
}

/** A "Recent sessions" row; the visibility marker follows the sidebar's rule (UI-SPEC Surface 2, "Elsewhere"). */
export function RecentSessionRow({ s, viewerId }: { s: WorkSession; viewerId: string | null }) {
  const title = <span className="truncate font-medium text-sm">{s.title}</span>;
  return (
    <Link
      href={`/work-zone/${s.id}`}
      className="group flex items-center gap-3 rounded-xl border bg-card px-4 py-3 transition-colors hover:border-foreground/15 hover:bg-accent/30"
    >
      <RuntimeLogo runtime={s.runtime} className="size-8 rounded-lg" />
      <span className="grid min-w-0 flex-1">
        {s.visibility?.differsFromDefault ? (
          <span className="flex min-w-0 items-center gap-1.5">
            {title}
            <VisibilityMarker session={s} viewerId={viewerId} />
            <VisibilitySrSuffix session={s} viewerId={viewerId} />
          </span>
        ) : (
          title
        )}
        {/* The names truncate; the time never does (it read "just nov" at 390). */}
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
          <span className="min-w-0 truncate">{s.projectName}</span>
          <span aria-hidden>·</span>
          <OnlineDot online={s.deviceOnline} className="size-1.5 shrink-0" />
          <span className="min-w-0 truncate">{s.deviceName}</span>
          <span aria-hidden>·</span>
          <span data-testid="recent-session-time" className="shrink-0 whitespace-nowrap">
            {relativeTime(s.updatedAt)}
          </span>
        </span>
      </span>
      <StatusChip status={s.status} className="hidden sm:inline-flex" />
      <ArrowRight
        className={cn("size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5")}
      />
    </Link>
  );
}
