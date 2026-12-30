import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { PulsePlan, PulseState } from "./pulse";
import { PulseOwnView } from "./pulse-own";

// ADR-0198: the person's own page of Pulse. What they press here is their decision, so more applies as soon as less.

/** Why a person has no Pulse yet. `soon`: nothing is missing, they are signed up within a minute or two. */
export const PulseMissing = z.enum(["company_off", "agent", "interview", "time_zone", "soon"]);
export type PulseMissing = z.infer<typeof PulseMissing>;

export const MyPulse = z.object({
  version: z.int().min(1),
  state: PulseState,
  /** The agent that writes. Null: it is gone, and the next one they turn Pulse on with takes its place. */
  agent: z.object({ id: Id, name: z.string() }).nullable(),
  plan: PulsePlan,
  pausedUntil: z.iso.date().nullable(),
  /** Its one chat, once it has written. */
  conversationId: Id.nullable(),
  /** Its next moment to think, never a promise of a message. */
  next: IsoDateTime.nullable(),
  matters: PulseOwnView.shape.matters,
  /** What it wrote, newest first. What the platform held back is not here. */
  messages: z
    .array(z.object({ at: IsoDateTime, text: z.string(), fate: z.enum(["unseen", "read", "answered"]) }))
    .max(10),
});
export type MyPulse = z.infer<typeof MyPulse>;

/** `GET /background/:agentId/pulse/mine`. One of the two is null. */
export const MyPulseView = z.object({ missing: PulseMissing.nullable(), pulse: MyPulse.nullable() });
export type MyPulseView = z.infer<typeof MyPulseView>;

const { days, start, end, timeZone, messagesPerDay } = PulsePlan.shape;
/** `PUT /background/:agentId/pulse/mine`: one press, over the version they were looking at. */
export const ChangeMyPulse = z.strictObject({
  version: z.int().min(1),
  change: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("on") }),
    z.strictObject({ kind: z.literal("off") }),
    z.strictObject({ kind: z.literal("hours"), days, start, end, timeZone, messagesPerDay }),
    /** The first day it works again, or null to end the pause now. */
    z.strictObject({ kind: z.literal("pause"), until: z.iso.date().nullable() }),
    /** `done`: it is over. `dropped`: they do not want to hear about it. */
    z.strictObject({ kind: z.literal("close"), matterId: Id, as: z.enum(["done", "dropped"]) }),
  ]),
});
export type ChangeMyPulse = z.infer<typeof ChangeMyPulse>;
