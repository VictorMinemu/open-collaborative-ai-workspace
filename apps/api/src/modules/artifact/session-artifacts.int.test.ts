import { randomUUID } from "node:crypto";
import { SessionArtifactClaim, SessionArtifactCompletion } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { completionFixture } from "../../testing-artifacts";

let fixture: Awaited<ReturnType<typeof completionFixture>>;
beforeAll(async () => {
  fixture = await completionFixture();
}, 180000);
afterEach(async () => {
  await fixture?.release();
});
afterAll(async () => {
  await fixture?.f.close();
});

it("returns the same bounded receipt on both replicas without making the file visible", async () => {
  const entry = await fixture.begin();
  await entry.put();
  const before = await fixture.inspect(entry.id);
  const r = await entry.complete();
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  const receipt = SessionArtifactCompletion.parse(await r.json());
  expect(receipt.transferId).toBe(entry.id);
  expect(receipt.attemptId).toBe(entry.attemptId);
  expect(await fixture.inspect(entry.id)).toMatchObject({
    candidate_id: before.candidate_id,
    verification: "verified",
    receipt_id: receipt.receiptId,
    ack: "pending",
    status: "pending",
    active: 0,
    items: 0,
    objects: 2,
  });
  await entry.put(Buffer.alloc(entry.body.manifest.sizeBytes, 65));
  const again = await entry.complete(true);
  expect(again.status).toBe(200);
  expect(await again.json()).toStrictEqual(receipt);
  expect(SessionArtifactClaim.parse(await (await entry.claim()).json())).toMatchObject({
    state: "verified",
    receiptId: receipt.receiptId,
  });
});

it("binds completion to the declaration and to its original server-side destination", async () => {
  const e = await fixture.begin();
  await e.put();
  const before = await fixture.inspect(e.id);
  const { manifest } = e.body;
  for (const mutation of [
    { attemptId: randomUUID() },
    { manifest: { ...manifest, sha256: "b".repeat(64) } },
    { manifest: { ...manifest, contentType: "text/plain" } },
  ]) {
    expect((await fixture.post(e.id, "complete", { ...e.body, ...mutation })).status).toBe(404);
  }
  expect((await fixture.post(e.id, "complete", { ...e.body, candidateId: randomUUID() })).status).toBe(400);
  expect(await fixture.inspect(e.id)).toStrictEqual(before);
  expect((await e.complete()).status).toBe(200);
});

it.each(["replacement", "different key", "truncated", "extra bytes"])(
  "refuses %s even with a valid staging instruction",
  async (kind) => {
    const e = await fixture.begin();
    await e.put();
    const key = `session-artifacts/staging/${e.stagingId}`;
    const raw = fixture.f.storage!.objects();
    if (kind === "truncated" || kind === "extra bytes") {
      const bytes = Buffer.from(await raw.rangeGet(key, 128));
      await raw.put(
        key,
        kind === "truncated" ? bytes.subarray(1) : Buffer.concat([bytes, Buffer.of(0)]),
        "application/octet-stream",
      );
    } else {
      if (kind === "replacement") await e.put(Buffer.alloc(e.body.manifest.sizeBytes, 65));
      else await e.put(undefined, true);
    }
    expect((await e.complete()).status).toBe(404);
    expect((await e.complete(true)).status).toBe(404);
    expect(await fixture.inspect(e.id)).toMatchObject({
      status: "failed",
      verification: "failed",
      failure: "verification_failed",
      active: 0,
      items: 0,
      receipt_id: null,
      objects: 2,
    });
  },
);

it.each([
  ["invalid text", Buffer.from([0xff, 0xff, 0xff])],
  ["embedded markup", Buffer.from("# Report\n<em>Unapproved</em>")],
  ["other file format", Buffer.from("GIF89a\0\0\0\0")],
] as const)(
  "inspects the private copy independently when the device claimed checks passed for %s",
  async (_, bytes) => {
    const e = await fixture.begin(bytes);
    await e.put();
    expect((await e.complete()).status).toBe(404);
    expect(await fixture.inspect(e.id)).toMatchObject({
      status: "failed",
      receipt_id: null,
      active: 0,
      items: 0,
    });
  },
);
