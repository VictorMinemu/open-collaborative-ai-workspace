import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BackgroundCause, FeedKind, FollowUpStatus, PulseOutcome, RoutineTemplate } from "@ocw/contracts";
import { expect, it } from "vitest";
import { JOB_QUEUE_NAMES } from "./jobs-schema";
import { MIGRATIONS_DIR } from "./migrate";
import { backgroundOccurrences, followUps, pulseEnrollments, routineBindings } from "./schema/index";

it("keeps the queue catalog and persisted schedule, template, source and check vocabularies aligned", () => {
  const name = readdirSync(MIGRATIONS_DIR).find((n) => n.endsWith("_background"));
  if (!name) throw new Error("Missing additive background migration");
  const ddl = readFileSync(join(MIGRATIONS_DIR, name, "migration.sql"), "utf8");
  for (const [column, expected] of [
    [routineBindings.templateId, RoutineTemplate.options],
    [followUps.sourceKind, ["date", ...FeedKind.options]],
    [followUps.status, FollowUpStatus.options],
    [pulseEnrollments.lastResult, PulseOutcome.options],
    [backgroundOccurrences.cause, BackgroundCause.options],
  ] as const) {
    expect(new Set(column.enumValues)).toEqual(new Set(expected));
    for (const key of expected) expect(ddl).toContain(`'${key}'`);
  }
  expect(JOB_QUEUE_NAMES.filter((name) => name.startsWith("background."))).toHaveLength(5);
});
