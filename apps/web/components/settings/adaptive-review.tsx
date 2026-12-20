"use client";

import {
  type AdaptiveActivationPreview,
  type AdaptiveCandidate,
  type AdaptiveStatus,
  independentAdaptiveSigner,
} from "@ocw/contracts";
import { useEffect, useState } from "react";
import {
  AdaptiveFacts,
  LookupStatus,
  lookupAction,
  lookupInput,
  NoSupportedRead,
  ReadFacts,
} from "@/components/approvals/adaptive-facts";
import { UndoActivationView } from "@/components/approvals/adaptive-mine";
import { type PrivateChange, PrivateConfirmation } from "@/components/keychain/private-confirmation";
import { Button } from "@/components/ui/button";
import {
  type AdaptiveQueries,
  activateChange,
  endLookup,
  enrollChange,
  mayReviewActivation,
  reasonText,
  reviewerChoices,
  reviewLookup,
  undoLookup,
  useAdaptive,
  useReviewerRoster,
} from "@/lib/adaptive-queries";
import { reviewDate } from "@/lib/delegation-queries";

const card = "grid min-w-0 gap-3 rounded-lg border p-4";
function useProtectedChange(q: AdaptiveQueries) {
  const [change, set] = useState<PrivateChange | null>(null);
  function protect(make: () => Promise<PrivateChange>, message: string) {
    void q.run(make, (next) =>
      set({
        ...next,
        async apply(proof: string, signal: AbortSignal) {
          await next.apply(proof, signal);
          if (!signal.aborted) q.changed(message);
        },
        onError: q.failed,
      }),
    );
  }
  return {
    protect,
    busy: q.busy || !!change,
    dialog: change ? <PrivateConfirmation change={change} onClose={() => set(null)} /> : null,
  };
}
function ChooseReviewers({ item: v, q }: { item: AdaptiveCandidate; q: AdaptiveQueries }) {
  const members = useReviewerRoster(q);
  const [ids, select] = useState<string[]>([]);
  const { protect, busy, dialog } = useProtectedChange(q);
  const reading = members.isPending || members.isFetching;
  const people = members.isError || reading ? [] : reviewerChoices(members.data?.members ?? [], v.requester);
  const selected = people.filter((p) => ids.includes(p.id));
  return (
    <article className={card} data-testid="review-lookup-request">
      <h3 className="font-medium">Review enrollment request</h3>
      <ReadFacts item={v} />
      <p>Request expires on {reviewDate(v.expiresAt)}. The member decides after seeing your selection.</p>
      <fieldset className="grid gap-2" disabled={busy || reading}>
        <legend className="font-medium">Independent reviewers</legend>
        <p>
          Select one to eight people. One reviews each lookup. At least two different eligible people must
          have reviewed before activation.
        </p>
        {reading ? (
          <p role="status">Checking current members…</p>
        ) : members.isError ? (
          <p role="alert">Couldn’t check eligible members.</p>
        ) : !people.length ? (
          <p>No other active members are available.</p>
        ) : (
          <div className="max-h-52 overflow-y-auto rounded-md border px-3">
            {people.map((person) => (
              <label key={person.id} className="flex min-h-11 items-center gap-2 wrap-anywhere">
                <input
                  type="checkbox"
                  checked={ids.includes(person.id)}
                  disabled={selected.length >= 8 && !ids.includes(person.id)}
                  onChange={(e) =>
                    select(
                      e.currentTarget.checked ? [...ids, person.id] : ids.filter((id) => id !== person.id),
                    )
                  }
                />
                <bdi>{person.name}</bdi>
              </label>
            ))}
          </div>
        )}
      </fieldset>
      <Button
        className={lookupAction}
        disabled={busy || !selected.length || selected.length !== ids.length}
        onClick={() =>
          protect(() => enrollChange(q.org, v, selected), "Reviewers selected. Waiting for member consent.")
        }
      >
        Invite member to enroll
      </Button>
      {dialog}
    </article>
  );
}

export function ActivationAction({
  viewerId,
  rule,
  busy,
  review,
}: {
  viewerId: string;
  rule: AdaptiveStatus;
  busy: boolean;
  review: (days: number) => void;
}) {
  const [days, setDays] = useState(1);
  if (rule.state === "active" || rule.state === "ended" || rule.state === "proposed") return null;
  if (!independentAdaptiveSigner(viewerId, rule.requester.id, rule.reviewers))
    return (
      <p className="text-muted-foreground">
        An independent administrator outside this review group must confirm activation.
      </p>
    );
  if (!mayReviewActivation(rule))
    return (
      <p className="text-muted-foreground">
        Activation unavailable.{" "}
        {rule.activationId
          ? "This activation must end before another review."
          : rule.evidence.reason === "eligible"
            ? reasonText.invalid
            : reasonText[rule.evidence.reason]}
      </p>
    );
  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1">
        Maximum duration
        <select
          className={lookupInput}
          disabled={busy}
          value={days}
          onChange={(e) => setDays(Number(e.currentTarget.value))}
        >
          {Array.from({ length: 30 }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {n} {n === 1 ? "day" : "days"}
            </option>
          ))}
        </select>
      </label>
      <Button className={lookupAction} disabled={busy} onClick={() => review(days)}>
        Review activation
      </Button>
    </div>
  );
}

/** Repeat the exact target at the decision, even after scrolling through a long disclosure. */
export function ActivationEffect({
  rule,
  validUntil,
}: Pick<AdaptiveActivationPreview, "rule" | "validUntil">) {
  return (
    <div className="grid gap-1 wrap-anywhere" data-testid="activation-effect">
      <p className="font-medium">
        <bdi>{rule.agent.name}</bdi> for <bdi>{rule.requester.name}</bdi> · <bdi>{rule.installation}</bdi> ·{" "}
        <code>{rule.operation}</code> · record {rule.arguments.id}
      </p>
      <p>
        One person approves each request now. After verification, only this lookup can run without that review
        until {reviewDate(validUntil)}. Mandatory approvals still apply.
      </p>
      <p>
        Automatic use ends sooner if a result fails or is uncertain, or 72 hours after the last qualifying
        manual result.
      </p>
    </div>
  );
}

function ConfirmActivation({
  preview: p,
  q,
  cancel,
}: {
  preview: AdaptiveActivationPreview;
  q: AdaptiveQueries;
  cancel: () => void;
}) {
  const [acknowledged, setAck] = useState(false);
  const [expires, setExpires] = useState(Date.parse(p.receipt.expiresAt) <= Date.now());
  const { protect, busy, dialog } = useProtectedChange(q);
  useEffect(() => {
    const timer = window.setTimeout(
      () => setExpires(true),
      Math.max(0, Date.parse(p.receipt.expiresAt) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [p.receipt.expiresAt]);
  const held = p.incidents.length > 0;
  return (
    <section className={`${card} mx-auto w-full max-w-[640px]`} data-testid="activation-detail">
      <h3 className="text-base font-semibold">Review activation</h3>
      <AdaptiveFacts rule={p.rule} />
      <ActivationEffect rule={p.rule} validUntil={p.validUntil} />
      {held ? (
        <div className="grid gap-1">
          <h4 className="font-medium">Past incidents still require review.</h4>
          <ul className="grid gap-2">
            {p.incidents.map((i) => (
              <li key={i.id}>
                {reviewDate(i.at)} · {reasonText[i.reason]}
              </li>
            ))}
          </ul>
          <p>A new complete period now qualifies. Each of these incidents stays in the record.</p>
        </div>
      ) : (
        <p>Qualified history verified. No unresolved incidents.</p>
      )}
      <label className="flex min-h-11 items-center gap-2">
        <input
          type="checkbox"
          disabled={busy || expires}
          checked={acknowledged}
          onChange={(event) => setAck(event.currentTarget.checked)}
        />
        {held
          ? "I reviewed every listed incident and the new evidence."
          : "I reviewed the exact lookup, evidence and expiry."}
      </label>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" className={lookupAction} disabled={busy} onClick={cancel}>
          Cancel
        </Button>
        {expires ? (
          <Button className={lookupAction} onClick={q.refresh}>
            Review updated evidence
          </Button>
        ) : (
          <Button
            className={lookupAction}
            disabled={busy || !acknowledged}
            onClick={() =>
              protect(() => activateChange(p), "Active for this lookup. Mandatory approvals remain in place.")
            }
          >
            {held ? "Review incident and activate" : `Activate until ${reviewDate(p.validUntil)}`}
          </Button>
        )}
      </div>
      {dialog}
    </section>
  );
}
function ManagedRule({ q, v }: { q: AdaptiveQueries; v: AdaptiveStatus }) {
  const [preview, show] = useState<AdaptiveActivationPreview | null>(null);
  const [ending, end] = useState(false);
  if (preview) return <ConfirmActivation q={q} preview={preview} cancel={() => show(null)} />;
  return (
    <article className={card} data-testid="managed-lookup">
      <AdaptiveFacts
        rule={v}
        showReason={mayReviewActivation(v) || !independentAdaptiveSigner(q.user, v.requester.id, v.reviewers)}
      />
      <ActivationAction
        viewerId={q.user}
        rule={v}
        busy={q.busy}
        review={(days) => void q.run((signal) => reviewLookup(v, days, signal), show)}
      />
      {v.activationId && (
        <UndoActivationView
          busy={q.busy}
          undo={() =>
            void q.run(
              (signal) => undoLookup(v, signal),
              "Automatic approval is off. Future requests will need review.",
            )
          }
        />
      )}
      {ending ? (
        <div className="grid gap-2">
          <p>This closes the enrollment and stops automatic use. A new enrollment requires fresh evidence.</p>
          <Button variant="outline" className={lookupAction} disabled={q.busy} onClick={() => end(false)}>
            Cancel
          </Button>
          <Button
            className={lookupAction}
            disabled={q.busy}
            onClick={() => void q.run((signal) => endLookup(v, signal), "Enrollment ended.")}
          >
            Confirm end
          </Button>
        </div>
      ) : (
        <Button variant="outline" className={lookupAction} disabled={q.busy} onClick={() => end(true)}>
          End enrollment
        </Button>
      )}
    </article>
  );
}
export function AdaptiveReviewPanel() {
  const q = useAdaptive(true);
  return (
    <section
      key={q.session}
      className="grid gap-4 border-t pt-5 text-sm leading-5"
      data-testid="adaptive-review-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Review while learning</h2>
        <Button
          variant="outline"
          size="sm"
          className={lookupAction}
          disabled={q.busy || q.loading}
          onClick={q.refresh}
        >
          Refresh review status
        </Button>
      </div>
      <p>
        Mandatory policies above, personal permissions and account approvals remain in force. Only a verified,
        credential-free inventory read can qualify for fewer reviews.
      </p>
      <p>
        Evidence must cover 14 full days and 14 different UTC dates, with at least 30 qualifying decisions by
        at least two independent reviewers. A separate verified decision is always required.
      </p>
      <LookupStatus q={q} />
      {!q.unavailable && !q.loading && !q.items.length && !q.proposals.length && (
        <div className="grid gap-1">
          <NoSupportedRead />
          <p>
            Members can submit an installed lookup from Agent → Approvals. Only submitted lookups are listed
            here.
          </p>
        </div>
      )}
      {q.proposals.map((v) => (
        <ChooseReviewers key={v.nominationId} item={v} q={q} />
      ))}
      {q.items.map((v) => (
        <ManagedRule key={`${v.ruleId}:${v.revision}:${v.activationId}`} v={v} q={q} />
      ))}
    </section>
  );
}
