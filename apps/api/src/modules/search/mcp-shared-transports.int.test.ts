import { randomUUID } from "node:crypto";
import {
  OcwMcpCall,
  type OcwMcpResponse,
  SearchFilesResult,
  SharedFileList,
  WorkspaceMcpResultFrame,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { toolsFixture } from "../../testing-mcp-tools";
import { incomingApi, makeNote, sendShare, sendUpload, shareApi, shareFile } from "../../testing-sharing";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { ok } from "../../testing-tool-approvals";
import { mcpFixture } from "../../testing-workspace-mcp";
import { fileVersion } from "../files";
import { handleSearchDocument } from "./document-jobs";
import { handleSharedIndex } from "./shared-index";

const env: Record<string, string> = {};
let storageServer: TestStorage;
beforeAll(async () => {
  storageServer = await startTestStorage();
  Object.assign(env, storageServer.env);
});
afterAll(async () => {
  await storageServer?.stop();
});

const allowedText = "Lab inventory for the telescope.";
const sharedText = "Inventory of lithograph prints.";
let personal: Awaited<ReturnType<typeof makeNote>>;
let attachmentId: string;
const external = toolsFixture({
  env,
  async prepare(f, channel) {
    personal = await makeNote(f.victor, "Prints.txt", "", sharedText);
    ({ attachmentId } = await sendUpload(f.victor, channel, "Lab inventory.txt", allowedText));
    // The administrator's ceiling includes their private source. A recipient
    // must not inherit the underlying Saved target even as a human editor.
    return [
      { kind: "saved", id: personal.id },
      { kind: "attachment", id: attachmentId },
    ];
  },
});
const paired = mcpFixture(() => external().f);

it("keeps received files out of both MCP transports before and after revocation while authorized files remain available", async () => {
  const { f, grant, channel, read, policy, scopeId, noteId, prepare, consent } = external();
  const { core, storage } = f.stack.built;
  const { owner, open, device } = paired();
  await ok(
    f.victor.request("POST", `/api/v1/channels/${channel}/members`, { kind: "user", id: owner.userId }),
  );
  const share = await sendShare(f.victor, shareFile(personal, { kind: "person", id: f.samId }, "editor"));
  const incoming = SharedFileList.parse(await ok(f.sam.request("GET", incomingApi)));
  const item = incoming.items.find((row) => row.name === personal.name);
  if (!item) throw new Error("Expected a received file");
  expect(item.role).toBe("editor");
  const { itemId, generation, version } = item.ref;
  const organizationId = f.orgA;
  await handleSearchDocument(core, storage, {
    organizationId,
    kind: "attachment",
    id: attachmentId,
    sourceVersion: 1,
  });
  await handleSearchDocument(core, storage, {
    organizationId,
    kind: "saved_file",
    id: personal.id,
    sourceVersion: personal.version,
  });
  await handleSharedIndex(core, storage, null, { organizationId, itemId, generation, version });
  const human = async () =>
    SearchFilesResult.parse(await ok(f.sam.request("GET", "/api/v1/search/files?q=lithograph")));
  expect(await human()).toMatchObject({ hits: [], sharedFiles: [{ ref: item.ref, name: personal.name }] });
  const visible = (await read()).clients.flatMap((c) => c.resources);
  expect(visible).toContainEqual({ kind: "attachment", id: attachmentId });
  expect(visible.some((r) => r.id === personal.id || r.id === itemId)).toBe(false);

  const pending = await prepare();
  const saved = { kind: "saved" as const, id: personal.id };
  expect(policy.resources).toContainEqual(saved);
  const forged = await consent({ ...pending, scopes: ["files:read"], resources: [saved] });
  expect(forged.status).toBe(409);
  expect((await read()).grants).toEqual([]);
  expect((await read()).pending).toMatchObject({ id: pending.pendingId, status: "verified" });

  const lease = await open();
  const local = async (name: "files" | "search", args: Record<string, unknown>) => {
    const requestId = randomUUID();
    device.send({ type: "workspace.mcp.call", ...lease, requestId, call: { name, arguments: args } });
    return WorkspaceMcpResultFrame.parse(
      await device.next((m) => m.type === "workspace.mcp.result" && m.requestId === requestId),
    ).response;
  };
  // A rejected choice leaves the member's pending verification intact.
  // The narrower confirmation still requires its own bound private action.
  const { sdk, call } = await grant(
    policy.resources.filter((r) => r.kind !== "saved"),
    policy.scopes,
    pending,
  );
  const both = async (name: "files" | "search", args: Record<string, unknown>): Promise<OcwMcpResponse> => {
    const fromDevice = await local(name, args);
    expect(await call(name, args)).toEqual(fromDevice);
    return fromDevice;
  };
  try {
    const listing = await both("files", { op: "list", source: "attachment", conversationId: channel });
    if (listing.status !== "ok" || listing.name !== "files" || listing.result.op !== "list")
      throw Error("Missing authorized list");
    const file = listing.result.items.find(
      (row) => row.ref.root === "attachment" && row.ref.attachmentId === attachmentId,
    );
    if (!file) throw Error("Missing authorized file");
    expect(await both("files", { op: "inspect", ref: file.ref, version: file.version })).toEqual({
      status: "ok",
      name: "files",
      result: { op: "inspect", file },
    });
    // The upload's declared MIME is untrusted. The sniffed generic binary
    // type permits inspection but never authorizes a raw MCP text read.
    expect(await both("files", { op: "read", ref: file.ref, version: file.version })).toEqual({
      status: "unavailable",
    });
    const notes = await both("files", { op: "list", source: "memory", scopeId });
    if (notes.status !== "ok" || notes.name !== "files" || notes.result.op !== "list")
      throw Error("Missing workspace scope");
    const note = notes.result.items.find((row) => row.ref.root === "memory" && row.ref.fileId === noteId);
    if (!note) throw Error("Missing workspace note");
    expect(await both("files", { op: "read", ref: note.ref, version: note.version })).toMatchObject({
      status: "ok",
      result: { text: "Synthetic account review" },
    });
    // The separate human locator is not a legal argument of either client.
    for (const op of ["inspect", "read"]) {
      expect(
        OcwMcpCall.safeParse({ name: "files", arguments: { op, ref: item.ref, version: file.version } })
          .success,
      ).toBe(false);
    }
    const check = async () => {
      expect(await both("search", { kind: "file", query: "inventory" })).toMatchObject({
        status: "ok",
        result: { items: [{ kind: "file", file }], cursor: null },
      });
      expect(await both("search", { kind: "file", query: "lithograph" })).toEqual({
        name: "search",
        status: "ok",
        result: { items: [], cursor: null },
      });
      expect(await call("files", { op: "list", source: "saved" })).toEqual({
        name: "files",
        status: "ok",
        result: { op: "list", items: [], cursor: null },
      });
      // The work session also has the device owner in its audience.
      expect(await local("files", { op: "list", source: "saved" })).toEqual({ status: "denied" });
      for (const savedFileId of [personal.id, itemId]) {
        const ref = { root: "saved" as const, savedFileId };
        // Even a caller who knows the exact version has no grant for the source.
        const knownVersion = fileVersion(ref, String(personal.version));
        for (const op of ["inspect", "read"]) {
          expect(await both("files", { op, ref, version: knownVersion })).toEqual({ status: "denied" });
        }
      }
    };
    await check();
    await ok(f.victor.request("POST", `${shareApi}/revoke`, share));
    expect(await human()).toEqual({ hits: [], nextCursor: null, meaning: false });
    expect(SharedFileList.parse(await ok(f.sam.request("GET", incomingApi))).items).toEqual([]);
    await check();
  } finally {
    await sdk.close();
  }
}, 60_000);
