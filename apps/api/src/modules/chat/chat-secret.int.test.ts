import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keysFixture, syntheticFinding } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";

const setup = keysFixture();
it("posts ordinary text but rejects a secret before a reply, mention or duplicate lookup", async () => {
  const { sam, eve, su } = setup();
  const { channels } = await ok(sam.request("GET", "/api/v1/channels"));
  const id = channels[0].id as string;
  const url = `/api/v1/conversations/${id}/messages`;
  const clientMessageId = randomUUID();
  const message = await ok(sam.request("POST", url, { body: "Sharing a note", clientMessageId }));
  const counts = async () =>
    (
      await su.query(
        `select
    (select count(*) from app.messages where conversation_id=$1) as messages,
    (select count(*) from app.stream_events where stream_id=$2) as events,
    (select count(*) from app.notifications where conversation_id=$1) as notifications`,
        [id, `conv:${id}`],
      )
    ).rows[0];
  const before = await counts();
  expect(before.messages).toBe("1");
  for (const extra of [{ threadRootId: message.id }, { clientMessageId }, {}]) {
    const rejected = await sam.request("POST", url, { body: `@sam ${syntheticFinding()}`, ...extra });
    expect(rejected.status).toBe(400);
    expect(rejected.body).toMatchObject({ error: { code: "secret_detected" } });
    expect(JSON.stringify(rejected.body).includes(syntheticFinding())).toBe(false);
  }
  const serialized = JSON.stringify({ note: `Reminder\n${syntheticFinding()}` });
  const blocked = await sam.request("POST", url, { body: serialized });
  expect(blocked.status).toBe(400);
  expect(blocked.body).toMatchObject({ error: { code: "secret_detected" } });
  expect(JSON.stringify(blocked.body).includes(syntheticFinding())).toBe(false);
  expect((await eve.request("POST", url, { body: syntheticFinding() })).status).toBe(404);
  expect(await counts()).toEqual(before);
});
