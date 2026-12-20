import { randomUUID } from "node:crypto";
import { JOB_QUEUE_NAMES } from "@ocw/db/migrate";
import { expect, it } from "vitest";
import { JOB_QUEUES, type TickQueue } from "./jobs";

const organizationId = randomUUID();
const jobs = {
  "personal_export.build": { organizationId, exportId: randomUUID(), generationId: randomUUID() },
  "file_share.index": { organizationId, itemId: randomUUID(), generation: 3, version: 2 },
  "personal_export.sweep": {},
  "adaptive_review.sweep": {},
};
it("adds four exact contracts to both catalogs and never sends owners, text, paths or receipts", () => {
  expect([...JOB_QUEUE_NAMES].sort()).toEqual(Object.keys(JOB_QUEUES).sort());
  const ticks: TickQueue[] = ["personal_export.sweep", "adaptive_review.sweep"];
  expect(ticks.every((t) => JOB_QUEUE_NAMES.includes(t))).toBe(true);
  for (const name of Object.keys(jobs) as (keyof typeof jobs)[]) {
    const data = jobs[name];
    const schema = JOB_QUEUES[name];
    expect(schema.parse(data)).toEqual(data);
    for (const extra of [
      "bytes",
      "url",
      "ownerId",
      "sessionId",
      "receipt",
      "path",
      "text",
      "reviewerId",
      "sourceId",
    ])
      expect(schema.safeParse({ ...data, [extra]: randomUUID() }).success).toBe(false);
    for (const field of Object.keys(data))
      expect(schema.safeParse({ ...data, [field]: -1 }).success).toBe(false);
  }
});
