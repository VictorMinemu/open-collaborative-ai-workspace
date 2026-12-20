"use client";
import {
  type FollowUpCreate,
  type FollowUpEdit,
  type FollowUpSource,
  type FollowUpSources,
  FollowUpTerms,
  type FollowUpView,
} from "@ocw/contracts";
import Link from "next/link";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { isApiError } from "@/lib/api";
import { browserTimeZone } from "@/lib/automation-queries";
import { followProblem, saveTerms, useFollowSources, useFollowWrite } from "@/lib/follow-up-queries";
import { FollowUpReview, testNames } from "./follow-up-review";
import { actions, field, stack, touch } from "./review-sheet";

const sourceNames = { mail: "Mail feed", webhook: "Webhook feed", board: "Board card" };
const keyFor = (s: FollowUpSource) => (s.kind === "date" ? "date" : `${s.kind}:${s.id}`);
export function SourceChooser({
  source,
  onChange,
  data,
  loading = false,
}: {
  source: FollowUpSource;
  onChange: (value: FollowUpSource) => void;
  data: FollowUpSources | null;
  loading?: boolean;
}) {
  const selected = keyFor(source);
  return (
    <div className={stack}>
      <label className={stack}>
        Source
        <select
          className={field}
          value={data ? selected : ""}
          aria-disabled={data ? undefined : true}
          aria-busy={loading || undefined}
          onChange={(e) => {
            if (!data) return;
            if (e.target.value === "date") return onChange({ kind: "date", date: "" });
            const option = data.items.find((o) => keyFor(o) === e.target.value);
            if (option) onChange({ kind: option.kind, id: option.id });
          }}
        >
          {data ? (
            <>
              <option value="date">Date</option>
              {source.kind !== "date" && !data.items.some((o) => keyFor(o) === selected) ? (
                <option disabled value={selected}>
                  Choose an available source
                </option>
              ) : null}
              {data.items.map((o) => (
                <option key={keyFor(o)} value={keyFor(o)}>
                  {sourceNames[o.kind]} · {o.label}
                </option>
              ))}
            </>
          ) : (
            <option disabled value="">
              {loading ? "Loading sources…" : "Sources unavailable."}
            </option>
          )}
        </select>
      </label>
      {data && source.kind === "date" ? (
        <label className={stack}>
          Date to check
          <input
            type="date"
            required
            className={field}
            value={source.date}
            onChange={(e) => onChange({ kind: "date", date: e.target.value })}
          />
        </label>
      ) : null}
      {data?.canSetUpFeed ? (
        <Link
          prefetch={false}
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
          href="/bots/automations?new=1"
        >
          Set up a feed in Automations
        </Link>
      ) : null}
    </div>
  );
}
type Criterion = FollowUpTerms["criteria"][number];
const checkFor = (source: FollowUpSource): Criterion["test"] =>
  source.kind === "date" ? "date_reached" : source.kind === "board" ? "card_done" : "event_received";
const criterion = (test: Criterion["test"]): Criterion => ({ id: crypto.randomUUID(), test, label: "" });

export function FollowUpEditor({
  agentId,
  initial,
  current,
  reload,
  onReview,
  close,
}: {
  agentId: string;
  initial?: FollowUpView;
  current?: FollowUpView;
  reload: () => void;
  onReview: (result: FollowUpView) => void;
  close: () => void;
}) {
  const [cursors, setCursors] = useState<string[]>([]);
  const sources = useFollowSources(agentId, cursors.at(-1) ?? null);
  const mutation = useFollowWrite(agentId);
  const previous = useRef<FollowUpCreate | FollowUpEdit | undefined>(undefined);
  const [base, setBase] = useState(initial);
  const changed = !!base && !!current && base.version !== current.version;
  const t = initial?.terms;
  const [objective, setObjective] = useState(t?.objective ?? "");
  const [source, setSource] = useState<FollowUpSource>(initial?.source ?? { kind: "date", date: "" });
  const [zone, setZone] = useState(() => t?.timeZone ?? browserTimeZone());
  const [review, setReview] = useState(String(t?.reviewDays ?? 1));
  const [reminder, setReminder] = useState(t ? (t.reminderDays?.toString() ?? "") : "7");
  const [criteria, setCriteria] = useState<Criterion[]>(() => t?.criteria ?? [criterion("date_reached")]);
  const [approve, setApprove] = useState(t?.requiresApproval.includes("close") ?? true);
  const [privateCheck, setPrivateCheck] = useState(t?.assessment === "private");
  const [problem, setProblem] = useState("");
  const data = sources.state.kind === "ready" ? sources.state.data : null;
  const matching = source.kind === "date" || data?.items.some((o) => keyFor(o) === keyFor(source));
  const manual = criteria.some((c) => c.test === "review");
  const canAssess = manual && !!data?.privateReviewAvailable;
  const terms = FollowUpTerms.safeParse({
    objective,
    source,
    timeZone: zone.trim(),
    reviewDays: Number(review),
    reminderDays: reminder ? Number(reminder) : null,
    criteria,
    actions: reminder ? ["read", "compare", "record", "remind"] : ["read", "compare", "record"],
    requiresApproval: approve ? ["close", "external_action"] : ["external_action"],
    assessment: manual && privateCheck ? "private" : "deterministic",
  });
  const invalid = !matching
    ? "Choose an available source."
    : manual && privateCheck && !canAssess
      ? "Private review is unavailable. Choose rule-based checks."
      : !terms.success
        ? "Enter an outcome, a valid source, a time zone and distinct checks. Use plain text without links."
        : "";
  function changeSource(next: FollowUpSource) {
    setSource(next);
    setCriteria((old) => old.map((c) => (c.test === "review" ? c : { ...c, test: checkFor(next) })));
  }
  const update = (id: string, change: Partial<Criterion>) =>
    setCriteria((old) => old.map((c) => (c.id === id ? { ...c, ...change } : c)));
  async function reviewTerms() {
    if (changed || !data || invalid || !terms.success || mutation.isPending) return;
    setProblem("");
    try {
      const body = saveTerms(terms.data, base, previous.current);
      previous.current = body;
      const result = await mutation.mutateAsync({ kind: "draft", id: initial?.id ?? null, body });
      if (mutation.live()) onReview(result);
    } catch (e) {
      if (mutation.live()) {
        setProblem(isApiError(e) ? followProblem(e.status, e.code) : followProblem(0));
        if (isApiError(e) && [403, 404, 409].includes(e.status)) sources.retry();
        if (isApiError(e, 409)) reload();
      }
    }
  }
  return (
    <form
      className="grid min-w-0 gap-5 pb-5"
      onSubmit={(e) => {
        e.preventDefault();
        void reviewTerms();
      }}
    >
      <fieldset className="grid min-w-0 gap-4" disabled={mutation.isPending}>
        <label className={stack}>
          Outcome to follow
          <input
            className={field}
            required
            value={objective}
            maxLength={200}
            onChange={(e) => setObjective(e.target.value)}
            placeholder="Confirm the shipment arrived"
          />
        </label>
        {/* Keep the same tab stop between Outcome and Time zone while the allowed sources load. */}
        <SourceChooser
          data={data}
          loading={sources.state.kind === "loading"}
          source={source}
          onChange={changeSource}
        />
        {data && (cursors.length || data.nextCursor) ? (
          <div className={actions}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={touch}
              disabled={!cursors.length}
              onClick={() => setCursors((v) => v.slice(0, -1))}
            >
              Previous sources
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={touch}
              disabled={!data.nextCursor}
              onClick={() => {
                if (data.nextCursor) setCursors([...cursors, data.nextCursor]);
              }}
            >
              More sources
            </Button>
          </div>
        ) : null}
        {!data && sources.state.kind !== "loading" ? (
          <Button type="button" variant="outline" className={touch} onClick={sources.retry}>
            Retry
          </Button>
        ) : null}
        <label className={stack}>
          Time zone
          <input
            className={field}
            required
            value={zone}
            onChange={(e) => setZone(e.target.value)}
            placeholder="Europe/Paris"
          />
        </label>
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <label className={stack}>
            Review every (days)
            <input
              className={field}
              type="number"
              min={1}
              max={365}
              step={1}
              required
              value={review}
              onChange={(e) => setReview(e.target.value)}
            />
          </label>
          <label className={stack}>
            Remind every (days)
            <input
              className={field}
              type="number"
              min={1}
              max={365}
              step={1}
              value={reminder}
              placeholder="Off"
              onChange={(e) => setReminder(e.target.value)}
            />
          </label>
        </div>
        <p className="text-muted-foreground text-sm">
          Leave reminders empty to turn them off. A verified event can start a check early. Pulse can also
          check during working hours.
        </p>
        <fieldset className="grid min-w-0 gap-3">
          <legend className="mb-2 font-medium text-sm">Closure checklist</legend>
          {criteria.map((c, i) => (
            <div className="grid min-w-0 gap-2 rounded-lg border p-3" key={c.id}>
              <label className={stack}>
                Criterion {i + 1}
                <input
                  className={field}
                  required
                  maxLength={200}
                  value={c.label}
                  onChange={(e) => update(c.id, { label: e.target.value })}
                />
              </label>
              <label className={stack}>
                Evidence rule
                <select
                  className={field}
                  value={c.test}
                  onChange={(e) =>
                    update(c.id, { test: e.target.value === "review" ? "review" : checkFor(source) })
                  }
                >
                  <option value={checkFor(source)}>{testNames[checkFor(source)]}</option>
                  <option value="review">Review evidence</option>
                </select>
              </label>
              {criteria.length > 1 ? (
                <Button
                  type="button"
                  variant="ghost"
                  className={touch}
                  onClick={() => setCriteria((old) => old.filter((x) => x.id !== c.id))}
                >
                  Remove criterion {i + 1}
                </Button>
              ) : null}
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            className={touch}
            disabled={criteria.length >= 8}
            onClick={() => setCriteria((old) => [...old, criterion("review")])}
          >
            Add criterion
          </Button>
        </fieldset>
        {manual ? (
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input
              type="checkbox"
              checked={privateCheck}
              disabled={!canAssess && !privateCheck}
              onChange={(e) => setPrivateCheck(e.target.checked)}
            />
            {canAssess
              ? "Ask my agent to review evidence privately. Each review can use the selected model."
              : "Private review is unavailable. I’ll review the evidence myself."}
          </label>
        ) : null}
        <label className="flex min-h-11 items-center gap-3 text-sm">
          <input type="checkbox" checked={approve} onChange={(e) => setApprove(e.target.checked)} />
          Ask me before closing
        </label>
        <p className="text-muted-foreground text-sm">
          Allow reading the source, comparing the checklist and recording results. External actions always
          require separate approval.
        </p>
        {initial && initial.status !== "draft" ? (
          <p className="text-sm">Saving revised terms pauses checks and reminders until you confirm again.</p>
        ) : null}
      </fieldset>
      {problem ? (
        <p role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
      {changed && current ? (
        <div className="grid gap-2 rounded-lg border p-3">
          <p className="text-sm">Current terms changed. Your edits are still above.</p>
          <FollowUpReview view={current} />
          {current.status !== "closed" && current.status !== "stopped" ? (
            <Button
              className={touch}
              variant="outline"
              type="button"
              onClick={() => {
                setBase(current);
                setProblem("");
              }}
            >
              Keep edits for this revision
            </Button>
          ) : null}
        </div>
      ) : null}
      {invalid ? <p className="text-muted-foreground text-sm">{invalid}</p> : null}
      <div className={actions}>
        <Button
          type="submit"
          className={touch}
          disabled={changed || !data || !!invalid || mutation.isPending}
        >
          {mutation.isPending ? "Saving…" : "Review follow-up"}
        </Button>
        <Button
          type="button"
          variant="outline"
          className={touch}
          onClick={close}
          disabled={mutation.isPending}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
