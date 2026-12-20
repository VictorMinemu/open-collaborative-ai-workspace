import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sendDirectText } from "./outgoing";
import { fakePackage } from "./testing";

it("submits plain text exactly once to the bound direct peer and never expands a link", async () => {
  const { peer } = fakePackage();
  const permit = {
    linkId: randomUUID(),
    epoch: 3,
    peer: "10001@s.whatsapp.net",
    providerId: "F".repeat(32),
    outboxId: randomUUID(),
    attemptId: randomUUID(),
    text: "test",
    expiresAt: Date.now() + 2000,
    digest: "f".repeat(64),
  };
  const send = vi.spyOn(peer, "sendMessage"),
    consume = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  for (const patch of [
    { linkId: randomUUID() },
    { epoch: 2 },
    { expiresAt: Date.now() - 1 },
    { peer: "10@g.us" },
    { peer: "10000@s.whatsapp.net" },
    { peer: "status@broadcast" },
    { media: true },
    { text: "x".repeat(4097) },
  ]) {
    expect(await sendDirectText(peer, permit, { ...permit, ...patch }, consume)).toBe("refused");
  }
  expect(consume).not.toHaveBeenCalled();
  expect(await sendDirectText(peer, permit, permit, consume)).toBe("submitted");
  expect(await sendDirectText(peer, permit, permit, consume)).toBe("refused");
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(
    permit.peer,
    { text: permit.text, linkPreview: null },
    { messageId: permit.providerId },
  );
  send.mockRejectedValueOnce(new Error());
  expect(await sendDirectText(peer, permit, permit, () => true)).toBe("unknown");
});
