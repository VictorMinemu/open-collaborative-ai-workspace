import { MiniAppPublicAction, MiniAppPublicResponse } from "@ocw/contracts";
import { lockApp } from "./access";
import { type MiniApps, unavailable } from "./context";
import { lockIssuance } from "./invalidations";
import { type PublicClient, reservePublicLink, reservePublicSubmission } from "./public-limits";
import { publicHandleHash } from "./public-links";
import { publicAudit, publicPayload } from "./public-storage";
import { issuePublicAttempt, submissionTicket, submitPublicMiniApp } from "./submissions";

/** Every operation, including polls and retries, re-enters through the same locked lookup.
 * Never pass the submitted handle as SQL, audit metadata or an error argument. */
export async function resolvePublicMiniApp(
  ctx: MiniApps,
  input: unknown,
  client: PublicClient,
): Promise<MiniAppPublicResponse> {
  try {
    const action = MiniAppPublicAction.parse(input);
    const { db } = ctx.core;
    const digest = publicHandleHash(action.handle);
    const routing = await db.lookups.miniAppByDigest(digest);
    if (!routing) throw unavailable();
    await reservePublicLink(ctx, routing.linkId);
    const run = (write: boolean) =>
      db.withTenant({ organizationId: routing.organizationId }, async (tx) => {
        await lockIssuance(tx);
        await lockApp(tx, routing.appId);
        const live = await publicPayload(tx, ctx, routing, digest);
        if (action.op === "check") return { active: true as const };
        if (action.op === "submit") return submitPublicMiniApp(tx, ctx, live, action, write);
        const { approvedAt, projection } = live;
        const extra = projection.mode === "submit" ? { attempt: await issuePublicAttempt(tx, live) } : {};
        await publicAudit(tx, ctx, live, "opened");
        return MiniAppPublicResponse.parse({ approvedAt, projection, ...extra });
      });
    const first = await run(false);
    if (first) return first;
    if (action.op !== "submit") throw unavailable();
    // No Redis request while the app, installation or attempt is locked. After
    // admission recheck the same ticket and live authority in a fresh transaction.
    await reservePublicSubmission(ctx, client, routing.linkId, submissionTicket(action));
    const receipt = await run(true);
    if (!receipt) throw unavailable();
    return receipt;
  } catch {
    throw unavailable();
  }
}
