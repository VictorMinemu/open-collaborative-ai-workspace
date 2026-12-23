import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import {
  privateTransferSource,
  reviewTransfer,
  sourceOf,
  transferApi,
  transferChoices,
} from "../../testing-transfers";

const get = keysFixture();
it("ignores a chat's name, emoji and activity between preview and confirm, never its content or entitlement", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  // The first post names the DM in the background (ADR-0113); settle that before the reviews below.
  await expect
    .poll(
      async () =>
        (await f.su.query("select title_source from app.agent_chats where conversation_id=$1", [s.dmId]))
          .rows[0]?.title_source,
      { timeout: 30000 },
    )
    .not.toBe("pending");
  const [first] = (await transferChoices(f, s.source)).excerpts;
  if (!first) throw new Error("No excerpt");
  const draft = { ...s.draft(), text: first.text, excerpts: [{ id: first.id, revision: first.revision }] };
  const confirm = (body: unknown) => f.sam.request("POST", `${transferApi}/confirm`, body);
  const chatRow = (set: string) =>
    f.su.query(`update app.agent_chats set ${set} where conversation_id=$1`, [s.dmId]);

  // The titler, a rename, an emoji pick and the agent's reply rewrite only what the review never showed.
  const renamed = await reviewTransfer(f, draft);
  await chatRow("title='Friday milestone',title_source='user',emoji='rocket',last_activity_at=now()");
  await ok(confirm(renamed.confirm));

  // The same for an AI chat source: its automatic title and each generation's bookkeeping.
  const ai = await ok(f.sam.request("POST", "/api/v1/ai-chats/drafts", {}), 201);
  const aiReview = await reviewTransfer(f, { ...s.draft(), source: sourceOf(ai.id) });
  await f.su.query("update app.conversations set name='Stock totals' where id=$1", [ai.id]);
  await f.su.query(
    `update app.ai_chats set title_source='auto',last_activity_at=now(),updated_at=now(),
 last_model='{"backend":"org_key","provider":"openai","modelId":"gpt-6-mini"}'::jsonb where conversation_id=$1`,
    [ai.id],
  );
  await ok(confirm(aiReview.confirm));

  // A change to the source's entitlement still needs a new review.
  const tainted = await reviewTransfer(f, draft);
  await chatRow("tainted=true");
  expect((await confirm(tainted.confirm)).status).toBe(409);
  await chatRow("tainted=false");

  // So does an edit of a selected message.
  const edited = await reviewTransfer(f, draft);
  await f.su.query("update app.messages set body='Changed prose',edited_at=now() where id=$1", [s.id]);
  expect((await confirm(edited.confirm)).status).toBe(409);
}, 120000);
