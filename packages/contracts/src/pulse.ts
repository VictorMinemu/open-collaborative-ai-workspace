import { z } from "zod";
import { AutomationTimeZone, ClockTime } from "./automations";
import { pulseDays } from "./background";

// ADR-0198: a Pulse like a person. The agent decides what matters; these are the limits the server keeps.

export const PULSE_LIMITS = {
  messagesPerDay: { min: 1, max: 10, default: 5 },
  /** Times a day the agent may be woken to think. Looks that find nothing new are not wakes. */
  wakesPerDay: { min: 1, max: 12, default: 8 },
} as const;

const perDay = ({ min, max }: { min: number; max: number }) => z.int().min(min).max(max);

/** When a person's Pulse may write and how much. A window may cross midnight; its day is the one it opens on. */
export const PulsePlan = z
  .strictObject({
    days: z
      .array(z.int().min(0).max(6))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length),
    start: ClockTime,
    end: ClockTime,
    timeZone: AutomationTimeZone,
    messagesPerDay: perDay(PULSE_LIMITS.messagesPerDay),
    wakesPerDay: perDay(PULSE_LIMITS.wakesPerDay),
  })
  .refine((p) => p.start !== p.end, { path: ["end"], message: "Choose different start and end times." });
export type PulsePlan = z.infer<typeof PulsePlan>;

export const PULSE_PLAN_DEFAULTS = {
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "17:00",
  messagesPerDay: PULSE_LIMITS.messagesPerDay.default,
  wakesPerDay: PULSE_LIMITS.wakesPerDay.default,
};

/** `waiting`: signed up, not introduced yet. `off`: the person's own decision, never undone for them. */
export const PulseState = z.enum(["waiting", "on", "off"]);
export type PulseState = z.infer<typeof PulseState>;

/** When Pulse writes and how much, in one line: the card, the receipt and what the agent reads. */
export function pulsePlanWhen(p: PulsePlan, time: (hhmm: string) => string = (t) => t): string {
  const next = p.end < p.start ? " the next day" : "";
  const messages = p.messagesPerDay === 1 ? "1 message" : `${p.messagesPerDay} messages`;
  return `${pulseDays(p.days)}, ${time(p.start)}–${time(p.end)}${next} (${p.timeZone}), up to ${messages} a day`;
}
