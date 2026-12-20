import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, realpath, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, FOLDER_LIMITS, type FolderGeneration, type FolderTransfer } from "@ocw/contracts";
import { expect, it, vi } from "vitest";
import { readPrivateImage, savePrivateImage } from "./capture.js";
import { sha256 } from "./native.js";
import { transferImage } from "./relay.js";

const bytes = Buffer.from("untrusted bounded bytes");
const generation: FolderGeneration = {
  phase: "preparation",
  organizationId: randomUUID(),
  ownerId: randomUUID(),
  folderId: randomUUID(),
  originDeviceId: randomUUID(),
  serviceDeviceId: randomUUID(),
  preparationId: randomUUID(),
  generation: 1,
};
const operationId = randomUUID();
async function setup(direction: FolderTransfer["direction"]) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ocw-relay-")));
  const transfer: FolderTransfer = {
    direction,
    purpose: "snapshot",
    revision: 2,
    objectId: randomUUID(),
    operationId,
    generation,
    sha256: sha256(bytes),
    manifestSha256: "a".repeat(64),
    bytes: bytes.length,
    expiresAt: new Date(Date.now() + 10000).toISOString(),
    claimId: randomUUID(),
  };
  const file = "sealed-" + generation.preparationId + ".image";
  if (direction === "upload") await savePrivateImage(dir, file, bytes);
  const request = vi.fn(async (_path: string, _input?: unknown) => ({ state: "ready", transfer }));
  const fetcher = vi.fn(
    async (_url: URL, _opts: RequestInit) =>
      new Response(bytes, {
        headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) },
      }),
  );
  const target = {
    operationId,
    generation,
    direction,
    purpose: transfer.purpose,
    revision: 2,
    dir,
    file,
    sha256: transfer.sha256,
    bytes: bytes.length,
    manifestSha256: transfer.manifestSha256,
  };
  const linkId = randomUUID();
  const config = {
    serverUrl: "https://workspace.example.test/ocw/",
    jwt: async () => "synthetic",
    linkId,
    current: () => true,
    request,
    fetcher,
  };
  return { dir, file, transfer, target, config, fetcher, request, linkId };
}

it("reclaims an interrupted download from the fixed workspace route and verifies before landing", async () => {
  const f = await setup("download");
  const second = { ...f.transfer, claimId: randomUUID() };
  f.request
    .mockResolvedValueOnce({ state: "ready", transfer: f.transfer })
    .mockResolvedValueOnce({ state: "ready", transfer: second })
    .mockResolvedValueOnce({ state: "busy", transfer: second })
    .mockResolvedValue({ state: "complete", transfer: second });
  f.fetcher.mockResolvedValueOnce(
    new Response(bytes.subarray(0, 5), {
      headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) },
    }),
  );
  const landed = await transferImage(f.config, f.target);
  expect(landed.claimId).toBe(second.claimId);
  expect(f.request.mock.calls.slice(2).map((x) => x[1])).toEqual([{ generation }, { generation }]);
  expect(f.request.mock.calls[1]?.[1]).toEqual({ generation, previous: f.transfer.claimId });
  for (const [url, options] of f.fetcher.mock.calls) {
    expect(url.href).toBe(
      "https://workspace.example.test/ocw/api/v1/runtime/local-folders/transfers/" + operationId,
    );
    expect(options).toMatchObject({
      redirect: "error",
      credentials: "omit",
      method: "GET",
      headers: { "x-ocw-folder-link": f.linkId },
    });
  }
  expect(f.fetcher.mock.calls[1]?.[1].headers).toMatchObject({
    "x-ocw-folder-digest": sha256(canonicalJson(second)),
  });
  expect(await readPrivateImage(f.dir, f.file)).toEqual(bytes);
  expect(await readdir(f.dir)).toEqual([f.file]);
});
it("recovers a lost success reply while preserving the immutable sender copy", async () => {
  const f = await setup("upload");
  f.fetcher.mockRejectedValueOnce(new TypeError("lost response"));
  f.request
    .mockResolvedValueOnce({ state: "ready", transfer: f.transfer })
    .mockResolvedValueOnce({ state: "complete", transfer: f.transfer });
  expect((await transferImage(f.config, f.target)).sha256).toBe(f.transfer.sha256);
  expect(f.fetcher).toHaveBeenCalledTimes(1);
  expect(f.fetcher.mock.calls[0]?.[1]).toMatchObject({
    method: "PUT",
    redirect: "error",
    body: new Uint8Array(bytes),
  });
  expect(await readPrivateImage(f.dir, f.file)).toEqual(bytes);
});
it("refuses redirects, changed generations, changed bytes, expired claims and unsafe workspace origins", async () => {
  for (const bad of ["redirect", "generation", "changed", "expired", "origin", "shape", "offline"]) {
    const f = await setup("download");
    if (bad === "redirect") f.fetcher.mockResolvedValue(Response.redirect("https://other.example.test"));
    if (bad === "generation") f.transfer.generation = { ...generation, generation: 3 };
    if (bad === "expired") f.transfer.expiresAt = new Date(Date.now() - 1).toISOString();
    if (bad === "changed")
      f.fetcher.mockResolvedValue(
        new Response(Buffer.alloc(bytes.length), {
          headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) },
        }),
      );
    if (bad === "origin") f.config.serverUrl = "http://other.example.test";
    if (bad === "shape") Object.assign(f.transfer, { url: "https://other.example.test" });
    if (bad === "offline") f.config.current = () => false;
    await expect(transferImage(f.config, f.target)).rejects.toThrow();
    expect(f.fetcher.mock.calls.length).toBeLessThanOrEqual(3);
    if (bad !== "changed" && bad !== "redirect") expect(f.fetcher).not.toHaveBeenCalled();
    expect(await readdir(f.dir)).toEqual([]);
  }
});
it("enforces a local disk budget before fetching and cuts a stalled response", async () => {
  const full = await setup("download");
  const spacer = join(full.dir, "space");
  await writeFile(spacer, "");
  await truncate(spacer, FOLDER_LIMITS.capacity);
  await expect(transferImage(full.config, full.target)).rejects.toMatchObject({ code: "limit" });
  expect(full.fetcher).not.toHaveBeenCalled();
  const slow = await setup("download");
  slow.fetcher.mockImplementation(
    async (_url, opts) =>
      new Promise<Response>((_resolve, reject) =>
        opts.signal?.addEventListener("abort", () => reject(Error("deadline")), { once: true }),
      ),
  );
  await expect(transferImage({ ...slow.config, deadlineMs: 20 }, slow.target)).rejects.toThrow();
  expect(await readdir(slow.dir)).toEqual([]);
});

it("keeps the confirmed review revision across every download settlement poll", async () => {
  const f = await setup("download");
  const scope = { purpose: "result" as const, reviewRevision: 3 };
  const transfer = { ...f.transfer, ...scope };
  f.request
    .mockResolvedValueOnce({ state: "ready", transfer })
    .mockResolvedValueOnce({ state: "busy", transfer })
    .mockResolvedValue({ state: "complete", transfer });
  expect(await transferImage(f.config, { ...f.target, ...scope })).toEqual(transfer);
  expect(f.request.mock.calls.map(([, body]) => body)).toEqual(
    Array(3).fill({ generation, reviewRevision: 3 }),
  );
  expect(await readPrivateImage(f.dir, f.file)).toEqual(bytes);
});
