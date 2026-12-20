"use client";

import { type AdaptiveOutcome, type AdaptiveStatus, InventoryArguments } from "@ocw/contracts";
import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  type AdaptiveQueries,
  consentLookup,
  endLookup,
  reportBody,
  reportLookup,
  submitLookup,
  undoLookup,
  useAdaptive,
  useLookupOptions,
  useLookupResults,
  withdrawLookup,
} from "@/lib/adaptive-queries";
import { reviewDate } from "@/lib/delegation-queries";
import {
  AdaptiveFacts,
  LookupStatus,
  lookupAction,
  lookupInput,
  NoSupportedRead,
  ReadFacts,
} from "./adaptive-facts";

type PersonalBot = { id: string; name: string };
const panel = "grid min-w-0 gap-3 rounded-lg border p-4";

function NominateRead({ q, bots }: { q: AdaptiveQueries; bots: PersonalBot[] }) {
  const recordId = useId();
  const [agent, setAgent] = useState(bots[0]?.id ?? "");
  const [installation, select] = useState(""),
    [number, setNumber] = useState("");
  const id = bots.find((b) => b.id === agent)?.id ?? "";
  const options = useLookupOptions(q, id);
  const choices = options.isError || options.isFetching ? [] : (options.data?.items ?? []);
  const item = choices.find((c) => c.installationId === installation);
  const valid = InventoryArguments.safeParse({ id: /^[1-9][0-9]{0,9}$/.test(number) ? Number(number) : 0 });
  if (!bots.length) return <NoSupportedRead />;
  return (
    <div className="grid gap-3">
      <label className="grid gap-1">
        Personal bot
        <select
          className={lookupInput}
          value={id}
          disabled={q.busy}
          onChange={(e) => {
            setAgent(e.currentTarget.value);
            select("");
            setNumber("");
          }}
        >
          {bots.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </label>
      {options.isError ? (
        <div role="alert">
          We couldn’t check this bot’s tools.{" "}
          <Button className={lookupAction} variant="outline" onClick={() => void options.refetch()}>
            Retry
          </Button>
        </div>
      ) : options.isFetching ? (
        <p role="status">Checking supported operations…</p>
      ) : !choices.length ? (
        <NoSupportedRead />
      ) : (
        <label className="grid gap-1">
          Read-only installation
          <select
            value={installation}
            className={lookupInput}
            disabled={q.busy}
            onChange={(e) => {
              select(e.currentTarget.value);
              setNumber("");
            }}
          >
            <option value="">Choose an installation</option>
            {choices.map((c) => (
              <option key={c.installationId} value={c.installationId}>
                {c.installation} · {c.destination}
              </option>
            ))}
          </select>
        </label>
      )}
      {item && (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid.success)
              void q.run(
                (signal) => submitLookup(id, item.installationId, valid.data.id, signal),
                "Request sent for administrator review. You can withdraw it or wait to see who will review the lookup.",
              );
          }}
        >
          <label className="grid gap-1" htmlFor={recordId}>
            Inventory record number
            <Input
              id={recordId}
              inputMode="numeric"
              value={number}
              required
              maxLength={10}
              onChange={(e) => setNumber(e.currentTarget.value)}
              aria-invalid={number.length > 0 && !valid.success}
              disabled={q.busy}
            />
          </label>
          <p>
            Use a whole number from 1 to 2,147,483,647. An administrator will see your name, bot,
            installation, exact record and destination for up to 24 hours.
          </p>
          <p>
            Only availability is checked by <code>read_record</code>. You can review the chosen people before
            you enroll. This request grants no permission.
          </p>
          <Button type="submit" className={lookupAction} disabled={!valid.success || q.busy}>
            Request lookup review
          </Button>
        </form>
      )}
    </div>
  );
}

export function UndoActivationView({ busy, undo }: { busy: boolean; undo: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="grid gap-2">
      <div className="grid gap-1">
        <span className="font-medium">If you undo activation</span>
        <p>Future requests will need review. This cannot undo completed work.</p>
      </div>
      {confirm ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            className={lookupAction}
            disabled={busy}
            onClick={() => setConfirm(false)}
          >
            Cancel
          </Button>
          <Button className={lookupAction} disabled={busy} onClick={undo}>
            Confirm undo activation
          </Button>
        </div>
      ) : (
        <Button variant="outline" className={lookupAction} disabled={busy} onClick={() => setConfirm(true)}>
          Undo activation
        </Button>
      )}
    </div>
  );
}

export function OutcomeView({
  item,
  busy,
  report,
}: {
  item: AdaptiveOutcome;
  busy: boolean;
  report: () => void;
}) {
  const [open, setOpen] = useState(false);
  const text = {
    succeeded: "Completed",
    unknown: "Unknown result",
    failed: "Failed",
    pending: "Awaiting result",
    denied: "Denied",
  };
  return (
    <li className="grid gap-1 py-2">
      <p className="font-medium">
        {item.mode === "automatic" ? "Automatic lookup" : "Human review"} · {text[item.result]}
      </p>
      <p className="text-muted-foreground">{reviewDate(item.at)}</p>
      {item.reported && <p>Incorrect result reported. Review required again.</p>}
      {item.result === "unknown" && (
        <p>Check the result with your administrator. This lookup will not be retried.</p>
      )}
      {reportBody(item) &&
        (open ? (
          <>
            <p>
              This records an incident for this result and stops matching automatic work. It cannot undo a
              completed lookup.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                className={lookupAction}
                disabled={busy}
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
              <Button className={lookupAction} disabled={busy} onClick={report}>
                Confirm incorrect result
              </Button>
            </div>
          </>
        ) : (
          <Button variant="outline" className={lookupAction} disabled={busy} onClick={() => setOpen(true)}>
            Report incorrect result
          </Button>
        ))}
    </li>
  );
}

function MyRule({ q, v }: { q: AdaptiveQueries; v: AdaptiveStatus }) {
  const [consent, acknowledge] = useState(false),
    [history, show] = useState(false),
    [ending, end] = useState(false);
  const results = useLookupResults(q, v, history);
  return (
    <article className={panel} data-testid="my-lookup-rule">
      <AdaptiveFacts rule={v}>
        {v.state === "proposed" && (
          <>
            <p>
              One of these reviewers may see the installation, destination, operation, record number and
              result type. They receive no chat history or message link through this review.
            </p>
            <p>
              After sufficient evidence an administrator can lift only this additional check. Decline to keep
              your current review settings.
            </p>
            <label className="flex min-h-11 gap-2 items-center">
              <input
                type="checkbox"
                checked={consent}
                disabled={q.busy}
                onChange={(e) => acknowledge(e.currentTarget.checked)}
              />
              I agree to disclose this exact lookup to these reviewers.
            </label>
            <Button
              className={lookupAction}
              disabled={q.busy || !consent}
              onClick={() =>
                void q.run(
                  (signal) => consentLookup(v, signal),
                  "Enrolled. A person still reviews each matching request.",
                )
              }
            >
              Enroll this lookup
            </Button>
          </>
        )}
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
        {v.enrolledAt && (
          <div>
            <Button
              variant="outline"
              aria-expanded={history}
              className={lookupAction}
              onClick={() => show(!history)}
            >
              {history ? "Hide lookup history" : "Show lookup history"}
            </Button>
            {history &&
              (results.isError ? (
                <div role="alert">
                  We couldn’t check this history.{" "}
                  <Button className={lookupAction} variant="outline" onClick={() => void results.refetch()}>
                    Check history
                  </Button>
                </div>
              ) : results.isFetching ? (
                <p role="status">Checking lookup history…</p>
              ) : results.data?.items.length ? (
                <ul className="divide-y">
                  {results.data.items.map((item) => (
                    <OutcomeView
                      key={item.occurrenceId}
                      item={item}
                      busy={q.busy}
                      report={() =>
                        void q.run(
                          (signal) => reportLookup(item, signal),
                          "Incorrect result reported. Review required again.",
                        )
                      }
                    />
                  ))}
                </ul>
              ) : (
                <p>No lookup results yet.</p>
              ))}
          </div>
        )}
      </AdaptiveFacts>
      {v.state !== "ended" &&
        (ending ? (
          <div className="grid gap-2">
            <p>
              End this disclosure and stop automatic use. A new enrollment will need new evidence. Existing
              approvals remain required.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button className={lookupAction} variant="outline" disabled={q.busy} onClick={() => end(false)}>
                Cancel
              </Button>
              <Button
                className={lookupAction}
                disabled={q.busy}
                onClick={() =>
                  void q.run((signal) => endLookup(v, signal), "Enrollment ended. Automatic approval is off.")
                }
              >
                Confirm end
              </Button>
            </div>
          </div>
        ) : (
          <Button className={lookupAction} variant="outline" disabled={q.busy} onClick={() => end(true)}>
            {v.enrolledAt ? "End enrollment" : "Decline enrollment"}
          </Button>
        ))}
    </article>
  );
}

export function AdaptiveMine({ bots }: { bots: PersonalBot[] }) {
  const q = useAdaptive(false);
  return (
    <section
      key={q.session}
      className="grid gap-4 border-t pt-4 text-sm leading-5"
      data-testid="my-lookup-review"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-base">Review while learning</h3>
        <Button
          variant="outline"
          size="sm"
          className={lookupAction}
          disabled={q.loading || q.busy}
          onClick={q.refresh}
        >
          Refresh review status
        </Button>
      </div>
      <p>
        Choose one inventory lookup for independent review. The simulation above cannot authorize any action.
      </p>
      <LookupStatus q={q} />
      {q.items.map((v) => (
        <MyRule key={`${v.ruleId}:${v.revision}:${v.activationId}`} q={q} v={v} />
      ))}
      {q.proposals.map((v) => (
        <article className={panel} key={v.nominationId}>
          <h4 className="font-medium">Waiting for an administrator</h4>
          <ReadFacts item={v} />
          <p>Request expires on {reviewDate(v.expiresAt)}.</p>
          <Button
            className={lookupAction}
            variant="outline"
            disabled={q.busy}
            onClick={() => void q.run((signal) => withdrawLookup(v, signal), "Review request withdrawn.")}
          >
            Withdraw request
          </Button>
        </article>
      ))}
      {!q.unavailable && !q.loading && (
        <details className={panel}>
          <summary className="cursor-pointer font-medium max-lg:min-h-11 max-lg:py-3">
            Choose a lookup
          </summary>
          <NominateRead q={q} bots={bots} />
        </details>
      )}
    </section>
  );
}
