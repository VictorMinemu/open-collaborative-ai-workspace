import { expect, it } from "vitest";
import { useChannel } from "../../testing-keys-channel";

const fixture = useChannel();
it("returns a fixed refusal without identifiers, including after a denial or revocation", async () => {
  const x = await fixture.start();
  for (const attempt of [await x.call(), await x.call()]) {
    expect(attempt.code).toBe("key_use_pending");
    expect(attempt.body.error?.details).toBeUndefined();
    expect(JSON.stringify(attempt.body)).not.toContain(x.body.handle);
  }
  const r = await x.request();
  expect(
    (
      await x.f.sam.request("POST", `/api/v1/keychain/uses/${r.id}/decision`, {
        decision: "decline",
        actionHash: r.actionHash,
      })
    ).status,
  ).toBe(200);
  expect((await x.call()).code).toBe("key_use_declined");
  const y = await fixture.start();
  await y.call();
  const q = await y.authorize();
  const grant = (await y.get()).allowed.find((r) => r.id === q.id);
  expect(
    (await y.f.sam.request("POST", `/api/v1/keychain/uses/grants/${grant?.grantId}/revoke`, {})).status,
  ).toBe(200);
  expect((await y.call({ eventId: (await y.state())?.continuation_id })).code).toBe("key_use_unavailable");
  expect(fixture.hits()).toBe(0);
});
it("a lost write acknowledgement is unknown and does not cause another write", async () => {
  const x = await fixture.start("/lost");
  const body = { method: "POST", body: "synthetic" };
  expect((await x.call(body)).code).toBe("key_use_pending");
  await x.authorize();
  const eventId = (await x.state())?.continuation_id;
  expect((await x.call({ ...body, eventId })).code).toBe("key_use_unknown");
  expect((await x.call({ ...body, eventId })).code).toBe("key_use_unknown");
  expect((await x.get()).history[0]?.result).toBe("unknown");
  expect(fixture.hits()).toBe(1);
});
