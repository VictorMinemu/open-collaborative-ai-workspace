"use client";

import type { DelegationMandate } from "@ocw/contracts";
import { Button } from "@/components/ui/button";
import { delegationGrant, type GrantItem, grantSubject, permissionScope } from "@/lib/delegation-queries";

const states = {
  missing: "Missing",
  allowed: "Allowed",
  denied: "Denied by a restriction",
  unavailable: "Unavailable",
};
export function DelegatedRuleReview({
  pair,
  busy,
  onGrant,
  onRemove,
}: {
  pair: DelegationMandate;
  busy: boolean;
  onGrant: (item: GrantItem) => void;
  onRemove: (item: GrantItem) => void;
}) {
  return (
    <section className="grid min-w-0 gap-2">
      <h4 className="font-medium">Organization permissions</h4>
      <p className="text-muted-foreground text-xs">
        These rules apply until removed. Granting a rule does not confirm the pairing. Restrictions always
        take priority.
      </p>
      <ul className="grid gap-2">
        {pair.permissions.map((item) => {
          const key = `${item.subjectKind}-${item.permission}`;
          const subject = grantSubject(pair, item);
          const grant = delegationGrant(pair, item);
          return (
            <li
              data-testid={`delegation-rule-${key}`}
              className="grid min-w-0 gap-1 rounded-lg bg-muted/40 p-3 text-sm"
              key={key}
            >
              <p className="wrap-anywhere">
                {item.subjectKind === "user" ? "Member" : "Bot"} · <bdi>{subject.name}</bdi> ·{" "}
                <bdi>{permissionScope(pair)}</bdi>
              </p>
              <code className="wrap-anywhere text-xs">{item.permission}</code>
              <p>
                {states[item.state]}
                {item.ruleId ? " · Allow" : ""}
              </p>
              <details className="text-muted-foreground text-xs">
                <summary className="cursor-pointer py-1 max-lg:min-h-11">Permission details</summary>
                <p className="wrap-anywhere">Subject · {subject.id}</p>
                <p className="wrap-anywhere">{pair.unitId ? `Unit · ${pair.unitId}` : "Organization"}</p>
                {item.ruleId && <p className="wrap-anywhere">Allow rule · {item.ruleId}</p>}
              </details>
              {grant && (
                <Button
                  type="button"
                  variant="outline"
                  className="justify-self-start max-lg:min-h-11"
                  disabled={busy}
                  onClick={() => onGrant(item)}
                >
                  Grant permission
                </Button>
              )}
              {item.ruleId && item.permission !== "bot.manage" && (
                <Button
                  type="button"
                  variant="outline"
                  className="justify-self-start max-lg:min-h-11"
                  disabled={busy}
                  onClick={() => onRemove(item)}
                >
                  Remove permission
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
