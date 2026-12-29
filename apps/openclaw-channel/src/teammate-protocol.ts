import { z } from "zod";

/**
 * ADR-0151: `ocw_teammate`, messages between people through their agents. A mirror of the contracts' `TeammateToolInput`,
 * `TeammateToolResult` and `TurnPersonRequest` (parity: teammate-tool.test.ts); the plugin does not import
 * `@ocw/contracts`. It never takes an id of a person, a permission or an event from the model.
 */
export const TEAMMATE_LIMITS = { messageChars: 800, answerChars: 6000, earlier: 4 } as const;
const uuid = z.uuid();
const kind = z.enum(["notice", "question", "request"]);
const person = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe("The teammate's name as the person said it. Never an id.");
const level = z.enum(["always", "ask", "notify"]);

const answer = z.string().trim().min(1).max(TEAMMATE_LIMITS.answerChars);
export const teammateInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("send"),
    person,
    kind,
    message: z.string().trim().min(1).max(TEAMMATE_LIMITS.messageChars),
  }),
  z.strictObject({ action: z.literal("list") }),
  z
    .strictObject({
      action: z.literal("reply"),
      requestId: uuid,
      outcome: z.enum(["answer", "do", "decline", "needs_owner"]),
      message: answer.optional(),
    })
    .refine((x) => x.outcome !== "answer" || !!x.message),
  z.strictObject({ action: z.literal("trust"), person, level }),
]);
export type TeammateInput = z.infer<typeof teammateInput>;

/** Providers expect an object at the root of a tool schema; each action has its own closed shape when it runs. */
export const teammateParameters = z.strictObject({
  action: z.enum(["send", "list", "reply", "trust"]),
  person: person.optional(),
  kind: kind
    .optional()
    .describe("send: question expects an answer, request asks for something, notice asks for nothing."),
  message: answer.optional().describe("send: the complete message, up to 800 characters. reply: the answer."),
  requestId: uuid.optional().describe("reply: the id from list or from the person_request block."),
  outcome: z.enum(["answer", "do", "decline", "needs_owner"]).optional(),
  level: level
    .optional()
    .describe("trust: always = work on it at once, ask = ask me first, notify = only tell me."),
});

const listItem = z.object({
  requestId: uuid,
  direction: z.enum(["incoming", "outgoing"]),
  person: z.string().max(200),
  kind,
  message: z.string().max(TEAMMATE_LIMITS.messageChars),
  state: z.enum(["open", "answered", "declined", "withdrawn", "noted"]),
  answer: z.string().max(TEAMMATE_LIMITS.answerChars).nullable(),
  at: z.string(),
});
export const TeammateResult = z.object({
  status: z.enum([
    "sent",
    "listed",
    "answered",
    "started",
    "declined",
    "returned",
    "needs_confirmation",
    "trust_saved",
    "refused",
  ]),
  code: z.string().max(60).optional(),
  text: z.string().max(600),
  requestId: uuid.optional(),
  candidates: z.array(z.string().max(200)).max(10).optional(),
  requests: z.array(listItem).max(20).optional(),
});
export type TeammateResult = z.infer<typeof TeammateResult>;

/** The one request a run turn is about: a colleague's words, data only. */
export const TurnPersonRequest = z.object({
  requestId: uuid,
  kind,
  from: z.string().min(1).max(200),
  text: z.string().max(TEAMMATE_LIMITS.messageChars),
  earlier: z
    .array(
      z.object({
        by: z.enum(["them", "me"]),
        text: z.string().max(TEAMMATE_LIMITS.messageChars),
        answer: z.string().max(TEAMMATE_LIMITS.messageChars).nullable(),
      }),
    )
    .max(TEAMMATE_LIMITS.earlier),
});
export type TurnPersonRequest = z.infer<typeof TurnPersonRequest>;
