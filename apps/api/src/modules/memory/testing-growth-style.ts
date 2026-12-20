import { growthContext } from "../../testing-growth-review";
import type { GrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { dispatchGrowth } from "../memory-growth/dispatch";
import { reviewRecipe } from "../memory-growth/review-request";
import { applyStyleReview } from "../memory-growth/style";
export const profileText =
  "  Spaces.\r\n\r\n## Goals\r\nIncoming orders.\r\n\r\n## How to talk to you\r\nUse prose.\r\n\r\n## Custom notes\r\n  Final line.   ";
export async function suggestStyle(s: GrowthWorld, withBase = false) {
  const { deps, enroll, night, asOwner } = growthContext(s);
  if (withBase)
    await asOwner((tx) =>
      deps.memory.writeFile(
        tx,
        { kind: "user", userId: s.anaId },
        { op: "create", scopeId: s.ids.anaScope, path: "PROFILE.md", content: profileText },
      ),
    );
  await enroll({ memory: false, style: true });
  const messageId = await s.post("I like short sentences and simple summaries.");
  await s.post("Generated words", { fields: { learningInput: { kind: "excluded" } } });
  await ok(
    s.mia.request("POST", `/api/v1/conversations/${s.conv.ventas}/messages`, {
      body: "A peer's writing",
      learningInput: { kind: "typed" },
    }),
  );
  const run = await night();
  const reply = await dispatchGrowth(deps, run, reviewRecipe("style"));
  if (!reply.ok) throw Error(reply.reason);
  const staged = await applyStyleReview(deps, run, reply);
  if (!staged.ok) throw Error(staged.reason);
  const { approvalId, cardMessageId } = staged;
  const provider = deps.core.chatAgent.cardViews().get("profile")!;
  const peek = async (userId = s.anaId) =>
    deps.core.db.withTenant({ organizationId: s.orgA, userId }, async (tx) =>
      (await provider.viewsOf(tx, [cardMessageId], userId)).get(cardMessageId),
    );
  const route = `/api/v1/memory/profile-proposals/${approvalId}/save`;
  const save = (content?: string) =>
    s.ana.request("POST", route, {
      baseVersion: withBase ? 1 : null,
      ...(content === undefined ? {} : { content }),
    });
  const read = () => s.ana.request("GET", `/api/v1/memory/scopes/${s.ids.anaScope}/file?path=PROFILE.md`);
  return { run, peek, save, read, approvalId, messageId, cardMessageId, route };
}
