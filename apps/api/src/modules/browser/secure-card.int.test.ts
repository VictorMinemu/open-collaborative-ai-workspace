import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { approvedAccount, heldFixture, privatePath, privateStack, proceed } from "./private-testing";

const setup = privateStack();
it("projects only the neutral sign-in to the card and refuses invented step, origin or mailbox choices", async () => {
  const l = setup(),
    { s } = l;
  const { operation, ask, socket, generation, link } = await heldFixture(l);
  try {
    const card = await s.sam.request("GET", `/api/v1/cards/${ask.messageId}`);
    expect(card.status).toBe(200);
    expect(card.body?.browserSignIn).toMatchObject({ status: "signing_in" });
    for (const value of [approvedAccount().alias, operation.profileId, link.leaseId, generation])
      expect(JSON.stringify(card.body).includes(value)).toBe(false);
    expect((await s.alex.request("GET", `/api/v1/cards/${ask.messageId}`)).status).toBe(404);
    const before = s.sandboxd.stats().calls.contextPrivate;
    expect(
      (await s.sam.request("POST", `${privatePath}/continue`, { ...operation, origin: "https://other.test" }))
        .status,
    ).toBe(400);
    expect((await s.sam.request("POST", `${privatePath}/mailboxes`, operation)).status).toBe(409);
    expect(
      (await s.sam.request("POST", `${privatePath}/factor`, { operation, answer: "00000000" })).status,
    ).toBe(409);
    expect(
      (
        await s.sam.request("POST", `${privatePath}/mail`, {
          operation,
          mailboxId: randomUUID(),
          binding: "0".repeat(64),
        })
      ).status,
    ).toBe(409);
    expect(s.sandboxd.stats().calls.contextPrivate).toBe(before);
    const renewed = await s.sam.request("POST", `${privatePath}/keep`, operation);
    expect(renewed.status).toBe(200);
    expect(renewed.body?.generation === generation).toBe(true);
    expect(Date.parse(String(renewed.body?.expiresAt)) - Date.now()).toBeLessThanOrEqual(120000);
    expect((await proceed(l, operation)).body).toEqual({ status: "ready" });
    expect((await s.sam.request("POST", `${privatePath}/cancel`, { ...link, generation })).status).toBe(200);
  } finally {
    socket.close();
  }
});
