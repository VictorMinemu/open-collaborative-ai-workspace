import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";
import { pulseActor } from "./human-pulse";
import { type BackgroundActor, dueBackground, resolveActor } from "./occurrences";

type Job = (owner: BackgroundActor, id: string, now: Date) => Promise<void>;
export interface BackgroundHandlers {
  pulse: Job;
  follow_up: Job;
  source: (event: JobData<"background.source">, now: Date) => Promise<void>;
  review: Job;
  reconcile: Job;
  execution: Job;
  helper?: Job;
  inspectHelper?: Job;
  /** ADR-0198: sign-ups and due looks of the Pulse like a person, and one look. */
  humanPulse?: { tick: (now: Date) => Promise<void>; look: Job };
}

export async function tickBackground(core: Core, handlers: BackgroundHandlers, now: Date) {
  const due = await dueBackground(core, now);
  for (const { organizationId, kind, id } of due) {
    try {
      const owner = await resolveActor(core, organizationId, kind, id);
      if (!owner) continue;
      if (kind === "occurrence" || kind === "execution") {
        await core.db.withTenant(owner, (tx) =>
          core.jobs.sendInTx(
            tx,
            "background.reconcile",
            kind === "occurrence"
              ? { organizationId, occurrenceId: id }
              : { organizationId, executionId: id },
          ),
        );
      } else if (kind === "helper") await handlers.inspectHelper?.(owner, id, now);
      else await handlers[kind](owner, id, now);
    } catch {
      // A failing row cannot starve another tenant. A skipped row remains eligible next minute.
      core.log.warn({ organizationId, kind, id }, "Background check could not be claimed");
    }
  }
}

export function registerBackgroundJobs(
  core: Core,
  handlers: BackgroundHandlers,
  now: () => Date = () => new Date(),
) {
  const run = async (o: string, k: "occurrence" | "execution" | "helper", id: string, work: Job) => {
    const owner = await resolveActor(core, o, k, id);
    if (owner) await work(owner, id, now());
  };
  const jobs = core.jobs;
  const human = handlers.humanPulse;
  jobs.work("background.tick", async () => {
    await tickBackground(core, handlers, now());
    await human?.tick(now());
  });
  if (human)
    jobs.work(
      "pulse.look",
      async ({ organizationId, pulseId }) => {
        const owner = await pulseActor(core, organizationId, pulseId);
        if (owner) await human.look(owner, pulseId, now());
      },
      { localConcurrency: 4 },
    );
  jobs.schedule("background.tick", "* * * * *");
  jobs.work("background.source", (data) => handlers.source(data, now()));
  jobs.work(
    "background.review",
    (d) => run(d.organizationId, "occurrence", d.occurrenceId, handlers.review),
    { localConcurrency: 2 },
  );
  jobs.work("background.reconcile", (d) =>
    "occurrenceId" in d
      ? run(d.organizationId, "occurrence", d.occurrenceId, handlers.reconcile)
      : run(d.organizationId, "execution", d.executionId, handlers.execution),
  );
  const helper = handlers.helper;
  if (helper)
    jobs.work("background.helper", (d) => run(d.organizationId, "helper", d.helperId, helper), {
      localConcurrency: 5,
    });
}
