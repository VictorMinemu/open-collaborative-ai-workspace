// Local E2E controls only. No production entry point exports this shape.
import { z } from "zod";
import { Id } from "./common";
export const BackgroundProofSnapshot = z.strictObject({
  events: z
    .array(
      z.strictObject({
        event: z.enum([
          "launch",
          "missing",
          "unmatched",
          "no_parent",
          "no_assignment",
          "crossed",
          "rejected",
          "start",
          "release",
          "abort",
          "expired",
          "reported",
          "reviewed",
          "yield",
          "queued",
          "finished",
        ]),
        lane: Id,
        at: z.int().positive(),
      }),
    )
    .max(64),
});

// Retain only the counter needed for write-once assertions.
export const BackgroundConnectorStats = z.object({ mcpCalls: z.int().nonnegative() });

export const FakeBackgroundStats = z.strictObject({
  arrived: z.int().nonnegative(),
  settled: z.int().nonnegative(),
  aborted: z.int().nonnegative(),
  held: z.array(Id).max(8),
  generations: z.int().nonnegative(),
});
