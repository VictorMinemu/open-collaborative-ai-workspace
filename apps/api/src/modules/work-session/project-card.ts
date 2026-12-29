import {
  type ApprovalField,
  WorkProjectCardView,
  WorkProjectCreationError,
  WorkProjectUpdateCardView,
} from "@ocw/contracts";
import { approvalRequests, type Tx, workProjectCreations, workProjectProposals } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { announceCardMessage } from "../chat";

/** Only the signed input lives here. Metadata from the device is read from its creation, never the model. */
export const ProjectAction = z.discriminatedUnion("kind", [
  WorkProjectCardView.pick({
    name: true,
    team: true,
    device: true,
    extraTeams: true,
    gitHost: true,
    firstPrompt: true,
  }).extend({ kind: z.literal("work_project"), gitUrl: z.string().max(2048).nullable() }),
  WorkProjectUpdateCardView.pick({ project: true, target: true, action: true }).extend({
    kind: z.literal("work_project_update"),
  }),
]);
export type ProjectAction = z.infer<typeof ProjectAction>;

export function composeWorkProjectCard(action: ProjectAction) {
  if (action.kind === "work_project_update") {
    const add = action.action === "link_folder";
    const title = (
      add
        ? `Add ${action.target.name} to ${action.project.name}`
        : `Give ${action.target.name} access to ${action.project.name}`
    ).slice(0, 200);
    return {
      title,
      fields: [
        { label: "Project", value: action.project.name },
        { label: add ? "Folder" : "Team", value: action.target.name },
      ],
      approve: add ? "Add folder" : "Give access",
    };
  }
  const fields: ApprovalField[] = [
    { label: "Team", value: action.team.name },
    {
      label: "Place",
      value:
        action.device.name +
        (action.device.hostKind === "service" ? " · Company server" : " · Your computer"),
    },
    {
      label: "Access",
      value: [action.team, ...action.extraTeams]
        .map((t) => t.name)
        .join(", ")
        .slice(0, 500),
    },
  ];
  if (action.gitHost) fields.push({ label: "Git source", value: action.gitHost });
  if (action.firstPrompt) {
    const cut = action.firstPrompt.length > 500;
    fields.push({
      label: "First prompt",
      value: cut ? `${action.firstPrompt.slice(0, 499)}…` : action.firstPrompt,
    });
  }
  return { title: "Create " + action.name, fields, approve: "Create" };
}

/** Read the latest creation as its owner, so a stale client or a replay can never freeze a pending card.
 * There is no prompt or account name on a conversation stream. */
export async function projectCardViews(tx: Tx, ids: string[], viewerId: string) {
  const views = new Map<string, WorkProjectCardView | WorkProjectUpdateCardView>();
  if (!ids.length) return views;
  const rows = await tx
    .select({
      proposal: workProjectProposals,
      status: approvalRequests.status,
      expiresAt: approvalRequests.expiresAt,
      creation: workProjectCreations,
    })
    .from(workProjectProposals)
    .innerJoin(approvalRequests, eq(workProjectProposals.approvalId, approvalRequests.id))
    .leftJoin(workProjectCreations, eq(workProjectCreations.id, workProjectProposals.creationId))
    .where(and(inArray(workProjectProposals.messageId, ids), eq(workProjectProposals.requestedBy, viewerId)));
  for (const { proposal, status, expiresAt, creation } of rows) {
    if (!proposal.messageId) continue;
    const action = ProjectAction.parse(proposal.payload);
    const state =
      status === "denied"
        ? "cancelled"
        : status === "failed"
          ? "failed"
          : status === "expired" || (status === "pending" && Date.parse(expiresAt) <= Date.now())
            ? "expired"
            : "pending";
    if (action.kind === "work_project_update")
      views.set(
        proposal.messageId,
        WorkProjectUpdateCardView.parse({
          project: action.project,
          target: action.target,
          action: action.action,
          state: status === "applied" ? "done" : state,
        }),
      );
    else {
      const { gitUrl: _, kind: __, ...shown } = action;
      const error = WorkProjectCreationError.safeParse(creation?.errorCode);
      const failed = creation?.state === "failed";
      const done = creation?.state === "done";
      const missing = done ? action.extraTeams.filter((t) => !creation.extraTeamUnitIds.includes(t.id)) : [];
      const sessionFailed = !!(done && action.firstPrompt && !creation.firstSessionId);
      views.set(
        proposal.messageId,
        WorkProjectCardView.parse({
          ...shown,
          state: failed ? "failed" : done ? "created" : creation ? "creating" : state,
          creationId: creation?.id ?? null,
          unitId: creation?.unitId ?? null,
          folderId: creation?.projectId ?? null,
          firstSessionId: creation?.firstSessionId ?? null,
          error: failed && error.success ? error.data : null,
          partial:
            missing.length || sessionFailed
              ? {
                  teamsNotAdded: missing,
                  sessionFailed,
                  ...(sessionFailed && creation.errorCode ? { sessionError: creation.errorCode } : {}),
                }
              : null,
        }),
      );
    }
  }
  return views;
}

export async function updateWorkProjectCard(tx: Tx, core: Core, messageId: string | null) {
  if (messageId) await announceCardMessage(tx, core, messageId);
}
