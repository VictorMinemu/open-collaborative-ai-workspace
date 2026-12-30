import { z } from "zod";
import type { TurnToolFlags } from "./bot-capabilities";
import { Id, IsoDateTime } from "./common";
import { PulsePlan, PulseState } from "./pulse";
import { PULSE_REPORT_LIMITS, PulseFate } from "./pulse-wake";

// ADR-0198: what a person says about their own Pulse in a chat with their agent (`ocw_pulse`). Less applies at once,
// also after outside content, because it can only reduce. More is `me.pulse` in `ocw_settings`.

export const PULSE_PAUSE_DAYS_MAX = 90;
/** After a no to a card with more Pulse asked for in a chat with outside content (ADR-0198's exception to ADR-0161). */
export const PULSE_MORE_WAIT_DAYS = 7;

const { days, start, end, messagesPerDay } = PulsePlan.shape;
const said = (value: object) => Object.values(value).some((v) => v !== undefined);

export const PulseLess = z
  .strictObject({
    /** Never again, until they turn it on themselves. */
    stop: z.literal(true),
    /** The first day it works again, on the person's calendar. */
    pauseUntil: z.iso.date(),
    messagesPerDay,
    days,
    start,
    end,
    /** Matters to stop thinking about, by the id of a read. */
    close: z.array(Id).min(1).max(20),
  })
  .partial()
  .refine(said, { message: "say what should be less" });
export type PulseLess = z.infer<typeof PulseLess>;

const turn = { eventId: Id, agentId: Id };
/** `POST /agent-channel/v1/pulse` (`ocw_pulse`): the owner's own private turn with their personal agent only. */
export const AgentChannelPulse = z.discriminatedUnion("action", [
  z.strictObject({ ...turn, action: z.literal("read") }),
  z.strictObject({ ...turn, action: z.literal("less"), less: PulseLess }),
]);
export type AgentChannelPulse = z.infer<typeof AgentChannelPulse>;

export const PulseOwnSettings = z.strictObject({
  state: PulseState,
  /** Days, hours, zone and messages a day, in one line. */
  when: z.string().max(300),
  pausedUntil: z.iso.date().nullable(),
});
export type PulseOwnSettings = z.infer<typeof PulseOwnSettings>;

export const PulseOwnView = PulseOwnSettings.extend({
  /** What the agent has on its mind. */
  matters: z
    .array(
      z.strictObject({
        id: Id,
        what: z.string().max(200),
        why: z.string().max(300).nullable(),
        lookAgainAt: IsoDateTime.nullable(),
      }),
    )
    .max(PULSE_REPORT_LIMITS.openMatters),
  /** The last messages and what came of each, newest first. */
  messages: z
    .array(
      z.strictObject({
        at: IsoDateTime,
        text: z.string().max(PULSE_REPORT_LIMITS.messageMax),
        /** `left_out`: it lacks something only the person can give, or does not fit. It is read in the chat of Pulse. */
        draft: z.enum(["whole", "left_out"]).nullable(),
        fate: PulseFate,
      }),
    )
    .max(10),
});
export type PulseOwnView = z.infer<typeof PulseOwnView>;

export const PulseOwnRefusal = z.enum([
  "not_in_turn",
  "no_pulse",
  "pulse_off",
  "not_less",
  "invalid_hours",
  "invalid_day",
  "matter_not_found",
]);
export type PulseOwnRefusal = z.infer<typeof PulseOwnRefusal>;
export const PULSE_OWN_SENTENCES: Readonly<Record<PulseOwnRefusal, string>> = {
  not_in_turn: "This tool is not available on this turn.",
  no_pulse: "They have no Pulse yet.",
  pulse_off: "Pulse is off, so there is nothing to reduce.",
  not_less: "This tool only reduces. For more, call ocw_settings with me.pulse.",
  invalid_hours: "Start and end can't be the same.",
  invalid_day: `The pause ends on a day after today, at most ${PULSE_PAUSE_DAYS_MAX} days away.`,
  matter_not_found: "One of those ids is not an open matter. Read again.",
};

export const AgentChannelPulseResponse = z.union([
  z.strictObject({
    ok: z.literal(true),
    action: z.literal("read"),
    pulse: PulseOwnView,
    /** Some of it was written after reading other people's words: the turn is marked from here on. */
    outside: z.boolean(),
  }),
  z.strictObject({ ok: z.literal(true), action: z.literal("less"), pulse: PulseOwnSettings }),
  z.strictObject({ ok: z.literal(false), code: z.string().min(1).max(64), sentence: z.string().max(500) }),
]);
export type AgentChannelPulseResponse = z.infer<typeof AgentChannelPulseResponse>;

/** A read marks the turn by itself when it has to; less is allowed after outside content. */
export const PULSE_OWN_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };

export const PULSE_OWN_TOOL_DESCRIPTION =
  "The person's Pulse: when you write to them on your own. read: its state, days, hours and messages a day, what you have on your mind and your last messages with what came of each. less, applied at once: stop, pauseUntil (YYYY-MM-DD, the first day it works again), messagesPerDay, days [0-6, 0 = Sunday], start, end (HH:MM), or close with the ids of matters they do not want to hear about. It only reduces.";
