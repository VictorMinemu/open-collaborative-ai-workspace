"use client";

import { type AgentCard, type AgentCardStatus, connectLanguage } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { type ReactNode, useEffect, useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { NewSessionDialog } from "@/components/work-zone/new-session-dialog";
import { useWorkProjectCreation } from "@/lib/work-project-creation-queries";

export function projectPill(card: AgentCard, now: number): { status: AgentCardStatus; label: string } | null {
  const state = card.workProject?.state ?? card.workProjectUpdate?.state;
  if (!state) return null;
  if (state === "pending" && card.approval?.expiresAt && now >= Date.parse(card.approval.expiresAt))
    return { status: "cancelled", label: "Expired" };
  switch (state) {
    case "pending":
      return { status: "pending", label: "Waiting for you" };
    case "creating":
      return { status: "running", label: "Creating…" };
    case "created":
      return { status: "succeeded", label: "Created" };
    case "done":
      return { status: "succeeded", label: "Done" };
    case "failed":
      return { status: "failed", label: "Didn't work" };
    case "cancelled":
      return { status: "cancelled", label: "Cancelled" };
    case "expired":
      return { status: "cancelled", label: "Expired" };
  }
}

/** Why the first session did not start. Only what the person can act on is named; the rest keeps the plain sentence. */
function firstSessionFailure(code: string | undefined, device: string): string {
  if (code !== "host_consent_required") return "The first session didn’t start. Start it from the project.";
  return connectLanguage(typeof navigator === "undefined" ? null : navigator.language) === "es"
    ? `La primera sesión no ha empezado: hace falta el permiso de la persona dueña de ${device}. Pulsa «Start session» para pedírselo.`
    : `The first session didn’t start: the owner of ${device} has to allow it. Press Start session to ask them.`;
}

export function ProjectCard({
  card,
  expired,
  children,
  refresh,
}: {
  card: AgentCard;
  expired: boolean;
  children: ReactNode;
  refresh: (qc: ReturnType<typeof useQueryClient>) => void;
}) {
  const project = card.workProject;
  const update = card.workProjectUpdate;
  const [start, setStart] = useState(false);
  const qc = useQueryClient();
  const creation = useWorkProjectCreation(project?.state === "creating" ? project.creationId : null);
  useEffect(() => {
    if (creation.data && creation.data.state !== "pending") refresh(qc);
  }, [creation.data, qc, refresh]);
  if (!project && !update) return null;
  const state = expired ? "expired" : (project?.state ?? update?.state);
  const unitId = project?.unitId ?? update?.project.id;
  const row = (label: string, value: ReactNode, className = "min-w-0") => (
    <div className={className}>
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="mt-0.5 whitespace-pre-wrap break-words text-[13.5px] leading-5">{value}</dd>
    </div>
  );
  const done = state === "created" || state === "done";
  return (
    <section
      data-testid={update ? "work-project-update-card" : "work-project-card"}
      data-state={state}
      data-action={update?.action}
      className="space-y-3 px-3.5 pb-3 text-[13px]"
    >
      <dl className="grid grid-cols-1 gap-3 @[26rem]:grid-cols-2">
        {project ? (
          <>
            {row("Team", project.team.name)}
            {row(
              "Place",
              project.device.name +
                " · " +
                (project.device.hostKind === "service" ? "Company server" : "Your computer"),
            )}
            {row(
              "Who gets access",
              "Everyone in " + [project.team, ...project.extraTeams].map((t) => t.name).join(", "),
            )}
            {project.gitHost ? row("Copied from", project.gitHost) : null}
            {project.firstPrompt
              ? row(
                  "First session",
                  <span className="block max-h-48 overflow-auto">{project.firstPrompt}</span>,
                  "col-span-full min-w-0 rounded-md bg-muted/60 p-2",
                )
              : null}
          </>
        ) : null}
        {update ? (
          <>
            {row("Project", update.project.name)}
            {row(update.action === "link_folder" ? "Folder" : "Team", update.target.name)}
          </>
        ) : null}
      </dl>
      {update?.action === "assign_team" && state === "pending" ? (
        <p>Everyone in {update.target.name} can open this project and its sessions.</p>
      ) : null}
      {state === "pending" ? <div className="space-y-2">{children}</div> : null}
      {state === "creating" && project ? (
        <p role="status">
          {project.gitHost
            ? `Copying from ${project.gitHost}…`
            : `Creating the folder on ${project.device.name}…`}
        </p>
      ) : null}
      {state === "failed" ? (
        <p role="status">
          {project?.error === "device_offline" || card.approval?.resultCode === "device_offline"
            ? "The device is offline. Ask again when it’s back."
            : project?.gitHost
              ? "Couldn’t copy from " + project.gitHost + "."
              : project
                ? "Couldn’t create the project."
                : "Couldn’t change the project."}
        </p>
      ) : null}
      {state === "expired" ? <p>This proposal expired. Ask your agent again.</p> : null}
      {state === "cancelled" ? <p>Cancelled. Nothing changed.</p> : null}
      {done && unitId ? (
        <>
          <p>
            {project?.firstSessionId
              ? "The first session started with your prompt."
              : project
                ? "Created by you."
                : update?.action === "link_folder"
                  ? "Added by you."
                  : "Access given by you."}
          </p>
          {project?.partial?.teamsNotAdded.map((t) => (
            <p key={t.id}>{t.name} didn’t get access. Check the team’s permissions.</p>
          ))}
          {project?.partial?.sessionFailed ? (
            <p>{firstSessionFailure(project.partial.sessionError, project.device.name)}</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Link
              className={buttonVariants({ size: "sm", variant: "outline", className: "max-lg:h-11" })}
              data-testid="work-project-open"
              href={"/work-zone/projects/" + unitId}
            >
              Open project
            </Link>
            {project?.firstSessionId ? (
              <Link
                className={buttonVariants({ size: "sm", className: "max-lg:h-11" })}
                data-testid="work-project-session"
                href={"/work-zone/" + project.firstSessionId}
              >
                Open session
              </Link>
            ) : project?.folderId ? (
              <Button
                size="sm"
                className="max-lg:h-11"
                data-testid="work-project-start"
                onClick={() => setStart(true)}
              >
                Start session
              </Button>
            ) : null}
            {start && project?.folderId ? (
              <NewSessionDialog open onOpenChange={setStart} initialTarget={project.folderId} />
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
