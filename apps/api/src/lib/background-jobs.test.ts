import { randomUUID } from "node:crypto";
import { JOB_QUEUE_NAMES } from "@ocw/db/migrate";
import { expect, it } from "vitest";
import { JOB_QUEUES } from "./jobs";

it("matches the migrator and accepts only the advertised IDs at each background boundary", () => {
  const organizationId = randomUUID(),
    id = randomUUID();
  const allowed = {
    "background.tick": {},
    "background.review": { organizationId, occurrenceId: id },
    "background.source": { organizationId, kind: "board", messageId: id },
    "background.reconcile": { organizationId, executionId: id },
    "background.helper": { organizationId, helperId: id },
  } as const;
  expect(JOB_QUEUE_NAMES.filter((name) => name.startsWith("background.")).sort()).toEqual(
    Object.keys(allowed).sort(),
  );
  for (const key of Object.keys(allowed) as (keyof typeof allowed)[]) {
    const job = JOB_QUEUES[key],
      body = allowed[key];
    expect(job.parse(body)).toEqual(body);
    for (const extra of [
      { actorId: id },
      { accessToken: id },
      { url: "https://example.test" },
      { prompt: "Canary" },
      { title: "Canary" },
      { event: {} },
    ])
      expect(job.safeParse({ ...body, ...extra }).success).toBe(false);
  }
  expect(
    JOB_QUEUES["background.source"].safeParse({
      organizationId,
      kind: "event",
      eventId: id,
      after: randomUUID(),
    }).success,
  ).toBe(true);
  expect(
    JOB_QUEUES["background.source"].safeParse({ ...allowed["background.source"], eventId: id }).success,
  ).toBe(false);
  expect(
    JOB_QUEUES["background.reconcile"].safeParse({ ...allowed["background.reconcile"], occurrenceId: id })
      .success,
  ).toBe(false);
  expect(JOB_QUEUES["background.helper"].safeParse({ organizationId, helperId: "name" }).success).toBe(false);
});
