import { randomUUID } from "node:crypto";
import { KEY_IMPORT_SELECTION, type KeyImportPreview } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { ActiveKeyImport } from "@/lib/key-import";
import { reviewImport } from "./import-confirm";

const id = randomUUID(),
  another = randomUUID();
async function ready() {
  const p: KeyImportPreview = {
    receiptId: randomUUID(),
    expiresAt: new Date(Date.now() + 300000).toISOString(),
    profileExpiresAt: new Date(Date.now() + 3600000).toISOString(),
    rows: [
      { id, ordinal: 1, origin: "https://a.example" },
      { id: another, ordinal: 2, origin: "https://b.example" },
      { ordinal: 3, reason: "incomplete" },
    ],
  };
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json(p))
    .mockResolvedValueOnce(Response.json({ created: 1, skipped: 2 }));
  vi.stubGlobal("fetch", send);
  const job = new ActiveKeyImport();
  await job.preview(new File(["synthetic"], "unshown.json"));
  return { job, send };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("freezes an explicit selection, lists the private destination, resubmits the same bytes just once and clears them", async () => {
  const { job, send } = await ready();
  for (const selected of [[], [randomUUID()], [id, id]])
    await expect(job.selection(selected)).rejects.toThrow();
  const selected = [id];
  const done = vi.fn();
  const change = await reviewImport(job, selected, done, () => {});
  selected[0] = another;
  expect(change.action.purpose).toBe("key.import");
  expect(change.summary).toContain("1");
  expect(change.summary).toContain("Personal");
  expect(change.summary).toContain("expire");
  expect(change.summary).toMatch(/no automatic access/i);
  const signal = new AbortController().signal;
  const apply = () => change.apply("proof", signal);
  const results = await Promise.allSettled([apply(), apply()]);
  expect(results.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(done).toHaveBeenCalledWith({ created: 1, skipped: 2 });
  expect(send).toHaveBeenCalledTimes(2);
  const sent = send.mock.calls[1]?.[1];
  expect(sent.body).toBe(send.mock.calls[0]?.[1].body);
  expect(sent.headers[KEY_IMPORT_SELECTION]).toBe(id);
  expect(JSON.stringify(sent.headers)).not.toContain("unshown");
  await expect(apply()).rejects.toThrow();
  await expect(job.selection([id])).rejects.toThrow();
});
it("invalidates a prepared change on cancellation, expired receipt or session loss", async () => {
  for (const reason of ["cancel", "expired", "aborted"]) {
    const { job, send } = await ready();
    const controller = new AbortController();
    const change = await reviewImport(
      job,
      [id],
      () => {},
      () => {},
    );
    if (reason === "expired") vi.setSystemTime(Date.now() + 300001);
    if (reason === "cancel") job.cancel();
    if (reason === "aborted") controller.abort();
    await expect(change.apply("proof", controller.signal)).rejects.toThrow();
    expect(send.mock.calls.some(([url]) => String(url).endsWith("/confirm"))).toBe(false);
    await expect(job.selection([id])).rejects.toThrow();
    vi.useRealTimers();
  }
});
