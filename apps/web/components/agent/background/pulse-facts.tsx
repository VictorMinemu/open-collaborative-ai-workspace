import type { PulsePreview, PulseSettings, PulseView } from "@ocw/contracts";
import { pulseInput } from "@/lib/pulse-queries";
import { localCheck } from "./follow-up-review";
import { stack } from "./review-sheet";

export const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function windowText(input: PulseSettings) {
  const names = input.days.map((i) => days[i]).join(", ");
  const ending =
    input.end < input.start
      ? ` · Ends the following day (${input.days.map((i) => days[(i + 1) % 7]).join(", ")})`
      : "";
  return `${names} · ${input.start}–${input.end}${ending} · Every ${input.intervalMinutes} minutes · ${input.timeZone}`;
}
export function costMessage(value: PulseView | PulsePreview) {
  const b = value.balance;
  const limit = "actionHash" in value ? value.settings.dailyMicros : b.dailyMicros;
  if (b.uncertain) return "Waiting for a previous charge to be confirmed.";
  if (!limit) return "Only checks that don’t use a model.";
  if (!value.model) return "Model unavailable. Only rule-based checks can run.";
  if (value.maximumMicros === null) return "The model’s maximum cost is unknown.";
  if (BigInt(value.maximumMicros) + BigInt(b.spentMicros) + BigInt(b.reservedMicros) > BigInt(limit))
    return "This check would exceed your daily limit.";
  return null;
}
export function PulseFacts({ data }: { data: PulseView | PulsePreview }) {
  const { balance: b, model, settings, maximumMicros } = data;
  const proposed = "actionHash" in data;
  const LimitHeading = proposed ? "h4" : "h3";
  const limit = proposed ? data.settings.dailyMicros : b.dailyMicros;
  const zone = settings?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const message = costMessage(data);
  return (
    <div className={`${stack} [overflow-wrap:anywhere]`}>
      {settings && (proposed || data.enabled) ? <p>{windowText(settings)}</p> : null}
      {data.next.length ? (
        <div>
          <p className="font-medium">Next checks</p>
          <ul>
            {data.next.map((t) => (
              <li key={t}>
                <time dateTime={t}>{localCheck(t, zone)}</time>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p>{model ? `Model · ${model.modelId} (${model.provider})` : "Model unavailable"}</p>
      {maximumMicros !== null ? <p>Maximum per check · ${pulseInput(maximumMicros)}</p> : null}
      <section className="grid gap-1 rounded-lg bg-muted/60 p-3">
        <LimitHeading className="font-medium">Daily pulse limit · USD ${pulseInput(limit)}</LimitHeading>
        <p className="text-muted-foreground">Shared by your agents in this workspace</p>
        <p>
          Spent · ${pulseInput(b.spentMicros)} <span aria-hidden>·</span> Reserved · $
          {pulseInput(b.reservedMicros)}
        </p>
        <p>
          Resets {localCheck(b.resetAt, zone)} · {zone} (midnight UTC)
        </p>
        {proposed && limit !== b.dailyMicros ? (
          <p>
            Changing the shared limit from ${pulseInput(b.dailyMicros)} to ${pulseInput(limit)} also affects{" "}
            {data.otherPulses} other {data.otherPulses === 1 ? "pulse" : "pulses"}.
          </p>
        ) : null}
        {message ? <p className="mt-1 font-medium">{message}</p> : null}
        {limit > 0 && model && message && !b.uncertain ? <p>Rule-based checks can still run.</p> : null}
      </section>
    </div>
  );
}
