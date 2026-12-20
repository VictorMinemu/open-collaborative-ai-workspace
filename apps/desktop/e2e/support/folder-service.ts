import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  DeviceGrant,
  DeviceList,
  type FolderSessionStatus,
  FolderSessionStatusList,
  WorkSessionDetail,
} from "@ocw/contracts";
import {
  type FolderComparison,
  type FolderComparisonItem,
  FolderDestinations,
  type FolderExportSelection,
  type FolderSelection,
} from "@ocw/contracts/folder-native";
import { expect, type TestInfo } from "@playwright/test";
import { syntheticFolderPool } from "../../../../e2e/support/local-folders";
import { trustedGit } from "../../../local-runtime/src/local-folders/git-source";
import { startLinuxFolderService } from "./folder-linux";
import { choose, dialogState, localStatus, packagedFolders, routePicker } from "./local-folders";

const sessions = "/api/v1/local-folders/sessions";
const sessionPath = (s: FolderSessionStatus) => "/api/v1/work-sessions/" + s.sessionId;
const wait = { timeout: 60000, intervals: [200, 500, 1000] };
type Generation = Pick<FolderSessionStatus, "preparationId" | "generation">;

async function syntheticGit(source: string) {
  const home = mkdtempSync(join(dirname(source), "git-"));
  const { bin } = await trustedGit(home, Date.now() + 10000);
  const git = (...args: string[]) =>
    execFileSync(bin, args, {
      cwd: source,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10000,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin",
        LANG: "C",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    });
  git("init", "--quiet", "-b", "main", "--template=");
  git("add", "--", "note.txt", "move.txt", "remove.txt");
  git(
    "-c",
    "user.name=Sam",
    "-c",
    "user.email=sam@example.test",
    "commit",
    "--quiet",
    "-m",
    "Synthetic baseline",
  );
  return git("rev-parse", "HEAD").trim();
}

export async function folderServer(
  transport: "git" | "archive",
  info: TestInfo,
  options: { shared?: boolean; grant?: boolean } = {},
) {
  const desktop = await packagedFolders();
  const { users, source, original } = desktop;
  const { owner, peer, admin } = users;
  const { api } = owner;
  let main = desktop.main;
  const app = desktop.currentApp;
  let guest: Awaited<ReturnType<typeof startLinuxFolderService>> | undefined;
  const close = async () => {
    try {
      await guest?.close();
    } finally {
      await desktop.close();
    }
  };
  const record = (label: string, value: object) =>
    info.attach(label, { contentType: "application/json", body: Buffer.from(JSON.stringify(value)) });
  try {
    for (const [name, text] of [
      ["move.txt", "Keep these bytes when renaming.\n"],
      ["remove.txt", "This synthetic text may be removed.\n"],
    ] as const)
      writeFileSync(join(source, name), text, { flag: "wx", mode: 0o600 });
    const commit = transport === "git" ? await syntheticGit(source) : undefined;
    await syntheticFolderPool(admin);
    const operator = options.shared ? peer : owner;
    const linux = await startLinuxFolderService(operator.api, info);
    guest = linux;
    if (options.shared) {
      const active = async () => {
        const list = await operator.api.get("/api/v1/devices");
        expect(list.ok()).toBe(true);
        return DeviceList.parse(await list.json()).devices.find(
          (d) => d.name === linux.name && d.hostKind === "service" && d.status === "online",
        );
      };
      await expect.poll(async () => !!(await active()), wait).toBe(true);
      const share = await operator.api.put(
        "/api/v1/devices/" + (await active())!.id + "/grants/user/" + owner.id,
        { data: { maxMode: "default" } },
      );
      expect(share.ok()).toBe(true);
      expect(DeviceGrant.parse(await share.json())).toMatchObject({
        principalKind: "user",
        principalId: owner.id,
        maxMode: "default",
      });
    }
    const grant = options.grant
      ? {
          agentId: users.bot.id,
          requesterId: owner.id,
          rights: ["list" as const, "read" as const, "write" as const],
        }
      : undefined;
    await routePicker(app(), source, "choose");
    const registered = await choose(main, {
      kind: "choose",
      alias: "Release notes",
      ...(grant ? { grant } : {}),
    });
    if (registered.kind !== "saved") throw Error("Registration refused: " + registered.code);
    const { folderId, revision } = registered;
    const device = await localStatus(main);
    if (!device) throw Error("Missing native device identity");
    const originDeviceId = device.deviceId;
    expect(device.local).toMatchObject([
      { folderId, revision, grants: grant ? [grant] : [], pendingSync: false },
    ]);
    expect(await dialogState(app())).toMatchObject({ valid: true, opened: 1, confirmed: 1 });
    await record("Private folder confirmed", {
      folderId,
      revision,
      originDeviceId,
      ownerId: owner.id,
      botGrant: !!grant,
    });
    const destination = async () => {
      const answer = await api.get("/api/v1/local-folders/" + folderId + "/destinations");
      expect(answer.ok()).toBe(true);
      return FolderDestinations.parse(await answer.json()).destinations.find(
        (d) => d.runtime === "codex" && d.serviceName === linux.name,
      );
    };
    await expect
      .poll(async () => !!(await destination()), {
        ...wait,
        message: "Only an enrolled isolated service with a qualified adapter and model can be selected",
      })
      .toBe(true);
    const selected = (await destination())!;
    expect(selected.serviceOwnerId).toBe(operator.id);
    const serviceDeviceId = selected.serviceDeviceId;
    const selection = (): FolderExportSelection => ({
      startId: randomUUID(),
      folderId,
      revision,
      originDeviceId,
      serviceDeviceId,
      runtime: "codex",
      model: selected.models[0]!,
      source: transport === "git" ? { kind: "git", ref: "HEAD" } : { kind: "archive" },
    });
    const status = async (g: Generation) => {
      const res = await api.get(sessions);
      expect(res.ok()).toBe(true);
      return FolderSessionStatusList.parse(await res.json()).sessions.find(
        (row) => row.preparationId === g.preparationId && row.generation === g.generation,
      );
    };
    const preview = (input = selection()) =>
      main.evaluate((i) => window.ocwDesktop.previewFolderExport!(i), input);
    const start = async () => {
      const intent = selection();
      const review = await preview(intent);
      if (review.kind !== "preview") throw Error("Snapshot preview refused: " + review.code);
      expect(review.selection).toEqual(intent);
      expect(review.commit).toBe(commit);
      expect(review.files).toBe(3);
      expect(review.serviceOwnerId).toBe(operator.id);
      const { baseline, digest } = review;
      await record("Snapshot preview", {
        baseline,
        digest,
        commit,
        files: review.files,
        bytes: review.bytes,
        serviceDeviceId,
        originDeviceId,
      });
      await routePicker(app(), source, "choose", "transfer");
      const started = await main.evaluate((i) => window.ocwDesktop.confirmFolderExport!(i), {
        startId: intent.startId,
        digest,
      });
      expect(await dialogState(app())).toMatchObject({ valid: true, confirmed: 1, opened: 0 });
      if (started.kind !== "started") throw Error("Transfer refused: " + started.code);
      await record("Approved " + transport + " snapshot", {
        ...started,
        baseline,
        digest,
        commit,
        serviceDeviceId,
        originDeviceId,
      });
      return { ...started, baseline };
    };
    const details = async (s: FolderSessionStatus) => {
      const answer = await api.get(sessionPath(s));
      expect(answer.ok()).toBe(true);
      return WorkSessionDetail.parse(await answer.json());
    };
    const executing = async (g: Generation) => {
      await expect.poll(async () => (await status(g))?.phase, wait).toBe("executing");
      const s = (await status(g))!;
      expect(s.sessionId).toBeTruthy();
      await expect.poll(async () => (await details(s)).session.status, wait).toBe("idle");
      expect((await linux.status()).live).toBeGreaterThan(0);
      return s;
    };
    const proveAudience = async (s: FolderSessionStatus) => {
      const view = await details(s);
      expect(view.session).toMatchObject({
        createdBy: owner.id,
        projectName: "Private folder",
        teamProject: null,
        canArchive: false,
      });
      expect((await peer.api.get(sessionPath(s))).status()).toBe(404);
      const audit = await admin.get(sessionPath(s));
      expect(audit.ok()).toBe(true);
      expect((await audit.json()).viewerCan).toEqual([]);
      for (const reader of [peer.api, admin]) {
        const list = await reader.get(sessions);
        expect(list.ok()).toBe(true);
        expect(JSON.stringify(await list.json())).not.toContain(s.preparationId);
      }
      const response = await admin.post(sessionPath(s) + "/prompts", {
        data: { operationId: randomUUID(), body: "No editor permission" },
      });
      expect(response.status()).toBe(403);
      await record("Private session audience", {
        sessionId: s.sessionId,
        ownerId: owner.id,
        peer: 404,
        administratorRead: audit.status(),
        administratorPrompt: response.status(),
      });
    };
    const turn = async (s: FolderSessionStatus) => {
      const prompt = await api.post(sessionPath(s) + "/prompts", {
        data: { operationId: randomUUID(), body: "Run the synthetic folder edit." },
      });
      expect(prompt.ok()).toBe(true);
      await expect.poll(async () => (await details(s)).prompts.at(-1)?.status, wait).toBe("completed");
      const history = await details(s);
      expect(history.prompts.at(-1)?.authorUserId).toBe(owner.id);
      expect(JSON.stringify(history.events)).toContain("Synthetic changes ready.");
      const child = await linux.status();
      expect(child.workers).toBeGreaterThanOrEqual(3);
      await record("Prompt completed with active process group", child);
    };
    const closeSession = async (s: FolderSessionStatus, action: "return" | "discard" = "return") => {
      const res = await api.post(sessions + "/" + s.preparationId + "/close", {
        data: { generation: s.generation, sessionId: s.sessionId, action },
      });
      expect(res.ok()).toBe(true);
    };
    const released = async (g: Generation) => {
      await expect
        .poll(async () => {
          const row = await status(g);
          return row?.phase === "released" && !!row.originReleasedAt;
        }, wait)
        .toBe(true);
      const result = (await status(g))!;
      expect(result.releasedAt).toBeTruthy();
      await record("Stop and handoff acknowledged", result);
      return result;
    };
    const returnResult = async (s: FolderSessionStatus) => {
      await closeSession(s);
      return released(s);
    };
    const review = async (s: FolderSessionStatus) => {
      if (!s.resultId) throw Error("No result to review");
      const target = {
        preparationId: s.preparationId,
        generation: s.generation,
        originDeviceId,
        resultId: s.resultId,
      };
      const view = await main.evaluate((i) => window.ocwDesktop.compareFolderResult!(i), target);
      if (view.kind !== "comparison") throw Error("Comparison refused: " + view.code);
      expect(view.baseline).toBe(s.baseline);
      expect(view.folderId).toBe(folderId);
      await record("Result comparison", {
        target,
        baseline: view.baseline,
        digest: view.digest,
        items: view.items.map((i) => ({ itemId: i.itemId, kind: i.change.kind, status: i.status })),
      });
      return view;
    };
    const proof = ({ previewId, target, digest }: FolderComparison) => ({ previewId, target, digest });
    const inspect = async (v: FolderComparison, i: FolderComparisonItem) => {
      const file = await main.evaluate((request) => window.ocwDesktop.compareFolderFile!(request), {
        ...proof(v),
        itemId: i.itemId,
      });
      if (file.kind !== "comparison-file") throw Error("File comparison refused: " + file.code);
      const hash = (s: string | null) => (s === null ? null : createHash("sha256").update(s).digest("hex"));
      await record("Compared file hashes", {
        itemId: i.itemId,
        base: hash(file.base),
        local: hash(file.saved),
        returned: hash(file.returned),
      });
      return file;
    };
    const apply = async (
      v: FolderComparison,
      choices: FolderSelection["choices"],
      mode: "choose" | "decline" | "wait" = "choose",
    ) => {
      await routePicker(app(), source, mode, "apply");
      const result = await main.evaluate((request) => window.ocwDesktop.applyFolderSelection!(request), {
        ...proof(v),
        choices,
      });
      const observation = await dialogState(app());
      expect(observation.valid).toBe(true);
      if (result.kind === "applied-selection") expect(observation.confirmed).toBe(1);
      await record("Reviewed selection outcome", result);
      return result;
    };
    const restart = async () => {
      main = await desktop.restart();
      return main;
    };
    const proveRetirement = async () => {
      await expect.poll(async () => (await linux.status()).live, wait).toBe(0);
      expect((await linux.status()).workers).toBe(0);
      expect((await localStatus(main))?.ownerId).toBe(owner.id);
      await desktop.recheck();
    };
    return {
      desktop,
      main: () => main,
      linux,
      app,
      users,
      source,
      original,
      close,
      record,
      folderId,
      revision,
      originDeviceId,
      serviceDeviceId,
      selection,
      destination,
      status,
      preview,
      start,
      details,
      executing,
      proveAudience,
      turn,
      closeSession,
      released,
      returnResult,
      review,
      proof,
      inspect,
      apply,
      restart,
      proveRetirement,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
