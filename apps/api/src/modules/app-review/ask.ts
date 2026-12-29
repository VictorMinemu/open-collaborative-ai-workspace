import { APP_REVIEW_LIMITS } from "@ocw/contracts";
import { fold, invalid, openApp, type ReviewAsk } from "../apps";
import type { AutomationProposals } from "../automation";
import type { WorkZoneProposalService } from "../work-session";

/** What a person asks their agent for becomes the ordinary proposal of an automation, which they confirm. */
export function createAskForReview(deps: {
  automations: AutomationProposals;
  projects: Pick<WorkZoneProposalService, "listProjects">;
}): ReviewAsk {
  return async (tx, { agentId, userId }, turn, call) => {
    const { app } = await openApp(tx, call.appId);
    const { projects } = await deps.projects.listProjects(tx, { turn: { userId } });
    const wanted = fold(call.project);
    const found = projects.filter((p) => p.projectId === call.project || fold(p.name) === wanted);
    const [project] = found;
    if (!project || found.length > 1)
      throw invalid([
        projects.length
          ? `Say exactly which project, by its id. The person can start sessions in: ${(found.length
              ? found
              : projects
            )
              .slice(0, 40)
              .map((p) => `${p.name} on ${p.device.name} (${p.projectId})`)
              .join("; ")}.`
          : "The person has no project they can start sessions in. They add one in Work Zone first.",
      ]);
    const [hour, minute] = call.at.split(":").map(Number);
    const { tellAt, perNight, runtime } = call;
    const done = await deps.automations.propose(tx, {
      turn: { ...turn, agentId, userId },
      input: {
        eventId: turn.eventId,
        agentId,
        name: call.name ?? `Review of ${app.name}`,
        instructions: call.instructions || "Look for what is worth doing.",
        schedule: { kind: "cron", cron: `${minute} ${hour} * * *`, timeZone: call.timeZone },
        target: { kind: "dm" },
        appReview: {
          appId: app.id,
          collection: call.collection,
          projectId: project.projectId,
          tellAt: tellAt ?? APP_REVIEW_LIMITS.tellAtDefault,
          perNight: perNight ?? APP_REVIEW_LIMITS.perNightDefault,
          runtime: runtime ?? "claude-code",
        },
      },
    });
    if (!done.ok) throw invalid([done.sentence]);
    return `${done.sentence} The app can show how far each row is: if its page does not show row.work yet, add it with action change (see the guide).`;
  };
}
