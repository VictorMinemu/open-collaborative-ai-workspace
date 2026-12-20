"use client";
import {
  PULSE_DEFAULTS,
  type PulseConfirmation,
  type PulsePreview,
  type PulseView,
  parsePulseUsd,
} from "@ocw/contracts";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { browserTimeZone } from "@/lib/automation-queries";
import {
  pulseConfirm,
  pulseDraft,
  pulseInput,
  pulseProblem,
  useChangePulse,
  usePulsePreview,
} from "@/lib/pulse-queries";
import { days, PulseFacts } from "./pulse-facts";
import { actions, field, stack, touch } from "./review-sheet";

export function PulseReviewPanel({
  preview,
  busy,
  edit,
  enable,
}: {
  preview: PulsePreview;
  busy: boolean;
  edit: () => void;
  enable: () => void;
}) {
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      <h3 className="font-semibold">Review pulse</h3>
      <PulseFacts data={preview} />
      <p>
        Only Pulse uses this shared limit. Scheduled routines and source-driven reviews keep their own terms.
      </p>
      <div className={actions}>
        <Button className={touch} disabled={busy} onClick={enable}>
          {busy ? "Saving…" : "Enable pulse"}
        </Button>
        <Button className={touch} variant="outline" disabled={busy} onClick={edit}>
          Edit settings
        </Button>
      </div>
    </div>
  );
}
export function PulseEditor({
  agentId,
  view,
  reload,
  close,
}: {
  agentId: string;
  view: PulseView;
  reload: () => void;
  close: () => void;
}) {
  const saved = view.settings;
  const previewCall = usePulsePreview(agentId),
    mutation = useChangePulse(agentId);
  const [selected, setSelected] = useState<number[]>(() => [...(saved?.days ?? PULSE_DEFAULTS.days)]);
  const [start, setStart] = useState(saved?.start ?? PULSE_DEFAULTS.start);
  const [end, setEnd] = useState(saved?.end ?? PULSE_DEFAULTS.end);
  const [interval, setIntervalText] = useState(
    String(saved?.intervalMinutes ?? PULSE_DEFAULTS.intervalMinutes),
  );
  const [zone, setZone] = useState(() => saved?.timeZone ?? browserTimeZone());
  const [confirmed, setConfirmed] = useState(!!saved);
  const [limit, setLimit] = useState(() => pulseInput(view.balance.dailyMicros));
  const [review, setReview] = useState<PulsePreview | null>(null);
  const [problem, setProblem] = useState("");
  const previous = useRef<PulseConfirmation | undefined>(undefined);
  const draft = pulseDraft(
    { days: selected, start, end, timeZone: zone.trim(), intervalMinutes: Number(interval), dailyMicros: 0 },
    limit,
    view,
    confirmed,
  );
  const busy = previewCall.isPending || mutation.isPending;
  const outdated =
    review && (review.expectedLimitVersion !== view.limitVersion || review.expectedVersion !== view.version);
  const issue = !selected.length
    ? "Choose at least one weekday."
    : !start || !end || start === end
      ? "Choose different start and end times."
      : parsePulseUsd(limit) === null
        ? "Enter USD with up to six decimal places."
        : !confirmed
          ? "Confirm the time zone before reviewing."
          : !draft
            ? "Enter a valid time zone and an interval of 5 to 1440 whole minutes."
            : "";
  function failure(e: unknown) {
    if (!mutation.live()) return;
    setProblem(isApiError(e) ? pulseProblem(e.status, e.code) : pulseProblem(0));
    if (isApiError(e) && [403, 404, 409].includes(e.status)) {
      setReview(null);
      reload();
    }
  }
  async function preview() {
    if (!draft || busy) return;
    setProblem("");
    try {
      const data = await previewCall.mutateAsync(draft);
      if (mutation.live()) setReview(data);
    } catch (e) {
      failure(e);
    }
  }
  async function enable() {
    if (!draft || !review || busy || outdated) return;
    setProblem("");
    try {
      const body = pulseConfirm(review, draft, previous.current);
      previous.current = body;
      await mutation.mutateAsync(body);
      if (!mutation.live()) return;
      mutation.refreshAll();
      close();
    } catch (e) {
      failure(e);
    }
  }
  return (
    <div className="grid min-w-0 gap-4 pb-5 text-sm">
      {problem || outdated ? (
        <p role="alert" className="text-destructive">
          {outdated ? pulseProblem(409) : problem}
        </p>
      ) : null}
      {review && !outdated ? (
        <PulseReviewPanel
          preview={review}
          busy={busy}
          edit={() => {
            setReview(null);
            setProblem("");
          }}
          enable={enable}
        />
      ) : (
        <form
          className="grid min-w-0 gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void preview();
          }}
        >
          <fieldset disabled={busy} className="grid min-w-0 gap-4">
            <fieldset>
              <legend className="mb-2 font-medium">Working days</legend>
              <div className="flex flex-wrap gap-2">
                {[1, 2, 3, 4, 5, 6, 0].map((i) => (
                  <Button
                    key={days[i]}
                    type="button"
                    className="min-h-11 min-w-11 px-3"
                    aria-pressed={selected.includes(i)}
                    variant={selected.includes(i) ? "default" : "outline"}
                    onClick={() =>
                      setSelected((old) => (old.includes(i) ? old.filter((n) => n !== i) : [...old, i]))
                    }
                  >
                    {days[i]}
                  </Button>
                ))}
              </div>
            </fieldset>
            <div className="grid grid-cols-2 gap-3">
              <label className={stack}>
                Start
                <input
                  className={field}
                  required
                  type="time"
                  value={start}
                  onChange={(e) => setStart(e.target.value)}
                />
              </label>
              <label className={stack}>
                End
                <input
                  className={field}
                  type="time"
                  required
                  value={end}
                  onChange={(e) => setEnd(e.target.value)}
                />
              </label>
            </div>
            {end && end < start ? (
              <p className="text-muted-foreground">
                Overnight · Ends on {selected.map((i) => days[(i + 1) % 7]).join(", ")}
              </p>
            ) : null}
            <label className={stack}>
              Interval in minutes
              <input
                type="number"
                min={5}
                max={1440}
                required
                step={1}
                className={field}
                value={interval}
                onChange={(e) => setIntervalText(e.target.value)}
              />
            </label>
            <label className={stack}>
              Time zone
              <input
                className={field}
                required
                value={zone}
                onChange={(e) => {
                  setZone(e.target.value);
                  setConfirmed(false);
                }}
                placeholder="Europe/Paris"
              />
            </label>
            <label className="flex min-h-11 items-center gap-3">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              Confirm time zone
            </label>
            <label className={stack}>
              Daily pulse limit · USD
              <input
                required
                className={field}
                inputMode="decimal"
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
                placeholder="0"
              />
            </label>
            <p className="text-muted-foreground">
              Shared by your agents in this workspace. A $0 limit allows only checks that don’t use a model.
            </p>
          </fieldset>
          {issue ? <p className="text-muted-foreground">{issue}</p> : null}
          <div className={actions}>
            <Button type="submit" className={touch} disabled={busy || !!issue || !draft}>
              {busy ? "Checking…" : "Review"}
            </Button>
            <Button type="button" className={touch} variant="outline" disabled={busy} onClick={close}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
