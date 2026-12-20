import { randomBytes } from "node:crypto";
import { canonicalJson, checkedAppRow, type MiniAppPublicAction } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { type MiniApps, unavailable } from "./context";
import { appHash } from "./mini-app-version";
import { type PublicPayload, publicAudit } from "./public-storage";

export async function issuePublicAttempt(tx: Tx, link: PublicPayload) {
  if (link.projection.mode !== "submit") throw unavailable();
  const attempt = randomBytes(32).toString("base64url");
  const key = appHash("submit-attempt", attempt);
  const { rows } = await tx.execute<{ ok: boolean }>(sql`
    select app.begin_mini_app_attempt(${link.appId}::uuid,${link.linkId}::uuid,${link.digest},
       ${link.generation},${link.hash},${key}) as ok
  `);
  if (!rows[0]?.ok) throw unavailable();
  return attempt;
}

type Send = Extract<MiniAppPublicAction, { op: "submit" }>;
export function submissionTicket(action: Send) {
  return appHash("submit-attempt", action.attempt);
}

/** A sender never gets an ID, count, previous body or retry indicator. Only the
 * winning insertion creates a write audit, in the same transaction as the receipt. */
export async function submitPublicMiniApp(
  tx: Tx,
  ctx: MiniApps,
  link: PublicPayload,
  action: Send,
  write: boolean,
) {
  const { projection } = link;
  if (projection.mode !== "submit") throw unavailable();
  const values = checkedAppRow(
    {
      id: link.collectionId,
      alias: "public",
      label: projection.destination,
      fields: projection.fields,
      mode: "shared",
      operations: ["create"],
      source: { kind: "submissions" },
    },
    action.values,
  );
  if (!values) throw unavailable();
  const { rows } = await tx.execute<{ result: string | null }>(sql`
    select app.submit_mini_app_form(${link.appId}::uuid,${link.linkId}::uuid,${link.digest},
       ${link.generation},${link.hash},${submissionTicket(action)},${canonicalJson(values)},${write}) as result
  `);
  const outcome = rows[0]?.result;
  if (outcome === "ready" && !write) return null;
  if (outcome === "inserted" && write) await publicAudit(tx, ctx, link, "submitted");
  else if (outcome !== "received") throw unavailable();
  return { submitted: true as const };
}
