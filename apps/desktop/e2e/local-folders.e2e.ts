import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { asSuperuser } from "../../../e2e/support/superuser";
import {
  choose,
  dialogState,
  finishDialog,
  localStatus,
  manage,
  packagedFolders,
  routePicker,
} from "./support/local-folders";
import { installedPath, installedSignIn, installedSignOut } from "./support/workspace-application";

const alias = "Project files";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
test.describe.configure({ mode: "serial", timeout: 240000 });
test("choose a private folder in the packaged desktop", async () => {
  const f = await packagedFolders();
  const { users, main, source, app } = f;
  try {
    const intent = { kind: "choose" as const, alias };
    await routePicker(app, source, "cancel");
    expect(await choose(main, intent)).toEqual({ kind: "refused", code: "cancelled" });
    expect(await dialogState(app)).toMatchObject({ opened: 1, confirmed: 0, valid: true });
    await routePicker(app, source, "decline");
    expect(await choose(main, intent)).toEqual({ kind: "refused", code: "cancelled" });
    expect((await localStatus(main))?.local).toEqual([]);
    await routePicker(app, source, "wait");
    const changing = choose(main, intent).catch(() => ({ kind: "refused" as const }));
    await expect.poll(async () => (await dialogState(app)).waiting).toBe(true);
    await installedSignOut(main);
    await users.peer.signIn((account) => installedSignIn(main, account));
    await finishDialog(app);
    expect((await changing).kind).toBe("refused");
    await installedSignOut(main);
    await users.owner.signIn((account) => installedSignIn(main, account));
    await installedPath(main, "/settings/devices");
    await expect.poll(() => localStatus(main).then((s) => s?.local)).toEqual([]);
    await routePicker(app, source, "choose");
    await main.getByRole("button", { name: "Local folders" }).click();
    await main.getByRole("button", { name: "Add folder" }).click();
    const dialog = main.getByRole("dialog");
    await expect(dialog.getByText("Keep private")).toBeVisible();
    await dialog.getByRole("button", { name: "Review access" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(main.getByText(alias, { exact: true })).toBeVisible();
    expect(await dialogState(app)).toMatchObject({ opened: 1, confirmed: 1, valid: true });
    const device = await localStatus(main);
    expect(device?.local).toMatchObject([{ revision: 1, grants: [], pendingSync: false }]);
    const list = await users.owner.api.get("/api/v1/local-folders");
    expect((await list.json()).folders).toMatchObject([{ alias, revision: 1, grants: [] }]);
    const detachedReady = app.waitForEvent("window");
    await main.evaluate((id) => window.ocwDesktop.openChatWindow!(id), users.bot.dmId);
    const detached = await detachedReady;
    await detached.waitForLoadState("domcontentloaded");
    // This document has no native actions, including the two folder requests.
    await expect(detached).toHaveURL("ocw-app://workspace/login");
    expect(
      await detached.evaluate(() => ["ocwWorkspace" in window, "ocwDesktop" in window, "ocwQuick" in window]),
    ).toEqual([true, false, false]);
    expect(
      await detached.evaluate(() => [
        typeof window.ocwDesktop?.chooseLocalFolder,
        typeof window.ocwDesktop?.manageLocalFolder,
      ]),
    ).toEqual(["undefined", "undefined"]);
    await detached.close();
    await f.recheck();
    const second = await f.restart(async (reopened, adopted) => {
      await routePicker(adopted, source, "decline");
      expect(await localStatus(reopened)).toBeNull();
      expect(await choose(reopened, intent)).toEqual({ kind: "refused", code: "unavailable" });
      expect(await dialogState(adopted)).toMatchObject({ opened: 0, confirmed: 0, valid: true });
    });
    expect((await localStatus(second))?.local).toEqual(device?.local);
    const existing = device?.local[0];
    if (!existing) throw Error("Original registration missing");
    const change = {
      kind: "manage" as const,
      folderId: existing.folderId,
      revision: existing.revision,
      agentId: users.bot.id,
      grant: { agentId: users.bot.id, requesterId: users.owner.id, rights: ["read" as const] },
    };
    const restored = f.currentApp();
    await routePicker(restored, source, "decline");
    expect(await manage(second, change)).toEqual({ kind: "refused", code: "cancelled" });
    expect((await localStatus(second))?.local).toEqual(device?.local);
    await routePicker(restored, source, "choose");
    expect(await manage(second, change)).toMatchObject({ kind: "saved", revision: 2, pendingSync: false });
    expect(await dialogState(restored)).toMatchObject({ opened: 0, confirmed: 1, valid: true });
    expect((await localStatus(second))?.local).toMatchObject([{ revision: 2, grants: [change.grant] }]);
    expect(readFileSync(join(source, "note.txt"), "utf8")).toBe(f.original);
    await f.recheck();
  } finally {
    await f.close();
  }
});

test("list, read, search and approve an exact edit, then narrow offline and revoke", async () => {
  const f = await packagedFolders();
  const { users, main, app, source, original } = f;
  const { owner, peer, bot, other, execute, cell } = users;
  try {
    await routePicker(app, source, "choose");
    const grant = {
      agentId: bot.id,
      requesterId: owner.id,
      rights: ["list" as const, "read" as const, "search" as const, "write" as const],
    };
    const saved = await choose(main, { kind: "choose", alias, grant });
    if (saved.kind !== "saved") throw new Error("Native folder registration was refused");
    const { folderId } = saved;
    const path = "note.txt",
      target = { kind: "root" };
    const initial = await execute([
      { op: "list" },
      { op: "list", folderId, target },
      { op: "read", folderId, path },
      { op: "search", folderId, target, query: "synthetic" },
    ]);
    expect(initial.results).toMatchObject([
      { kind: "roots", folders: [{ alias, folderId }] },
      { kind: "list", entries: [{ path }] },
      { kind: "read", path, text: original, sha256: digest(original) },
      { kind: "search", matches: [{ path }] },
    ]);
    expect((await execute([{ op: "list" }], peer, other)).results).toEqual([]);
    const edited = "The revised synthetic note.\n";
    const proposal = {
      op: "write",
      folderId,
      path,
      before: { kind: "existing", sha256: digest(original) },
      text: edited,
    };
    const tainted = await execute([{ op: "read", folderId, path }, proposal]);
    expect(tainted.results).toMatchObject([{ kind: "read" }, { kind: "refused" }]);
    const propose = async (call: typeof proposal) => {
      const answer = (await execute([call])).results[0];
      if (answer?.kind !== "approval") throw new Error("Expected a fresh exact approval");
      const id = answer.approval.id;
      const hidden = await peer.api.get("/api/v1/approvals/" + id);
      expect(hidden.ok()).toBe(false);
      await installedPath(main, "/approvals/" + id);
      await expect(main.getByTestId("approval-approve")).toBeDisabled();
      await main.getByRole("button", { name: "Review file" }).click();
    };
    await propose(proposal);
    const comparison = main.getByTestId("folder-write-comparison");
    await expect(comparison.getByLabel("Original")).toHaveText(original);
    await expect(comparison.getByLabel("Proposed")).toHaveText(edited);
    await expect(main.getByText(/For this task|For one hour|Always allow/)).toHaveCount(0);
    await main.getByTestId("approval-approve").click();
    await main.getByTestId("approval-confirm-submit").click();
    const note = join(source, path);
    await expect.poll(() => readFileSync(note, "utf8"), { timeout: 30000 }).toBe(edited);
    expect(cell.folderRequests.filter((x) => x.result.kind === "write")).toHaveLength(1);
    const newer = "Saved while reviewing.\n";
    const next = {
      ...proposal,
      before: { kind: "existing", sha256: digest(edited) },
      text: "A new proposal.",
    };
    writeFileSync(note, newer);
    await propose(next);
    await expect(main.getByText("This file changed. Read it again before proposing an edit.")).toBeVisible();
    await expect(main.getByTestId("approval-approve")).toBeDisabled();
    await expect(main.getByTestId("approval-deny")).toBeEnabled();
    expect(readFileSync(note, "utf8")).toBe(newer);
    await f.recheck();
    const current = await localStatus(main);
    const audit = await asSuperuser(
      "select user_id,agent_id,device_id,action,result,metadata from app.audit_events where resource_id=$1 and action='local_folder.write' and result='success'",
      [folderId],
    );
    expect(audit.rows).toMatchObject([{ user_id: owner.id, agent_id: bot.id, device_id: current?.deviceId }]);
    for (const text of [path, source, alias, original, edited])
      expect(JSON.stringify(audit.rows).includes(text)).toBe(false);
    await installedPath(main, "/settings/devices");
    await expect.poll(() => localStatus(main).then((s) => s?.connected)).toBe(true);
    await routePicker(app, source, "choose");
    f.link.disconnect();
    await expect
      .poll(async () =>
        (await owner.api.get("/api/v1/local-folders")).json().then((b) => b.folders[0].online),
      )
      .toBe(false);
    const removed = await manage(main, {
      kind: "manage",
      folderId,
      revision: 1,
      agentId: bot.id,
      grant: null,
    });
    expect(removed).toMatchObject({ kind: "saved", pendingSync: true });
    f.link.reconnect();
    await expect
      .poll(() => localStatus(main).then((s) => s?.local[0]), { timeout: 60000 })
      .toMatchObject({ grants: [], pendingSync: false });
    expect((await execute([{ op: "list" }])).results).toEqual([]);
    const state = (await localStatus(main))?.local[0];
    const revoked = await owner.api.delete("/api/v1/local-folders/" + folderId, {
      data: { revision: state?.revision },
    });
    expect(revoked.ok()).toBe(true);
    expect(readFileSync(note, "utf8")).toBe(newer);
  } finally {
    await f.close();
  }
});
