import { z } from "zod";
import { AppKey } from "./apps";
import { Id } from "./common";
import { RuntimeId } from "./session-events";

/**
 * The review of a mini app (ADR-0186): an ordinary automation that looks at the new rows of one collection, investigates
 * what is worth doing in a project with a session that can only read, and leaves proposals for the morning. Leaf module:
 * `automations.ts` and `work-zone-proposals.ts` import it.
 */
export const APP_REVIEW_LIMITS = Object.freeze({
  perNightDefault: 5,
  perNightMax: 10,
  tellAtDefault: "08:00",
  /** One reading: rows and characters. The rest is read the next night. */
  rows: 100,
  rowChars: 4000,
  textChars: 60_000,
  /** Tries of one investigation before it is given up and said. */
  attempts: 2,
  /** One investigation, from its start. */
  lookMinutes: 45,
  /** How long a proposal waits for the person. */
  proposalDays: 14,
});

const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "use a time such as 08:00");

export const AppReviewSettings = z.strictObject({
  appId: Id,
  collection: AppKey,
  /** Where it investigates, and where an approved fix starts. */
  projectId: Id,
  /** From this local time on, in the schedule's zone, the person hears what was found. */
  tellAt: Time.default(APP_REVIEW_LIMITS.tellAtDefault),
  perNight: z
    .number()
    .int()
    .min(1)
    .max(APP_REVIEW_LIMITS.perNightMax)
    .default(APP_REVIEW_LIMITS.perNightDefault),
  /** What an approved fix runs on. The investigation is always Claude Code, the only one that reads without a terminal. */
  runtime: RuntimeId.default("claude-code"),
});
export type AppReviewSettings = z.infer<typeof AppReviewSettings>;

/** Change of a review: the app, the collection and the project stay. */
export const AppReviewChange = z.strictObject({
  tellAt: Time.optional(),
  perNight: z.number().int().min(1).max(APP_REVIEW_LIMITS.perNightMax).optional(),
  runtime: RuntimeId.optional(),
});
export type AppReviewChange = z.infer<typeof AppReviewChange>;

/** What the investigation found, as the person reads it before deciding. */
export const WorkFinding = z.object({
  cause: z.string().max(2000),
  plan: z.string().max(4000),
  files: z.array(z.string().max(300)).max(30),
  risk: z.string().max(1000),
  /** Where it was asked for. */
  app: z.object({ id: Id, name: z.string().max(60) }),
  rows: z.number().int().positive(),
});
export type WorkFinding = z.infer<typeof WorkFinding>;

// ---------------------------------------------------------------- what the read-only session answers

/** Model text: trimmed, cut to size, never empty when it is required. */
const said = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .transform((s) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s));

/** The names a prompt gives to entries and to work under way. What is not one of them is left out. */
const Labels = z
  .array(z.unknown())
  .transform((all) => all.flatMap((v) => z.string().trim().toLowerCase().safeParse(v).data ?? []));

export const SortAnswer = z.object({
  items: z
    .array(
      z.object({
        title: said(200),
        brief: said(4000),
        priority: z.number().int().min(1).max(5).catch(3),
        rows: Labels,
      }),
    )
    .max(APP_REVIEW_LIMITS.rows)
    .default([]),
  /** Rows about something that is under way already. */
  same: z
    .array(z.object({ work: z.string().trim().toLowerCase(), rows: Labels }))
    .max(APP_REVIEW_LIMITS.rows)
    .default([]),
});
export type SortAnswer = z.infer<typeof SortAnswer>;

/** Never outside the project. A device writes its own paths as `<path>`. */
const ProjectPath = z
  .string()
  .trim()
  .max(300)
  .refine(
    (p) => p !== "" && !/[<>]/.test(p) && !/^(?:[/\\~]|[a-z]:)/i.test(p) && !p.split(/[/\\]/).includes(".."),
  );

export const LookAnswer = z.discriminatedUnion("worth", [
  z.object({
    worth: z.literal(true),
    title: said(200),
    cause: said(2000),
    plan: said(4000),
    files: z
      .array(z.unknown())
      .default([])
      .transform((files) => files.flatMap((f) => ProjectPath.safeParse(f).data ?? []).slice(0, 30)),
    risk: said(1000),
    prompt: z.string().trim().min(1).max(40_000),
  }),
  z.object({ worth: z.literal(false), why: said(500) }),
]);
export type LookAnswer = z.infer<typeof LookAnswer>;

/** The JSON a session ends its answer with: its last fenced block, or the whole text. Null when there is none. */
export function answerJson(text: string): unknown {
  const blocks = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g)].map(
    (m) => m[1] ?? "",
  );
  const open = text.indexOf("{");
  const bare = open < 0 ? [] : [text.slice(open, text.lastIndexOf("}") + 1)];
  for (const candidate of [...blocks.reverse(), ...bare]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // The next one.
    }
  }
  return null;
}

/** What `row.work` says inside an app. A newer server may add states. */
export const APP_WORK_STATES = [
  "investigating",
  "investigated",
  "waiting",
  "in_progress",
  "done",
  "discarded",
] as const;
export type AppWorkState = (typeof APP_WORK_STATES)[number];
