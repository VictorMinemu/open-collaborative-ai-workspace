import { randomUUID } from "node:crypto";
import { KEY_IMPORT_LIMITS as cap, type KeyImportPreview } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ActiveKeyImport } from "@/lib/key-import";
import { ImportInstructions, ImportRows } from "./import-dialog";

const p: KeyImportPreview = {
  receiptId: randomUUID(),
  expiresAt: new Date(Date.now() + 300000).toISOString(),
  profileExpiresAt: new Date(Date.now() + 3600000).toISOString(),
  rows: [
    { id: randomUUID(), ordinal: 1, origin: "https://portal.example" },
    { id: randomUUID(), ordinal: 2, origin: "https://portal.example" },
    { ordinal: 3, reason: "origin" },
    { ordinal: 4, reason: "factor" },
  ],
};
afterEach(() => vi.unstubAllGlobals());
it("explains exposure and limits before choosing one file, and labels eligible duplicate origins by ordinal", () => {
  const limits = renderToStaticMarkup(<ImportInstructions />);
  expect(limits).toContain("Exports may contain unencrypted passwords");
  expect(limits).toMatch(/2 MiB/);
  expect(limits).toContain("500");
  const rows = renderToStaticMarkup(<ImportRows preview={p} selected={[]} onChange={() => {}} />);
  expect(rows.match(/portal.example/g)).toHaveLength(2);
  expect(rows).toContain("1.");
  expect(rows).toContain("2.");
  expect(rows).toContain("HTTPS");
  expect(rows).toContain("factor");
  expect(rows).not.toContain("checked=");
  expect(rows).toMatch(/overflow-y-auto/);
  expect(rows).not.toContain(p.receiptId);
});
it("keeps a long selected HTTPS origin and its port visible in the scrollable choices at narrow sizes", () => {
  const origin = "https://purchasing.department.finance.workspace.portal.example.test:8443";
  const id = randomUUID();
  const html = renderToStaticMarkup(
    <ImportRows preview={{ ...p, rows: [{ id, ordinal: 1, origin }] }} selected={[id]} onChange={() => {}} />,
  );
  expect(html).toContain(origin);
  expect(html).toContain("1 of 1 eligible entry selected");
  expect(html).toContain("min-w-0 break-all");
  expect(html).toContain("min-h-11");
  expect(html).not.toMatch(/truncate|ellipsis/);
});
it("sends one unnamed Blob outside all caches and discards the receipt on cancellation", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json(p))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", send);
  const job = new ActiveKeyImport();
  for (const n of [0, cap.inputBytes + 1])
    await expect(job.preview(new File([new Uint8Array(n)], "private.json"))).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  const result = await job.preview(new File(["synthetic"], "private.json"));
  expect(result).toEqual(p);
  expect(send.mock.calls[0]?.[1]).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" });
  expect(send.mock.calls[0]?.[1].body).toBeInstanceOf(Blob);
  expect(send.mock.calls[0]?.[1].body).not.toHaveProperty("name");
  expect(JSON.stringify(send.mock.calls)).not.toContain("private.json");
  job.cancel();
  job.cancel();
  expect(send.mock.calls[1]?.[1].method).toBe("DELETE");
  expect(send).toHaveBeenCalledTimes(2);
  await expect(job.selection([])).rejects.toThrow();
});
it("drops malformed previews and refuses extraneous source text", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ...p, rows: [{ ...p.rows[0], notes: "hidden" }] }));
  vi.stubGlobal("fetch", send);
  const job = new ActiveKeyImport();
  await expect(job.preview(new File(["sample"], "hidden.json"))).rejects.toThrow();
  await expect(job.selection([randomUUID()])).rejects.toThrow();
});

it("distinguishes eligible entries from the per-import selection limit", () => {
  const first = p.rows[0];
  if (!first || !("id" in first)) throw Error("Missing test choice");
  const selected = renderToStaticMarkup(<ImportRows preview={p} selected={[first.id]} onChange={() => {}} />);
  expect(selected).toContain("1 of 2 eligible entries selected");
  expect(selected).not.toContain("of 100 selected");
  const large = {
    ...p,
    rows: Array.from({ length: 110 }, (_, i) => ({ ...first, ordinal: i + 1, id: randomUUID() })),
  };
  const full = renderToStaticMarkup(<ImportRows preview={large} selected={[]} onChange={() => {}} />);
  expect(full).toContain("0 of 110 eligible entries selected");
  expect(full).toContain("Limit 100");
});
