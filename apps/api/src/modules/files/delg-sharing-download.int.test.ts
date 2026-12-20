import { SharedFile } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { WEB_ORIGIN } from "../../testing";
import { incomingApi, makeNote, sendShare, shareApi, shareFile, sharingFixture } from "../../testing-sharing";
import { ok } from "../../testing-tool-approvals";

const get = sharingFixture();
it("serves bounded authorized bytes with no reusable location and discards an in-flight range after revocation", async () => {
  const f = get(),
    store = f.stack.built.storage;
  if (!store?.readRange) throw new Error("Expected local Garage");
  const value = "first line\nsecond line\n";
  const file = await makeNote(f.sam, "Data.txt", "Hidden/", value);
  const grant = await sendShare(f.sam, shareFile(file, { kind: "person", id: f.alexId }));
  const { ref } = SharedFile.parse((await ok(f.alex.request("GET", incomingApi))).items[0]);
  const url = `${f.stack.baseUrl}${incomingApi}/${ref.itemId}/download?version=1&generation=1`;
  const read = (range?: string, client = f.alex) =>
    fetch(url, {
      headers: { origin: WEB_ORIGIN, cookie: client.cookieHeader, ...(range ? { range } : {}) },
      redirect: "manual",
    });
  const signer = vi.spyOn(store, "presignGet");
  try {
    const full = await read();
    expect(full.status).toBe(200);
    expect(full.headers.get("cache-control")).toContain("no-store");
    expect(full.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(full.headers.has("location")).toBe(false);
    expect(full.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await full.text()).toBe(value);
    const part = await read("bytes=3-7");
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 3-7/${value.length}`);
    expect(await part.text()).toBe(value.slice(3, 8));
    expect(await (await read("bytes=-4")).text()).toBe(value.slice(-4));
    for (const malformed of ["bytes=100-", "bytes=2-1", "bytes=1-2,5-6", "bytes=-0"])
      expect((await read(malformed)).status).toBe(416);
    for (const client of [f.eve, f.victor]) expect((await read("bytes=3-7", client)).status).toBe(404);
    const original = store.readRange.bind(store);
    const range = vi.spyOn(store, "readRange").mockImplementationOnce(async (...args) => {
      const bytes = await original(...args);
      await ok(f.sam.request("POST", `${shareApi}/revoke`, grant));
      return bytes;
    });
    try {
      const denied = await read("bytes=0-9");
      expect(denied.status).toBe(404);
      expect(await denied.text()).not.toContain("first line");
      expect((await read()).status).toBe(404);
      expect((await read("bytes=3-7")).headers.has("content-range")).toBe(false);
      expect(range).toHaveBeenCalledTimes(1);
    } finally {
      range.mockRestore();
    }
    expect(signer).not.toHaveBeenCalled();
  } finally {
    signer.mockRestore();
  }
}, 120000);
