import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  canonicalJson,
  type FolderCallClaim,
  type FolderCommand,
  type FolderGrant,
  FolderOperationReply,
  type FolderSyncState,
} from "@ocw/contracts";
import { folderChannel } from "@ocw/contracts/folder-channel";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { FolderCommands, type FolderConnection } from "./commands.js";
import { loadJournal } from "./journal.js";
import { sha256 } from "./native.js";
import { nativeFixture } from "./native-fixture.js";
import { reconcileFolderChange } from "./recovery.js";
import { FolderRoots } from "./roots.js";
import { FolderRuntime } from "./runtime.js";
import { commitFolderChange } from "./writer.js";

const ownerId = randomUUID(),
  agentId = randomUUID(),
  organizationId = randomUUID(),
  deviceId = randomUUID();
const pairing = {
  ownerId,
  organizationId,
  deviceId,
  pairingId: "e".repeat(64),
  origin: "https://workspace.test",
};
const write: FolderGrant = { agentId, requesterId: ownerId, rights: ["write"] };
let fixture: Awaited<ReturnType<typeof nativeFixture>>, roots: FolderRoots, folderId: string;
let remote: FolderSyncState;
const linkId = randomUUID(),
  review = { approvalId: randomUUID(), actionHash: "3".repeat(64) };
const path = "note.txt",
  text = "new";
const file = () => join(fixture.root, path);
const map = () => new FolderRoots(fixture.vault, pairing, fixture.helper);
function setup() {
  let connected = true,
    permit = true,
    claims = 0;
  const replies: unknown[] = [];
  let current: FolderCallClaim;
  const connection: FolderConnection = {
    linkId,
    current: () => connected,
    request: async (route, body) => {
      if (route === "consent") {
        const next = body as FolderSyncState & { previousNonce?: string; revoke?: boolean };
        if (next.nonce === remote.nonce) return remote;
        expect(next.previousNonce).toBe(remote.nonce);
        expect(next.revision).toBe(remote.revision + 1);
        remote = {
          folderId,
          alias: remote.alias,
          nonce: next.nonce,
          revision: next.revision,
          grants: next.grants,
          revokedAt: next.revoke ? new Date().toISOString() : null,
        };
        return remote;
      }
      if (route === "") return { folders: [remote] };
      if (route.endsWith("/claim")) {
        claims++;
        return current;
      }
      if (route.endsWith("/permit")) {
        if (!permit) connected = false;
        return {
          nonce: current.nonce,
          actionHash: current.actionHash,
          revision: current.revision,
          validUntil: new Date(Date.now() + 500).toISOString(),
        };
      }
      if (route.endsWith("/result")) {
        replies.push(FolderOperationReply.parse(body).result);
        return { ok: true };
      }
      throw new Error("Unexpected operation");
    },
  };
  const commands = new FolderCommands(roots, connection);
  function command(action: "review" | "write", before: string | null = "old"): FolderCommand {
    const base = {
      operationId: randomUUID(),
      nonce: randomUUID(),
      organizationId,
      ownerId,
      deviceId,
      requesterId: ownerId,
      agentId,
      eventId: randomUUID(),
      folderId,
      revision: remote.revision,
      call: {
        op: "write" as const,
        folderId,
        path,
        text,
        before:
          before === null
            ? { kind: "absent" as const }
            : { kind: "existing" as const, sha256: sha256(before) },
      },
      review,
      expiresAt: new Date(Date.now() + 10000).toISOString(),
    };
    current = { ...base, actionHash: sha256(canonicalJson(base)) };
    return { action, operationId: current.operationId, folderId, revision: current.revision };
  }
  return {
    commands,
    connection,
    command,
    replies,
    count: () => claims,
    drop: () => {
      connected = false;
    },
    delay: () => {
      permit = false;
    },
  };
}
beforeAll(async () => {
  fixture = await nativeFixture();
  roots = map();
  ({ folderId } = await roots.register(fixture.root, "Notes"));
  remote = { folderId, alias: "Notes", nonce: randomUUID(), revision: 1, grants: [write], revokedAt: null };
  await roots.update(folderId, async (r) => ({ ...r, nonce: remote.nonce, revision: 1, grants: [write] }));
});
afterAll(async () => {
  if (fixture) await rm(fixture.base, { recursive: true, force: true });
});
it("returns a complete original through an authenticated write-only review, never treats truncation as absence", async () => {
  await writeFile(file(), "old");
  const t = setup();
  const request = t.command("review");
  expect(await t.commands.handle(request)).toBe(true);
  expect(t.replies.at(-1)).toMatchObject({
    ...review,
    path,
    before: { kind: "existing", sha256: sha256("old"), text: "old" },
  });
  expect(await t.commands.handle(request)).toBe(true);
  expect(t.count()).toBe(1);
  for (const value of ["ol", "new", "x".repeat(65537)]) {
    await writeFile(file(), value);
    expect(await t.commands.handle(t.command("review"))).toBe(true);
    expect(t.replies.at(-1)).toMatchObject({ kind: "refused" });
  }
  await writeFile(file(), "old");
  expect(await t.commands.handle(t.command("review", null))).toBe(true);
  expect(t.replies.at(-1)).toMatchObject({ kind: "refused" });
});
it("detects a replaced target even with the same bytes and refuses a permit after disconnect", async () => {
  await writeFile(file(), "old");
  const t = setup();
  await t.commands.handle(t.command("review"));
  await rename(file(), file() + ".previous");
  await writeFile(file(), "old");
  await t.commands.handle(t.command("write"));
  expect(t.replies.at(-1)).toMatchObject({ kind: "refused" });
  expect(await readFile(file(), "utf8")).toBe("old");
  await t.commands.handle(t.command("review"));
  t.delay();
  expect(await t.commands.handle(t.command("write"))).toBe(false);
  expect(await readFile(file(), "utf8")).toBe("old");
});
it("does not restore offline rights from a stale reconnect or reset a tombstone", async () => {
  const t = setup();
  t.drop();
  await t.commands.change(folderId, 1, []);
  const saved = (await map().list())[0]!;
  expect(saved.pendingSync).toBe(true);
  expect(saved.grants).toEqual([]);
  const restarted = new FolderCommands(map(), setup().connection);
  await restarted.synchronize();
  expect(remote.revision).toBe(2);
  expect(remote.grants).toEqual([]);
  expect((await map().list())[0]).toMatchObject({ revision: 2, pendingSync: false, grants: [] });
  remote = { ...remote, nonce: randomUUID(), revision: 3, revokedAt: new Date().toISOString() };
  await restarted.synchronize();
  expect((await map().list())[0]).toMatchObject({ revision: 3, revoked: true, grants: [] });
  remote = { ...remote, nonce: randomUUID(), revision: 2, revokedAt: null, grants: [write] };
  await restarted.synchronize();
  expect((await map().list())[0]).toMatchObject({ revision: 3, revoked: true, grants: [] });
});

it.each(["staged", "published"] as const)(
  "retains the journal when the private channel retires at %s",
  async (at) => {
    const { base, fs, root, vault } = await nativeFixture();
    const id = randomUUID();
    const local = "delayed-" + at + ".txt";
    const target = join(root, local);
    await writeFile(target, "original");
    let current = true;
    const staged = fs.staged.bind(fs);
    const spy = vi.spyOn(fs, "staged").mockImplementationOnce(async (name) => {
      const item = await staged(name);
      if (at === "staged") current = false;
      return item;
    });
    try {
      const outcome = await commitFolderChange(
        fs,
        vault,
        {
          id,
          path: local,
          before: { kind: "existing", sha256: sha256("original") },
          text: "selected",
        },
        async () => true,
        {
          check: () => current,
          boundary: async (phase) => {
            if (phase === "published") current = false;
          },
        },
      );
      expect(spy).toHaveBeenCalledOnce();
      expect(current).toBe(false);
      const done = at === "published";
      expect(outcome).toBe(done ? "applied" : "conflict");
      expect((await loadJournal(vault, id))?.phase).toBe(done ? "receipted" : "restored");
      expect(await readFile(target, "utf8")).toBe(done ? "selected" : "original");
      await writeFile(target, "later edit");
      expect(await reconcileFolderChange(fs, vault, id)).toBe(outcome);
      expect(await readFile(target, "utf8")).toBe("later edit");
    } finally {
      spy.mockRestore();
      await rm(base, { recursive: true, force: true });
    }
  },
);

it("retires an outstanding native request at EOF before a delayed response and never revives the pipe", async () => {
  const socket = join(fixture.base, "launch.sock");
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  const next = once(server, "connection");
  const client = createConnection(socket);
  const [peer] = (await next) as [Socket];
  const pending = Promise.withResolvers<Response>();
  const busy = Promise.withResolvers<AbortSignal | null | undefined>();
  const identity = {
    ownerId,
    deviceId,
    organizationId,
    deviceName: "Device",
    ownerName: "Owner",
    agents: [],
  };
  let identities = 0;
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (url.origin !== pairing.origin) throw Error("Unexpected workspace");
    if (url.pathname.endsWith("/identity")) {
      if (++identities === 1) return Response.json(identity);
      busy.resolve(init.signal);
      return pending.promise;
    }
    if (url.pathname.endsWith("/local-folders")) return Response.json({ folders: [] });
    throw Error("Unexpected folder operation");
  });
  const channelSecret = sha256(randomUUID());
  const credential = randomUUID();
  try {
    const runtime = await FolderRuntime.fromLaunch(
      {
        home: join(fixture.base, "runtime"),
        serverUrl: pairing.origin,
        pairingId: pairing.pairingId,
        channelSecret,
        expected: { deviceId, organizationId, ownerId },
        isCurrentBearer: (value) => value === credential,
        projects: () => [],
        connected: () => true,
        jwt: async () => credential,
        busy: (work) => work(),
      },
      fixture.helper,
      peer,
    );
    const welcome = { type: "welcome" as const, deviceId, organizationId, folderLinkId: linkId };
    runtime.welcome(welcome);
    const pipe = folderChannel(client, channelSecret);
    const call = pipe.request({ step: "access", identity }, () => true).catch(() => null);
    const signal = await busy.promise;
    const closed = once(peer, "end");
    pipe.close();
    await closed;
    expect(signal?.aborted).toBe(true);
    expect(runtime.capabilities).toBeUndefined();
    pending.resolve(Response.json(identity));
    expect(await call).toBeNull();
    runtime.welcome({ ...welcome, folderLinkId: randomUUID() });
    const command = setup().command("review");
    expect(await runtime.handle(command.operationId, command)).toBe(false);
    expect(identities).toBe(2);
    runtime.close();
  } finally {
    pending.resolve(Response.json(identity));
    vi.unstubAllGlobals();
    client.destroy();
    peer.destroy();
    server.close();
  }
});

it("requires fresh consent on the new launch pipe and retains only the enrolled folder across another launch", async () => {
  const { base, root, helper, vault } = await nativeFixture();
  const socket = join(base, "launch.sock");
  const server = createServer();
  const sockets = new Set<Socket>();
  const identity = {
    ownerId,
    deviceId,
    organizationId,
    deviceName: "Device",
    ownerName: "Owner",
    agents: [],
  };
  const rows: FolderSyncState[] = [];
  const open = async () => {
    const next = once(server, "connection");
    const client = createConnection(socket);
    sockets.add(client);
    const [peer] = (await next) as [Socket];
    sockets.add(peer);
    const channelSecret = sha256(randomUUID());
    const credential = randomUUID();
    const runtime = await FolderRuntime.fromLaunch(
      {
        home: vault,
        serverUrl: pairing.origin,
        pairingId: pairing.pairingId,
        channelSecret,
        expected: { deviceId, organizationId, ownerId },
        isCurrentBearer: (value) => value === credential,
        projects: () => [],
        connected: () => true,
        jwt: async () => credential,
        busy: (work) => work(),
      },
      helper,
      peer,
    );
    runtime.welcome({ type: "welcome", deviceId, organizationId, folderLinkId: randomUUID() });
    const pipe = folderChannel(client, channelSecret);
    const prepare = async () => {
      const preview = await pipe.request(
        { step: "prepare", identity, root, intent: { kind: "choose", alias: "Notes" } },
        () => true,
      );
      if (preview.kind !== "confirm") throw Error("Missing native consent review");
      return { step: "confirm" as const, identity, ticket: preview.ticket, digest: preview.digest };
    };
    const close = async () => {
      const end = once(peer, "end");
      pipe.close();
      await end;
      expect(runtime.capabilities).toBeUndefined();
    };
    return { prepare, close, pipe };
  };
  try {
    server.listen(socket);
    await once(server, "listening");
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      if (url.origin !== pairing.origin) throw Error("Unexpected workspace");
      if (url.pathname.endsWith("/identity")) return Response.json(identity);
      if (url.pathname.endsWith("/local-folders")) return Response.json({ folders: rows });
      if (!url.pathname.endsWith("/consent") || typeof init.body !== "string" || init.body.includes(root))
        throw Error("Unexpected sync");
      const { folderId, alias, revision, grants, nonce } = JSON.parse(init.body) as FolderSyncState;
      const row = { folderId, alias, revision, grants, nonce, revokedAt: null };
      rows.push(row);
      return Response.json(row);
    });
    const prior = await open();
    const old = await prior.prepare();
    await prior.close();
    const fresh = await open();
    expect(await fresh.pipe.request(old, () => true)).toEqual({ kind: "refused", code: "stale" });
    expect(rows).toHaveLength(0);
    const reviewed = await fresh.prepare();
    expect(reviewed.ticket !== old.ticket).toBe(true);
    expect(await fresh.pipe.request(reviewed, () => true)).toMatchObject({
      kind: "saved",
      revision: 1,
      pendingSync: false,
    });
    expect(rows).toHaveLength(1);
    await fresh.close();
    const next = await open();
    expect(await next.pipe.request({ step: "access", identity }, () => true)).toMatchObject({
      kind: "access",
      local: [{ revision: 1, grants: [], ready: true, pendingSync: false }],
    });
    // Reopening confirms the same revision and nonce with the workspace.
    // It cannot mint a second registration or expand the original grant.
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual(rows[0]);
    await next.close();
  } finally {
    vi.unstubAllGlobals();
    for (const socket of sockets) socket.destroy();
    server.close();
    await rm(base, { recursive: true, force: true });
  }
}, 15000);
