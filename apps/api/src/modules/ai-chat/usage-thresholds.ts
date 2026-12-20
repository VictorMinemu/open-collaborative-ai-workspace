import { type Tx, tenantOf, usageBands } from "@ocw/db";
import type { NoticeWriter } from "../../lib/notices";
import { asRequester } from "./requester";

export type Budget = typeof usageBands.$inferSelect.budget;
export type Band = 80 | 95;
export type BudgetState = {
  state: "disabled" | "no_budget" | "exhausted" | "unmeasured" | "active";
  band: Band | null;
};

export function budgetState(used: number | null, limit: number | null, enabled: boolean): BudgetState {
  if (!enabled) return { state: "disabled", band: null };
  if (limit === null) return { state: "no_budget", band: null };
  if (limit === 0) return { state: "exhausted", band: null };
  if (used === null || ![used, limit].every((n) => Number.isSafeInteger(n) && n >= 0))
    return { state: "unmeasured", band: null };
  const ratio = BigInt(used) * 100n;
  const cap = BigInt(limit);
  return {
    state: used >= limit ? "exhausted" : "active",
    band: ratio >= 95n * cap ? 95 : ratio >= 80n * cap ? 80 : null,
  };
}

type Crossing = {
  userId: string;
  policyDay: string;
  budget: Budget;
  limit: number | null;
  used: number | null;
  enabled: boolean;
  private?: boolean | undefined;
  notices?: NoticeWriter | undefined;
};
/** The caller has just incremented this actual payer's counter in the same transaction.
 * A shared-chat queue runs without a viewer, so use the existing limited requester lens only for the bands.
 */
export async function recordBudgetCrossings(tx: Tx, input: Crossing) {
  const { band } = budgetState(input.used, input.limit, input.enabled);
  if (!band) return;
  const { organizationId } = tenantOf(tx);
  const { userId, policyDay, budget } = input;
  const rows = await asRequester(tx, userId, () =>
    tx
      .insert(usageBands)
      .values(
        (band === 95 ? [80, 95] : [80]).map((level) => ({
          organizationId,
          ownerUserId: userId,
          policyDay,
          budget,
          band: level,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: usageBands.id, band: usageBands.band }),
  );
  const highest = rows.sort((a, b) => b.band - a.band)[0];
  if (!highest || input.private || !input.notices) return;
  const label =
    budget === "org_key.cost"
      ? "organization model spend"
      : budget === "org_key.requests"
        ? "organization model requests"
        : "subscription requests";
  await input.notices.write(tx, {
    userId,
    kind: "usage.budget",
    title: "Check today's usage",
    body: `At least ${highest.band}% of today's budget used · ${label} · ${policyDay} UTC`,
    link: { kind: "usage" },
    sourceRef: { type: "usage_band", id: highest.id },
    dedupeKey: `usage:${budget}:${policyDay}:${highest.band}`,
  });
}
