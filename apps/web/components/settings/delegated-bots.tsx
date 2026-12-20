"use client";

import type { DelegationMandate } from "@ocw/contracts";
import { useState } from "react";
import { type PrivateChange, PrivateConfirmation } from "@/components/keychain/private-confirmation";
import { Button } from "@/components/ui/button";
import {
  delegationState,
  endPairing,
  type GrantItem,
  grantChange,
  grantSubject,
  pairingChange,
  permissionScope,
  removeGrant,
  reviewDate,
  useDelegations,
} from "@/lib/delegation-queries";
import { DelegatedRuleReview } from "./delegated-rule-review";

type Review = ReturnType<typeof useDelegations>;
const action = "max-lg:min-h-11 max-md:w-full";
function PairReview({ pair, q }: { pair: DelegationMandate; q: Review }) {
  const [open, setOpen] = useState(false),
    [confirm, setConfirm] = useState(false);
  const [change, setChange] = useState<PrivateChange | null>(null);
  const [removal, setRemoval] = useState<GrantItem | null>(null);
  const pending = pair.status === "requested",
    active = pair.status === "active";
  const busy = q.busy || !!change;
  const protect = (item?: GrantItem) =>
    void q.run(async (signal) => {
      const next = item ? await grantChange(q.org, pair, item, signal) : await pairingChange(pair);
      signal.throwIfAborted();
      setChange({
        ...next,
        apply: async (proof: string, signal: AbortSignal) => {
          await next.apply(proof, signal);
          q.changed();
        },
        onError: (status) => {
          q.setError(
            status === 409
              ? "This changed. Review the current permission."
              : "Unable to confirm. Review the current permission and verify again.",
          );
          q.refresh();
        },
      });
    }, false);
  return (
    <li
      data-testid="delegation-pair"
      data-id={pair.id}
      className="grid min-w-0 gap-3 rounded-xl border p-4 text-sm"
    >
      <div className="grid min-w-0 gap-1 wrap-anywhere">
        <h3 className="font-medium">
          <bdi>{pair.requester.name}</bdi> · <bdi>{pair.actor.name}</bdi>
        </h3>
        <p>
          {pair.selection.operation === "configure"
            ? `${pair.scopeName} · ${permissionScope(pair)}`
            : pair.scopeName}
        </p>
        <p>
          {pair.selection.operation === "create" ? "Create team bots" : "Edit bot names and descriptions"} ·{" "}
          {pair.fields.join(", ")}
        </p>
        <p className="text-muted-foreground">
          Until{" "}
          <time dateTime={pair.expiresAt} className="tabular-nums">
            {reviewDate(pair.expiresAt)}
          </time>
        </p>
        <p className="font-medium">{delegationState(pair)}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {pair.permissions.length > 0 && (
          <Button
            type="button"
            variant="outline"
            className={action}
            aria-expanded={open}
            disabled={busy}
            onClick={() => {
              setOpen(!open);
              setRemoval(null);
              setConfirm(false);
            }}
          >
            {open ? "Close review" : "Review permission"}
          </Button>
        )}
        {(pending || active) && (
          <Button
            type="button"
            variant="outline"
            className={action}
            disabled={busy}
            onClick={() => void q.run((signal) => endPairing(pair, pending ? "decline" : "revoke", signal))}
          >
            {pending ? "Decline" : "End permission"}
          </Button>
        )}
      </div>
      {open && (
        <>
          <DelegatedRuleReview
            pair={pair}
            busy={busy || !!removal || confirm}
            onGrant={protect}
            onRemove={setRemoval}
          />
          {removal?.ruleId && (
            <div className="grid gap-2 rounded-xl border p-3">
              <p className="wrap-anywhere">
                Remove the allow rule for <bdi>{grantSubject(pair, removal).name}</bdi> in{" "}
                <bdi>{permissionScope(pair)}</bdi>? This affects every use of{" "}
                <code>{removal.permission}</code> in this scope.
              </p>
              <p className="wrap-anywhere text-muted-foreground text-xs">Rule · {removal.ruleId}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  className={action}
                  variant="outline"
                  onClick={() => setRemoval(null)}
                  disabled={busy}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  className={action}
                  variant="destructive"
                  onClick={() => {
                    const id = removal.ruleId;
                    if (id) void q.run((signal) => removeGrant(id, signal));
                  }}
                  disabled={busy}
                >
                  Remove allow rule
                </Button>
              </div>
            </div>
          )}
          {pending &&
            pair.permissionsReady &&
            !removal &&
            (confirm ? (
              <div className="grid gap-2">
                <p>This confirms the pairing only. Each change still needs the member’s approval.</p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    className={action}
                    disabled={busy}
                    variant="outline"
                    onClick={() => setConfirm(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    className="h-auto whitespace-normal py-2 max-lg:min-h-11"
                    disabled={busy}
                    onClick={() => protect()}
                  >
                    Allow until {reviewDate(pair.expiresAt)}
                  </Button>
                </div>
              </div>
            ) : (
              <Button type="button" className={action} disabled={busy} onClick={() => setConfirm(true)}>
                Confirm pairing
              </Button>
            ))}
        </>
      )}
      {change && (
        <PrivateConfirmation
          change={change}
          onClose={() => {
            setChange(null);
            setConfirm(false);
          }}
        />
      )}
    </li>
  );
}

export function DelegatedBots() {
  const q = useDelegations(true);
  return (
    <section id="delegated-bots" className="grid min-w-0 gap-3" aria-labelledby="delegated-bots-title">
      <h2 id="delegated-bots-title" className="font-semibold text-base">
        Act on my behalf
      </h2>
      <p className="text-muted-foreground text-sm">
        Review requests from members who want a personal bot to propose a change. Every change still needs
        approval.
      </p>
      {q.error && <p role="alert">{q.error}</p>}
      {q.unavailable ? (
        <Button className={action} type="button" variant="outline" onClick={q.refresh}>
          Check status
        </Button>
      ) : q.items ? (
        q.items.length ? (
          <ul className="grid gap-3">
            {q.items.map((pair) => (
              <PairReview key={`${q.org}-${q.user}-${q.session}-${pair.commitment}`} q={q} pair={pair} />
            ))}
          </ul>
        ) : (
          <p className="text-sm">No pairing requests.</p>
        )
      ) : (
        <p role="status">Checking permissions…</p>
      )}
    </section>
  );
}
