import { createHash } from "node:crypto";
import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { FolderSessionStatus } from "@ocw/contracts";
import type { FolderComparison, FolderSelection } from "@ocw/contracts/folder-native";
import { expect, test } from "@playwright/test";
import { captureNativeFolders } from "./support/folder-captures";
import { folderServer } from "./support/folder-service";
import { dialogState, localStatus, routePicker } from "./support/local-folders";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
test.describe.configure({ timeout: 300000 });
for (const transport of ["archive", "git"] as const) {
  test("transports · " + transport + " · a clean return belongs to the original desktop", async () => {
    const f = await folderServer(transport, test.info());
    const { source, original, users } = f;
    try {
      const started = await f.start();
      const running = await f.executing(started);
      expect(running.baseline).toBe(started.baseline);
      await f.proveAudience(running);
      await f.turn(running);
      const returned = await f.returnResult(running);
      expect(returned.disposition).toBe("pending");
      expect(returned.originReleasedAt).toBeTruthy();
      const review = await f.review(returned);
      expect(review.items.map((i) => i.change.kind).sort()).toEqual([
        "added",
        "edited",
        "removed",
        "renamed",
      ]);
      expect(review.items.every((i) => i.status === "ready")).toBe(true);
      for (const item of review.items) {
        const file = await f.inspect(review, item);
        expect(file.saved).toBe(file.base);
        if (file.returned !== null) expect(hash(file.returned)).toBe(item.change.after?.sha256);
        if (file.base !== null) expect(hash(file.base)).toBe(item.change.before?.sha256);
      }
      expect(readFileSync(join(source, "note.txt"), "utf8")).toBe(original);
      expect(existsSync(join(source, "created.txt"))).toBe(false);
      const receipt = await f.apply(
        review,
        review.items.map(({ itemId, change }) => ({
          itemId,
          decision: "apply",
          remove: change.kind === "removed" || change.kind === "renamed",
        })),
      );
      expect(receipt.kind).toBe("applied-selection");
      if (receipt.kind !== "applied-selection") throw Error("Missing Apply receipt");
      expect(receipt.receipt.items.map((i) => i.outcome)).toEqual(Array(4).fill("applied"));
      await expect
        .poll(async () => (await f.status(returned))?.disposition, { timeout: 45000 })
        .toBe("applied");
      expect(readFileSync(join(source, "note.txt"), "utf8")).toBe("Reviewed server edit.\n");
      expect(readFileSync(join(source, "created.txt"), "utf8")).toBe("Created on the server.\n");
      expect(readFileSync(join(source, "moved.txt"), "utf8")).toBe("Keep these bytes when renaming.\n");
      for (const name of ["move.txt", "remove.txt"]) expect(existsSync(join(source, name))).toBe(false);
      expect((await users.owner.api.get("/api/v1/work-sessions/" + running.sessionId)).ok()).toBe(true);
      await f.proveRetirement();
    } finally {
      await f.close();
    }
  });
}

const settle = { timeout: 90000, intervals: [250, 500, 1000] };
type Service = Awaited<ReturnType<typeof folderServer>>;

async function competingProject(f: Service) {
  await f.app().evaluate(({ dialog }, source) => {
    Object.assign(dialog, {
      showOpenDialog: async (_parent: unknown, o: { title?: string; properties?: string[] }) => {
        if (o.title !== "Add project" || o.properties?.join() !== "openDirectory")
          throw Error("Unexpected project chooser");
        return { canceled: false, filePaths: [source] };
      },
    });
  }, f.source);
  const reply = await f.main().evaluate(() => window.ocwDesktop.addProject({ name: "Competing project" }));
  expect(reply).toMatchObject({ ok: false, canceled: false });
  expect(await f.main().evaluate(() => window.ocwDesktop.listProjects())).toEqual([]);
}
async function verifyWorkerFence(f: Service, running: FolderSessionStatus) {
  const row = await f.status(running);
  expect(row?.releasedAt).toBeNull();
  expect(row?.originReleasedAt).toBeNull();
  expect((await f.preview()).kind).toBe("refused");
  await competingProject(f);
  expect(readFileSync(join(f.source, "note.txt"), "utf8")).toBe(f.original);
}
async function reviewAll(f: Service, returned: FolderSessionStatus) {
  const v = await f.review(returned);
  for (const item of v.items)
    if (item.status === "ready" || item.status === "conflict") await f.inspect(v, item);
  return v;
}
function resolutions(v: FolderComparison) {
  return v.items.flatMap<FolderSelection["choices"][number]>(({ status, change, itemId }) => {
    if (status === "applied" || status === "kept") return [];
    expect(status).not.toBe("withheld");
    if (change.kind === "added") return [{ itemId, decision: "copy", path: "server-copy.txt" }];
    if (change.kind === "edited") return [{ itemId, decision: "keep" }];
    return [{ itemId, decision: "apply", remove: true }];
  });
}
test("interrupted Stop, both restarts, editor conflict and late recovery", async () => {
  const f = await folderServer("archive", test.info());
  const { source, linux } = f;
  const editor = await open(join(source, "move.txt"), "r+");
  try {
    const running = await f.executing(await f.start());
    await f.turn(running);
    await verifyWorkerFence(f, running);
    linux.hold();
    await f.closeSession(running);
    await expect.poll(async () => (await f.status(running))?.phase, settle).toBe("closing");
    expect((await linux.status()).live).toBeGreaterThan(0);
    await verifyWorkerFence(f, running);
    linux.partition();
    await linux.restart(true);
    await verifyWorkerFence(f, running);
    f.desktop.link.disconnect();
    linux.reconnect();
    await expect.poll(async () => (await f.status(running))?.phase, settle).toBe("released");
    const stopping = await f.status(running);
    expect(stopping?.originReleasedAt).toBeNull();
    expect(stopping?.disposition).toBe("pending");
    expect((await linux.status()).live).toBe(0);
    f.desktop.link.reconnect();
    await f.restart();
    const result = await f.released(running);
    const incumbent = "New note from another editor.\n";
    const occupied = "A competing local creation.\n";
    writeFileSync(join(source, "note.txt"), incumbent, { flag: "w" });
    writeFileSync(join(source, "created.txt"), occupied, { flag: "wx", mode: 0o600 });
    const v = await reviewAll(f, result);
    expect(
      v.items
        .filter((i) => i.status === "conflict")
        .map((i) => i.change.kind)
        .sort(),
    ).toEqual(["added", "edited"]);
    const refused = await f.apply(v, resolutions(v), "decline");
    expect(refused).toMatchObject({ kind: "refused", code: "cancelled" });
    expect(existsSync(join(source, "server-copy.txt"))).toBe(false);
    const fresh = await reviewAll(f, result);
    const choices = resolutions(fresh);
    const first = choices[0]!;
    const selected = fresh.items.find((i) => i.itemId === first.itemId)!;
    const watchName = first.decision === "copy" ? first.path : selected.change.after?.path;
    if (!watchName) throw Error("The first selected item must publish a file");
    const watcher = watch(source);
    const interrupted = Promise.withResolvers<boolean>();
    watcher.on("change", (_event, path) => {
      if (path !== watchName || !existsSync(join(source, watchName))) return;
      watcher.close();
      void f
        .main()
        .evaluate((proof) => window.ocwDesktop.stopFolderSelection!(proof), f.proof(fresh))
        .then(
          (out) => interrupted.resolve(out.kind === "interrupted" && out.accepted),
          () => interrupted.resolve(false),
        );
    });
    const partial = await f.apply(fresh, choices).finally(() => watcher.close());
    if (partial.kind !== "applied-selection") throw Error("Partial application was not recorded");
    expect(partial.receipt.items.some((i) => i.outcome === "pending")).toBe(true);
    const timeout = setTimeout(() => interrupted.resolve(false), 5000);
    try {
      expect(await interrupted.promise).toBe(true);
    } finally {
      clearTimeout(timeout);
    }
    expect(partial.receipt.items[0]?.outcome).toBe("applied");
    expect((await f.status(result))?.disposition).toBe("pending");
    await f.restart();
    const replay = await f.apply(fresh, choices);
    expect(replay.kind).toBe("refused");
    const next = await reviewAll(f, result);
    const remaining = resolutions(next);
    expect(remaining.length).toBeLessThan(choices.length);
    const done = await f.apply(next, remaining);
    if (done.kind !== "applied-selection") throw Error("Retry was not applied");
    expect(done.receipt.items.every((i) => i.outcome === "applied" || i.outcome === "kept")).toBe(true);
    await expect.poll(async () => (await f.status(result))?.disposition, settle).toBe("applied");
    const late = "The editor saved after the rename.\n";
    await editor.truncate(0);
    await editor.write(late, 0, "utf8");
    await editor.sync();
    const address = { folderId: f.folderId, originDeviceId: f.originDeviceId, revision: f.revision };
    const recovery = await f.main().evaluate((q) => window.ocwDesktop.listFolderRecovery!(q), address);
    if (recovery.kind !== "recovery") throw Error("Missing local recovery");
    const item = recovery.items.find((i) => i.path === "move.txt" && i.lateSave);
    expect(item?.sha256).toBe(hash(late));
    await routePicker(f.app(), source, "choose", "copy");
    const copy = await f.main().evaluate((q) => window.ocwDesktop.saveFolderRecovery!(q), {
      ...address,
      id: item!.id,
      sha256: item!.sha256,
      path: "editor-copy.txt",
    });
    expect(copy.kind).toBe("copied");
    expect(await dialogState(f.app())).toMatchObject({ confirmed: 1, valid: true });
    for (const [name, text] of [
      ["note.txt", incumbent],
      ["created.txt", occupied],
      ["server-copy.txt", "Created on the server.\n"],
      ["moved.txt", "Keep these bytes when renaming.\n"],
      ["editor-copy.txt", late],
    ] as const)
      expect(readFileSync(join(source, name), "utf8")).toBe(text);
    expect(existsSync(join(source, "remove.txt"))).toBe(false);
    await f.proveRetirement();
  } finally {
    await editor.close();
    await f.close();
  }
});

for (const delivery of ["stage", "start"] as const) {
  test(
    "Stop before " + delivery + " fences the late command across restart and allows only a new generation",
    async () => {
      const f = await folderServer("archive", test.info());
      try {
        const { timing } = f.linux;
        timing.holdNext(delivery);
        const g = await f.start();
        await expect.poll(() => timing.waiting, settle).toBe(true);
        const old = (await f.status(g))!;
        expect(old.dispatchedAt).toBeTruthy();
        expect(!!old.sessionId).toBe(delivery === "start");
        expect((await f.linux.status()).live).toBe(0);
        await f.closeSession(old, "discard");
        const done = await f.released(old);
        expect(done.disposition).toBe("discarded");
        timing.resume();
        await f.proveRetirement();
        await f.linux.restart(true);
        await expect.poll(async () => !!(await f.destination()), settle).toBe(true);
        const active = await f.executing(await f.start());
        expect(active.generation).toBeGreaterThan(old.generation);
        expect(active.preparationId).not.toBe(old.preparationId);
        const stale = await f.users.owner.api.post(
          "/api/v1/local-folders/sessions/" + active.preparationId + "/close",
          { data: { action: "discard", generation: old.generation, sessionId: old.sessionId } },
        );
        expect(stale.status()).toBe(404);
        expect((await f.status(old))?.releasedAt).toBe(done.releasedAt);
        expect((await f.status(active))?.phase).toBe("executing");
        await f.closeSession(active, "discard");
        expect((await f.released(active)).disposition).toBe("discarded");
        await f.proveRetirement();
      } finally {
        await f.close();
      }
    },
  );
}

test("a lost stage acknowledgement cannot admit the same copy twice", async () => {
  const f = await folderServer("archive", test.info());
  try {
    f.linux.timing.loseNext("staged");
    const g = await f.start();
    await expect.poll(() => f.linux.timing.dropped, settle).toBe(true);
    const first = (await f.status(g))!;
    expect(first.sessionId).toBeTruthy();
    await f.closeSession(first, "discard");
    await f.linux.restart(true);
    const last = await f.released(first);
    expect(last.sessionId).toBe(first.sessionId);
    expect(last.disposition).toBe("discarded");
    await f.proveRetirement();
  } finally {
    await f.close();
  }
});

test("a lost return acknowledgement keeps one durable result and one release", async () => {
  const f = await folderServer("archive", test.info());
  try {
    const running = await f.executing(await f.start());
    await f.turn(running);
    f.linux.timing.loseNext("returned");
    await f.closeSession(running);
    await expect.poll(() => f.linux.timing.dropped, settle).toBe(true);
    const returned = await f.released(running);
    expect(returned.disposition).toBe("pending");
    await f.linux.restart(true);
    await f.restart();
    await f.closeSession(running);
    expect(await f.status(running)).toMatchObject({
      releasedAt: returned.releasedAt,
      resultId: returned.resultId,
      disposition: "pending",
    });
    const view = await reviewAll(f, returned);
    const { resultId, ...ref } = view.target;
    const route = "/api/v1/local-folders/results/" + resultId + "/discard";
    const discard = await f.users.owner.api.post(route, { data: { ...ref, confirm: true } });
    expect(discard.ok()).toBe(true);
    await expect.poll(async () => (await f.status(returned))?.disposition, settle).toBe("discarded");
    expect(
      (await f.main().evaluate((t) => window.ocwDesktop.compareFolderResult!(t), view.target)).kind,
    ).toBe("refused");
    await f.proveRetirement();
  } finally {
    await f.close();
  }
});

test("a named bot withdrawal keeps the owner running and loss of service access closes that generation", async () => {
  const f = await folderServer("archive", test.info(), { grant: true, shared: true });
  try {
    const { owner, peer, bot } = f.users;
    const g = await f.executing(await f.start());
    const changed = await owner.api.patch("/api/v1/local-folders/" + f.folderId, {
      data: { revision: f.revision, agentId: bot.id, rights: null },
    });
    expect(changed.ok()).toBe(true);
    expect((await changed.json()).grants).toEqual([]);
    await f.turn(g);
    expect((await f.status(g))?.phase).toBe("executing");
    const revoke = await peer.api.delete("/api/v1/devices/" + f.serviceDeviceId + "/grants/user/" + owner.id);
    expect(revoke.ok()).toBe(true);
    await expect.poll(async () => (await f.status(g))?.phase, settle).not.toBe("executing");
    const prompt = await owner.api.post("/api/v1/work-sessions/" + g.sessionId + "/prompts", {
      data: { operationId: crypto.randomUUID(), body: "Do not resume this old generation." },
    });
    expect([403, 404, 409]).toContain(prompt.status());
    await expect.poll(async () => (await f.linux.status()).live, settle).toBe(0);
    const done = await f.released(g);
    expect(done.disposition).toBe("pending");
    expect(await f.destination()).toBeUndefined();
    expect((await f.review(done)).items).toHaveLength(4);
    await f.proveRetirement();
  } finally {
    await f.close();
  }
});

test("an interrupted materialization must be stopped and deliberately discarded", async () => {
  const f = await folderServer("archive", test.info());
  try {
    await f.linux.interruptStage();
    const g = await f.start();
    await expect.poll(async () => (await f.linux.status()).partial, settle).toBe(1);
    const partial = (await f.status(g))!;
    expect(partial.sessionId).toBeNull();
    await verifyWorkerFence(f, partial);
    await f.closeSession(partial);
    await f.linux.restart();
    await expect.poll(async () => (await f.status(g))?.phase, settle).toBe("stopped");
    await verifyWorkerFence(f, partial);
    await f.closeSession(partial, "discard");
    expect((await f.released(g)).disposition).toBe("discarded");
    await f.proveRetirement();
  } finally {
    await f.close();
  }
});

test("session creation fails safely after a fully staged service loses its grant", async () => {
  const f = await folderServer("archive", test.info(), { shared: true });
  try {
    const { owner, peer } = f.users;
    const timing = f.linux.timing;
    timing.holdStagedUpload();
    const g = await f.start();
    await expect.poll(() => timing.stagedUpload, { ...settle, intervals: [25, 50, 100] }).toBe(true);
    const withdrawal = await peer.api.delete(
      "/api/v1/devices/" + f.serviceDeviceId + "/grants/user/" + owner.id,
    );
    expect(withdrawal.ok()).toBe(true);
    timing.continueStagedUpload();
    await expect.poll(async () => (await f.status(g))?.phase, settle).not.toBe("preparing");
    const stopped = (await f.status(g))!;
    expect(stopped.sessionId).toBeNull();
    expect(stopped.phase).not.toBe("executing");
    if (stopped.phase !== "released") await f.closeSession(stopped, "discard");
    const closed = await f.released(g);
    expect(["empty", "discarded"]).toContain(closed.disposition);
    expect(closed.sessionId).toBeNull();
    await f.proveRetirement();
  } finally {
    await f.close();
  }
});

test("loss of an execution heartbeat never extends the generation", async () => {
  const f = await folderServer("archive", test.info());
  try {
    const g = await f.executing(await f.start());
    await f.turn(g);
    f.linux.timing.loseNext("renewal");
    await expect.poll(() => f.linux.timing.dropped, settle).toBe(true);
    await expect.poll(async () => (await f.linux.status()).live, { timeout: 130000 }).toBe(0);
    await expect.poll(async () => (await f.status(g))?.phase, settle).not.toBe("executing");
    const replay = await f.users.owner.api.post("/api/v1/work-sessions/" + g.sessionId + "/prompts", {
      data: { operationId: crypto.randomUUID(), body: "This expired work cannot resume." },
    });
    expect([403, 404, 409]).toContain(replay.status());
    const done = await f.released(g);
    expect(done.disposition).toBe("pending");
    await f.proveRetirement();
  } finally {
    await f.close();
  }
});

test("a real origin crash after publication cannot replay Apply over a new save", async () => {
  const f = await folderServer("archive", test.info());
  try {
    const g = await f.executing(await f.start());
    await f.turn(g);
    const result = await f.returnResult(g);
    const view = await reviewAll(f, result);
    const item = view.items.find((i) => i.change.kind === "edited")!;
    const choices = [{ itemId: item.itemId, decision: "apply" as const, remove: false }];
    f.desktop.link.holdApplyReceipt();
    const pending = f.apply(view, choices).catch(() => undefined);
    await expect.poll(f.desktop.link.receiptPending, { timeout: 20000, intervals: [20, 50, 75] }).toBe(true);
    const path = join(f.source, "note.txt");
    expect(readFileSync(path, "utf8")).toBe("Reviewed server edit.\n");
    const next = "A later save must stay here.\n";
    writeFileSync(path, next);
    await f.desktop.crashOrigin();
    await pending;
    await expect.poll(async () => (await localStatus(f.main()))?.connected, settle).toBe(true);
    expect((await f.apply(view, choices)).kind).toBe("refused");
    const again = await f.review(result);
    expect(again.items.find((i) => i.itemId === item.itemId)?.status).toBe("applied");
    expect(readFileSync(path, "utf8")).toBe(next);
    await f.proveRetirement();
  } finally {
    await f.close();
  }
});

for (const transport of ["archive", "git"] as const) {
  for (const width of [390, 1440] as const) {
    test("captures · " + transport + " · " + width, async () => {
      test.setTimeout(360000);
      const f = await folderServer(transport, test.info(), { grant: true });
      try {
        await captureNativeFolders(f, width, transport);
      } finally {
        await f.close();
      }
    });
  }
}
