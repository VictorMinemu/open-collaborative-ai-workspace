import { z } from "zod";
import { Id } from "./common";
import { RuntimeId } from "./session-events";

/**
 * ADR-0158: a Work Zone session's agent works with child sessions, on its own agent or another one of the same device. The
 * tools sit on the on-device `ocw_session` server beside `rename` and `settle`; every call goes to the API as one
 * `session.child` frame and the API alone decides it, as the person whose turn is running. A child is an ordinary
 * session of that person: same project, no wider audience, no higher mode, the same approvals and audit.
 */

export const CHILD_SESSION_LIMITS = {
  /** Children of one session that work at the same time. */
  working: 4,
  /** Children of one session that are neither archived nor in Settled (ADR-0201). Also the most one answer lists. */
  open: 12,
  /**
   * Tasks and messages an agent sends to children without a person writing in between. A child's result starts a turn of
   * its parent by itself, so this is what ends a loop between the two.
   */
  sendsPerRequest: 16,
  taskChars: 20_000,
  titleChars: 80,
  /** One answer of a child, as its parent gets it. */
  resultChars: 16_000,
  /** Models named per agent in the tool's description. */
  models: 40,
} as const;

/** How long the API may take to decide a call, below what the device waits, so "not available" is never a hidden yes. */
export const SESSION_CHILD_DECIDE_WITHIN_MS = 9_000;
export const SESSION_CHILD_TIMEOUT_MS = 12_000;

const task = z.string().trim().min(1).max(CHILD_SESSION_LIMITS.taskChars);

export const StartChildInput = z.strictObject({
  task,
  title: z.string().trim().min(1).max(CHILD_SESSION_LIMITS.titleChars).optional(),
  agent: RuntimeId.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  effort: z.string().trim().min(1).max(32).optional(),
  read_only: z.boolean().optional(),
});
export type StartChildInput = z.infer<typeof StartChildInput>;
export const ListChildrenInput = z.strictObject({ child_id: Id.optional() });
export const MessageChildInput = z.strictObject({ child_id: Id, message: task });
export const SettleChildInput = z.strictObject({ child_id: Id });
export const StopChildInput = z.strictObject({ child_id: Id });

export const SessionChildCall = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("start_child"), input: StartChildInput }),
  z.strictObject({ tool: z.literal("children"), input: ListChildrenInput }),
  z.strictObject({ tool: z.literal("message_child"), input: MessageChildInput }),
  z.strictObject({ tool: z.literal("settle_child"), input: SettleChildInput }),
  z.strictObject({ tool: z.literal("stop_child"), input: StopChildInput }),
]);
export type SessionChildCall = z.infer<typeof SessionChildCall>;

export const ChildState = z.enum([
  "working",
  "waiting_for_person",
  "finished",
  "failed",
  "stopped",
  "offline",
]);
export type ChildState = z.infer<typeof ChildState>;

/** A child as its parent's agent sees it. */
export const ChildSession = z.strictObject({
  id: Id,
  title: z.string().max(200),
  agent: RuntimeId,
  model: z.string().max(200).nullable(),
  state: ChildState,
  /** The branch of its own worktree; null = it works in the project's folder, or the branch is not known yet. */
  branch: z.string().max(300).nullable(),
  /** Its last answer, only when that child was asked for by id. */
  answer: z.string().max(CHILD_SESSION_LIMITS.resultChars).nullable(),
  /**
   * ADR-0201: it sits in Settled and takes no open place. Sent only to a device whose call says `settled` (this object
   * is strict, so an older one could not read the answer); missing = not said.
   */
  settled: z.boolean().optional(),
});
export type ChildSession = z.infer<typeof ChildSession>;

export const SessionChildRefusal = z.enum([
  "no_turn",
  "not_available",
  "limit",
  "not_found",
  "refused",
  "unknown",
]);
export type SessionChildRefusal = z.infer<typeof SessionChildRefusal>;

export const SESSION_CHILD_REFUSAL_TEXT: Readonly<Record<SessionChildRefusal, string>> = {
  no_turn: "Child sessions can be used only during one of this session's turns.",
  not_available: "Child sessions are not available here right now.",
  limit:
    "This session has reached its limit of child sessions or messages to them. Tell the person what is left to do.",
  not_found: "No child session of yours has that id.",
  refused: "The child session was refused.",
  unknown: "No answer arrived, so the outcome is unknown. Call children to check before you try again.",
};

export const SessionChildResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), children: z.array(ChildSession).max(CHILD_SESSION_LIMITS.open) }),
  z.strictObject({
    ok: z.literal(false),
    reason: SessionChildRefusal,
    /** `refused` only: the sentence a person starting that session would read. */
    message: z.string().max(300).nullable(),
  }),
]);
export type SessionChildResult = z.infer<typeof SessionChildResult>;
