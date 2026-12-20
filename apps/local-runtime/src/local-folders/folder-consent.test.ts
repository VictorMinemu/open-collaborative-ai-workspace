import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { FolderGrant, FolderSyncState } from "@ocw/contracts";
import type { FolderAuthorityRequest, FolderDesktopIdentity } from "@ocw/contracts/folder-native";
import { afterAll, expect, it } from "vitest";
import { FolderCommands } from "./commands.js";
import { FolderConsent } from "./consent.js";
import { nativeFixture } from "./native-fixture.js";
import { FolderRoots } from "./roots.js";

const pairing = () => ({
  ownerId: randomUUID(),
  organizationId: randomUUID(),
  deviceId: randomUUID(),
  origin: "https://test.example",
  pairingId: randomUUID(),
});

const bases: string[] = [];
async function fixture() {
  const f = await nativeFixture();
  bases.push(f.base);
  const pair = pairing(),
    agentId = randomUUID();
  const identity: FolderDesktopIdentity = {
    deviceId: pair.deviceId,
    organizationId: pair.organizationId,
    ownerId: pair.ownerId,
    ownerName: "Taylor",
    deviceName: "Laptop",
    agents: [{ agentId, name: "Scout" }],
  };
  const roots = new FolderRoots(f.vault, pair, f.helper);
  const remote = new Map<string, FolderSyncState>();
  let connected = true,
    alive = true;
  const connection = {
    linkId: randomUUID(),
    current: () => connected && alive,
    request: async (route: string, body?: unknown) => {
      if (route === "identity") return identity;
      if (route === "") return { folders: [...remote.values()] };
      if (route !== "consent") throw Error("unknown endpoint");
      expect(JSON.stringify(body)).not.toContain(f.root);
      const { folderId, alias, revision, grants, nonce } = body as FolderSyncState;
      const row = { folderId, alias, revision, grants, nonce, revokedAt: null };
      remote.set(folderId, row);
      return row;
    },
  };
  const commands = new FolderCommands(roots, connection);
  const consent = new FolderConsent({ commands, identity, connection }, () => alive);
  const grant: FolderGrant = { agentId, requesterId: pair.ownerId, rights: ["read", "write"] };
  const choose: FolderAuthorityRequest = {
    step: "prepare",
    identity,
    intent: { kind: "choose", alias: "Sample", grant },
    root: f.root,
  };
  const prepare = async (input: FolderAuthorityRequest = choose) => {
    const p = await consent.handle(input);
    expect(p.kind).toBe("confirm");
    if (p.kind !== "confirm") throw Error("preview refused");
    return { step: "confirm" as const, identity, ticket: p.ticket, digest: p.digest };
  };
  return {
    f,
    roots,
    pair,
    prepare,
    choose,
    grant,
    remote,
    identity,
    commands,
    consent,
    drop: () => {
      connected = false;
    },
    close: () => {
      alive = false;
    },
    reconnect: () => {
      connected = true;
    },
  };
}
afterAll(async () => {
  for (const base of bases) await rm(base, { recursive: true, force: true });
});
it("requires a fresh choice and names the exact bot and rights in one local confirmation", async () => {
  const t = await fixture();
  const first = await t.prepare();
  expect(await t.roots.list()).toEqual([]);
  expect(await t.consent.handle({ ...first, step: "cancel" })).toMatchObject({
    kind: "refused",
    code: "cancelled",
  });
  expect((await t.consent.handle(first)).kind).toBe("refused");
  const pending = await t.prepare();
  expect(
    (await t.consent.handle({ ...pending, identity: { ...t.identity, ownerId: randomUUID() } })).kind,
  ).toBe("refused");
  expect((await t.consent.handle(pending)).kind).toBe("refused");
  const yes = await t.prepare();
  const result = await t.consent.handle(yes);
  expect(result).toMatchObject({ kind: "saved", revision: 1, pendingSync: false });
  expect(JSON.stringify(result)).not.toContain(t.f.root);
  expect((await t.consent.handle(yes)).kind).toBe("refused");
  const [row] = await t.roots.list();
  expect(row?.grants).toEqual([t.grant]);
  const later = new FolderRoots(t.f.vault, { ...t.pair, pairingId: randomUUID() }, t.f.helper);
  expect(await later.list()).toEqual([]);
  await expect(later.pinFolderRoot(row!.folderId)).rejects.toThrow();
});
it("rejects a different source or launch between preview and confirmation", async () => {
  const t = await fixture();
  const a = await t.prepare();
  await rename(t.f.root, join(t.f.base, "moved"));
  await mkdir(t.f.root);
  expect((await t.consent.handle(a)).kind).toBe("refused");
  const b = await t.prepare();
  t.close();
  expect((await t.consent.handle(b)).kind).toBe("refused");
  expect(await t.roots.list()).toEqual([]);
});
it("narrows immediately offline and refuses to replay the removed right", async () => {
  const t = await fixture();
  await t.consent.handle(await t.prepare());
  const root = (await t.roots.list())[0]!;
  const reduce: FolderAuthorityRequest = {
    step: "prepare",
    identity: t.identity,
    intent: {
      kind: "manage",
      folderId: root.folderId,
      revision: 1,
      agentId: t.grant.agentId,
      grant: { ...t.grant, rights: ["read"] },
    },
  };
  t.drop();
  expect(await t.consent.handle(await t.prepare(reduce))).toMatchObject({ kind: "saved", pendingSync: true });
  expect((await t.roots.list())[0]?.grants[0]?.rights).toEqual(["read"]);
  expect((await t.consent.handle({ ...reduce, intent: { ...reduce.intent, grant: t.grant } })).kind).toBe(
    "refused",
  );
  t.reconnect();
  await t.commands.synchronize();
  expect(t.remote.get(root.folderId)?.grants[0]?.rights).toEqual(["read"]);
  expect((await t.roots.list())[0]).toMatchObject({ revision: 2, pendingSync: false });
  expect((await t.consent.handle(reduce)).kind).toBe("refused");
});
it("exposes only the signed-in owner's exact local rights, never a root or a nonce", async () => {
  const t = await fixture();
  const saved = await t.consent.handle(await t.prepare());
  if (saved.kind !== "saved") throw Error("save");
  const query = { step: "access" as const, identity: t.identity };
  expect(await t.consent.handle(query)).toEqual({
    kind: "access",
    connected: true,
    local: [
      {
        folderId: saved.folderId,
        revision: saved.revision,
        grants: [t.grant],
        ready: true,
        pendingSync: false,
      },
    ],
  });
  expect(
    await t.consent.handle({ ...query, identity: { ...t.identity, ownerId: randomUUID() } }),
  ).toMatchObject({ kind: "refused" });
  t.drop();
  await t.consent.handle(
    await t.prepare({
      step: "prepare",
      identity: t.identity,
      intent: {
        kind: "manage",
        folderId: saved.folderId,
        agentId: t.grant.agentId,
        revision: saved.revision,
        grant: null,
      },
    }),
  );
  expect(await t.consent.handle(query)).toMatchObject({
    kind: "access",
    connected: false,
    local: [{ grants: [], pendingSync: true }],
  });
});
