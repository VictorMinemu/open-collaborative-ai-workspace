import { createHash, randomUUID } from "node:crypto";
import { type APIRequestContext, type Browser, expect, type Page, type Request } from "@playwright/test";
import { MessagePage } from "../../packages/contracts/src/chat.ts";
import { MeResponse } from "../../packages/contracts/src/identity.ts";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions.ts";
import {
  PostArtifactResultRequest,
  PostArtifactResultResponse,
  type SessionArtifactItem,
  SessionArtifactLink,
  SessionArtifactList,
  SessionArtifactPublishRequest,
  SessionArtifactTransferStatus,
} from "../../packages/contracts/src/session-artifacts.ts";
import { WorkApproval, WorkPrompt } from "../../packages/contracts/src/work-session.ts";
import { backendForArtifacts, ok } from "./artifact-actors.ts";
import { assertPublication, openArtifactFiles } from "./artifact-browser.ts";
import type { QueuedTurn, Scene } from "./artifact-desktop.ts";
import { assertArtifactProof } from "./artifact-proof.ts";
import { artifactCounts } from "./artifact-receipts.ts";

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid multiplayer rehearsal");
}

type Pending = {
  session: string;
  device: string;
  attempt: string;
  first: string;
  next: string;
  firstAuthor: string;
  nextAuthor: string;
  queued: number;
  dispatched: boolean;
  messageSeq: number;
  firstSeq: number;
};

export function assertLiveQueue(state: {
  owner: string;
  controller: string;
  desktop: Pending;
  web: Pending;
  dispatches: readonly string[];
  writers: number;
}) {
  const { owner, controller, desktop, web, dispatches, writers } = state;
  check(owner && controller && owner !== controller && writers === 1);
  check(desktop.session && desktop.device && desktop.attempt && desktop.first && desktop.next);
  check(desktop.first !== desktop.next && dispatches.length === 1 && dispatches[0] === desktop.first);
  check(desktop.firstAuthor === owner && desktop.nextAuthor === controller);
  check(!desktop.dispatched && desktop.queued === 1);
  check(desktop.firstSeq > 0 && desktop.messageSeq > desktop.firstSeq);
  for (const key of Object.keys(desktop) as (keyof Pending)[]) check(desktop[key] === web[key]);
}

type Published = { channel: string; artifact: string; version: number };
type Delivery = Published & {
  steps: string[];
  approver: string;
  decision: string;
  denied: number;
  stale: number;
  dispatches: readonly string[];
  hostDigest: string;
  ownerDigest: string;
  controllerDigest: string;
  nonReaderStatus: number;
  revocationStatus: number;
  revokedBytes: number;
};
export function assertDelivery(
  live: Parameters<typeof assertLiveQueue>[0],
  receipt: Delivery,
  result: Published & { session: string },
) {
  assertLiveQueue(live);
  const { desktop, owner, controller } = live;
  const {
    steps,
    dispatches,
    approver,
    hostDigest,
    ownerDigest,
    controllerDigest,
    revocationStatus,
    revokedBytes,
  } = receipt;
  check(steps.length === 10 && steps.every((s, i) => s === "A" + (i + 1)));
  check(approver === owner && receipt.decision === owner && receipt.denied === 403 && receipt.stale === 409);
  check(dispatches.length === 2 && dispatches[0] === desktop.first && dispatches[1] === desktop.next);
  check(/^[a-f0-9]{64}$/u.test(hostDigest) && ownerDigest === hostDigest && controllerDigest === hostDigest);
  check(result.session === desktop.session && result.channel && result.channel === receipt.channel);
  check(
    result.artifact &&
      result.artifact === receipt.artifact &&
      result.version === receipt.version &&
      result.version > 0,
  );
  check(receipt.nonReaderStatus === 404 && revocationStatus === 404 && revokedBytes === 0);
  return {
    caseId: "A",
    steps,
    ownerId: owner,
    controllerId: controller,
    approverId: approver,
    approvalClient: "web",
    sessionId: desktop.session,
    hostDigest,
    ownerDigest,
    controllerDigest,
    revocationStatus,
    revokedBytes,
  };
}

export async function runScenarioA(browser: Browser, width: 1440 | 390) {
  assertArtifactProof("compose");
  check(width === 390 || width === 1440);
  const { withArtifactDesktop, queueDesktopTurn, prepareArtifactStorage, grantArtifactFiles } = await import(
    "./artifact-desktop.ts"
  );
  const receipt = await withArtifactDesktop(browser, "compose", width, async (scene) => {
    const { team, host, defer, unitId } = scene;
    const setup = { profile: "compose" as const, admin: team.admin, defer };
    const channel = await backendForArtifacts(team, defer);
    await prepareArtifactStorage(setup);
    await grantArtifactFiles({
      ...setup,
      unitId,
      subjectId: team.owner.me.user.id,
      permissions: [G.FILES_VIEW, G.FILES_REQUEST, G.FILES_SHARE, G.FILES_DOWNLOAD],
    });
    const turn = await queueDesktopTurn(scene);
    assertLiveQueue(turn.live);
    turn.steps.push("A5");
    // The Desktop remains open and the signed daemon stays connected.
    // All owner actions from here on use the separate browser login.
    const decision = await approveOnWeb(scene, turn);
    const item = await publish(scene, turn);
    const hashes = await downloads(scene, turn, item);
    const { result, ...posted } = await postCheckedResult(scene, turn, item, channel);
    const evidence = assertDelivery(
      turn.live,
      {
        ...decision,
        ...hashes,
        ...posted,
        dispatches: host.recorder.dispatches,
        steps: turn.steps,
        channel,
        artifact: item.artifactId,
        version: item.version,
      },
      result,
    );
    await denialControl(scene, turn);
    await host.verify();
    return evidence;
  });
  return { ...receipt, cleanup: true };
}

const deadline = { timeout: 30_000 };
async function approveOnWeb({ team, host, ...rest }: Scene, turn: QueuedTurn) {
  const { approveDesktopTurn } = await import("./artifact-desktop.ts");
  const { owner, alex, approver, origin } = team;
  await host.verify();
  check(host.recorder.activeTurns() === 1 && !host.recorder.resultDigest);
  turn.steps.push("A6");
  let denied = 0;
  const endpoint = (approval: string) => origin + turn.path + "/approvals/" + approval;
  const decision = await approveDesktopTurn({ team, host, ...rest }, turn, async (approval) => {
    const current = MeResponse.parse(
      await ok(await approver.context.request.get(origin + "/api/v1/me", { maxRedirects: 0 })),
    );
    check(current.user.id === owner.me.user.id && current.sessionId === approver.me.sessionId);
    const reject = await alex.context.request.post(endpoint(approval), {
      headers: { origin },
      data: { decision: "once" },
      maxRedirects: 0,
    });
    denied = reject.status();
    await reject.dispose();
    check(denied === 403);
    const pending = (await turn.detail(approver.context.request)).approvals;
    check(pending.length === 1 && pending[0]?.id === approval && pending[0].status === "pending");
    check(!host.recorder.resultDigest && host.recorder.activeTurns() === 1);
  });
  check(decision === owner.me.user.id);
  turn.steps.push("A7");
  const duplicate = await approver.context.request.post(endpoint(turn.before.approval), {
    headers: { origin },
    data: { decision: "deny" },
    maxRedirects: 0,
  });
  const stale = duplicate.status();
  await duplicate.dispose();
  check(stale === 409);
  const actual = await turn.detail(approver.context.request);
  check(
    actual.approvals.length === 1 &&
      actual.approvals[0]?.status === "approved" &&
      actual.approvals[0].decision === "once",
  );
  check(actual.session.status === "idle" && host.recorder.activeTurns() === 0 && host.recorder.finished);
  check(host.recorder.dispatches.length === 2 && host.recorder.resultDigest);
  turn.steps.push("A8");
  return { approver: approver.me.user.id, decision, denied, stale };
}

async function currentFiles(scene: Scene, turn: QueuedTurn) {
  return SessionArtifactList.parse(await ok(await scene.team.owner.api.get(turn.path + "/artifacts"))).items;
}

async function publish(scene: Scene, turn: QueuedTurn) {
  const { owner, alex, approver, origin } = scene.team;
  const { page } = approver;
  const file = "artifact.txt";
  const path = turn.path + "/artifacts";
  const files = await openArtifactFiles(page);
  const checkout = page.getByTestId("files-panel");
  await checkout.getByRole("searchbox", { name: "Search files" }).fill(file, deadline);
  await checkout.getByRole("button", { name: file, exact: true }).press("Enter", deadline);
  await expect(checkout.getByRole("status").filter({ hasText: "Selected file" })).toBeVisible(deadline);
  await checkout.getByRole("button", { name: "Share file", exact: true }).press("Enter", deadline);
  const group = checkout.getByRole("group", { name: "Choose recipients" });
  const choice = group.getByRole("checkbox", { name: new RegExp(alex.me.user.id, "u") });
  const selected = group.getByRole("checkbox", { checked: true });
  const confirm = checkout.getByRole("button", { name: "Confirm share", exact: true });
  await expect(selected).toHaveCount(0);
  await expect(confirm).toBeDisabled();
  await choice.press("Space", deadline);
  await expect(choice).toBeChecked();
  await expect(selected).toHaveCount(1);
  check((await currentFiles(scene, turn)).length === 0);
  let requests = 0;
  const count = (request: Request) => {
    if (request.method() === "POST" && request.url() === origin + path) requests++;
  };
  page.on("request", count);
  try {
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && r.url() === origin + path, deadline),
      confirm.press("Enter", deadline),
    ]);
    const command = SessionArtifactPublishRequest.parse(response.request().postDataJSON());
    check(
      response.status() === 202 &&
        command.recipientIds.length === 1 &&
        command.recipientIds[0] === alex.me.user.id,
    );
    const pending = SessionArtifactTransferStatus.parse(await response.json());
    check(pending.status === "pending");
    await expect(files.getByRole("heading", { name: file, exact: true })).toBeVisible(deadline);
    const status = SessionArtifactTransferStatus.parse(
      await ok(await owner.api.get(path + "/transfers/" + pending.transferId)),
    );
    const items = await currentFiles(scene, turn);
    const item = items[0];
    check(items.length === 1 && item?.filename === file && item.canShare && item.canDownload);
    check(
      status.status === "published" &&
        status.transferId === pending.transferId &&
        status.artifactId === item.artifactId,
    );
    check(
      item.shares?.length === 1 &&
        item.shares[0]?.recipientId === alex.me.user.id &&
        item.shares[0].state === "active",
    );
    const ref = {
      operationId: command.operationId,
      transferId: pending.transferId,
      sessionId: turn.session,
      artifactId: item.artifactId,
      ownerId: owner.me.user.id,
      recipientId: alex.me.user.id,
    };
    const counts = await artifactCounts(ref);
    assertPublication({ ...counts, ...ref, requests }, command.operationId, status.transferId);
    return item;
  } finally {
    page.off("request", count);
  }
}

async function download(page: Page, item: SessionArtifactItem) {
  const files = await openArtifactFiles(page);
  await expect(files.getByRole("heading", { name: item.filename, exact: true })).toBeVisible(deadline);
  const [file] = await Promise.all([
    page.waitForEvent("download", deadline),
    files.getByRole("button", { name: "Download", exact: true }).press("Enter", deadline),
  ]);
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const data of await file.createReadStream()) {
      check(Buffer.isBuffer(data));
      size += data.length;
      check(size <= item.sizeBytes);
      hash.update(data);
    }
    check(size > 0 && size === item.sizeBytes && (await file.failure()) === null);
    return hash.digest("hex");
  } finally {
    await file.delete();
  }
}

async function issue(
  scene: Scene,
  turn: QueuedTurn,
  item: SessionArtifactItem,
  api: APIRequestContext,
  result?: PostArtifactResultResponse,
  action: "preview" | "download" = "download",
) {
  const { origin } = scene.team;
  const url = origin + turn.path + "/artifacts/" + item.artifactId + "/links";
  const res = await api.post(url, {
    headers: { origin },
    maxRedirects: 0,
    data: {
      action,
      version: item.version,
      ...(result ? { origin: result } : {}),
    },
  });
  try {
    if (res.status() !== 200) return { status: res.status() };
    const parsed = SessionArtifactLink.safeParse(await res.json());
    check(parsed.success);
    return { status: 200, link: parsed.data };
  } finally {
    await res.dispose();
  }
}

async function downloads(scene: Scene, turn: QueuedTurn, item: SessionArtifactItem) {
  const { grantArtifactFiles } = await import("./artifact-desktop.ts");
  const { alex, approver, admin } = scene.team;
  const files = await openArtifactFiles(alex.page);
  await expect(files.getByRole("heading", { name: item.filename, exact: true })).toBeVisible(deadline);
  await expect(files.getByRole("button", { name: "Download", exact: true })).toHaveCount(0);
  check((await issue(scene, turn, item, alex.context.request)).status === 404);
  await grantArtifactFiles({
    profile: "compose",
    admin,
    defer: scene.defer,
    subjectId: alex.me.user.id,
    unitId: scene.unitId,
    permissions: [G.FILES_DOWNLOAD],
  });
  await alex.page.goto(turn.url);
  await expect(alex.page.getByTestId("session-view")).toBeVisible(deadline);
  const rights = (await turn.detail(alex.context.request)).viewerCan;
  check(rights);
  check(rights.includes(G.PROMPT) && rights.includes(G.QUEUE) && rights.includes(G.FILES_VIEW));
  check(!rights.includes(G.FULL_CONTROL) && !rights.includes(G.FILES_SHARE) && !rights.includes(G.APPROVE));
  check(!rights.includes("work_session.archive") && !rights.includes("work_session.visibility"));
  const hostDigest = scene.host.recorder.resultDigest;
  const ownerDigest = await download(approver.page, item);
  const controllerDigest = await download(alex.page, item);
  check(hostDigest && ownerDigest === hostDigest && controllerDigest === hostDigest);
  turn.steps.push("A9");
  return { hostDigest, ownerDigest, controllerDigest };
}

async function postCheckedResult(scene: Scene, turn: QueuedTurn, item: SessionArtifactItem, channel: string) {
  const { owner, alex, approver, nonReader, origin } = scene.team;
  const { page } = approver;
  const history = async (api: APIRequestContext) =>
    MessagePage.parse(
      await ok(await api.get(origin + "/api/v1/conversations/" + channel + "/messages", { maxRedirects: 0 })),
    ).messages;
  const before = await history(owner.api);
  const files = await openArtifactFiles(page);
  await files.getByRole("button", { name: "Post result", exact: true }).press("Enter", deadline);
  const picker = files.getByRole("group", { name: "Post a result" });
  await picker.getByRole("combobox", { name: "Channel", exact: true }).selectOption(channel, deadline);
  await picker.getByRole("button", { name: "Review destination", exact: true }).press("Enter", deadline);
  await expect(picker).toContainText("#backend · " + channel, deadline);
  const endpoint = origin + turn.path + "/artifacts/" + item.artifactId + "/result";
  const [posted] = await Promise.all([
    page.waitForResponse((r) => r.url() === endpoint && r.request().method() === "POST", deadline),
    picker.getByRole("button", { name: "Confirm post", exact: true }).press("Enter", deadline),
  ]);
  check(posted.status() === 200);
  const body = PostArtifactResultRequest.parse(posted.request().postDataJSON());
  check(
    body.expectedArtifactVersion === item.version &&
      body.destination.kind === "channel" &&
      body.destination.conversationId === channel,
  );
  const ack = PostArtifactResultResponse.parse(await posted.json());
  const messages = await history(alex.context.request);
  const message = messages.find((m) => m.id === ack.messageId);
  check(messages.length === before.length + 1 && message && !before.some((m) => m.id === message.id));
  check(message.conversationId === channel && message.threadId === null && !message.attachments?.length);
  check(message.card?.platformOwned && message.card.kind === "artifact");
  const card = message.card.workCard;
  check(
    card?.kind === "result" && card.generation === ack.generation && card.initiatorId === owner.me.user.id,
  );
  check(
    card.sessionId === turn.session &&
      card.artifactId === item.artifactId &&
      card.artifactVersion === item.version,
  );
  const unrelated = (await history(nonReader.api)).find((m) => m.id === ack.messageId);
  check(
    unrelated && unrelated.body === "Work Zone update" && !unrelated.card && !unrelated.attachments?.length,
  );
  check((await nonReader.api.get(turn.path)).status() === 404);
  check((await issue(scene, turn, item, nonReader.api, ack, "preview")).status === 404);
  const nonReaderStatus = (await issue(scene, turn, item, nonReader.api, ack)).status;
  check(nonReaderStatus === 404);
  const share = item.shares?.[0];
  const current = async () =>
    (await currentFiles(scene, turn)).find(
      (i) => i.artifactId === item.artifactId && i.version === item.version,
    );
  const same = (await current())?.shares;
  check(
    share &&
      same?.length === 1 &&
      same[0]?.shareId === share.shareId &&
      same[0].generation === share.generation &&
      same[0].state === "active",
  );
  turn.steps.push("A10");

  // Probe one authorized byte first. Reuse that same in-memory result link
  // after withdrawal, while the login, grant and link lifetime still hold.
  const issued = await issue(scene, turn, item, alex.context.request, ack);
  check(issued.status === 200 && issued.link);
  const expires = Date.parse(issued.link.expiresAt);
  const probe = () =>
    alex.page.evaluate(async (url) => {
      const response = await fetch(url, {
        cache: "no-store",
        redirect: "error",
        credentials: "same-origin",
        referrerPolicy: "no-referrer",
        headers: { Range: "bytes=0-0" },
      });
      const binary = response.headers.get("content-type")?.startsWith("application/octet-stream") === true;
      if (!response.ok && !binary) {
        await response.body?.cancel();
        return { status: response.status, bytes: 0, binary };
      }
      const data = new Uint8Array(await response.arrayBuffer());
      const bytes = data.length;
      data.fill(0);
      return { status: response.status, bytes, binary };
    }, issued.link.url);
  const allowed = await probe();
  check(allowed.status === 206 && allowed.binary && allowed.bytes === 1);
  const select = files.getByRole("combobox", { name: new RegExp(item.version.toString(), "u") });
  if (!(await select.isVisible()))
    await files.getByText("Manage access", { exact: true }).press("Enter", deadline);
  await select.selectOption(alex.me.user.id, deadline);
  await files.getByRole("button", { name: "Revoke access", exact: true }).press("Enter", deadline);
  await expect
    .poll(
      async () =>
        (await current())?.shares?.some(
          (s) =>
            s.shareId === share.shareId &&
            s.recipientId === alex.me.user.id &&
            s.generation === share.generation &&
            s.state === "revoked",
        ),
      deadline,
    )
    .toBe(true);
  const revoked = await probe();
  check(Date.now() < expires && !revoked.binary && revoked.status === 404 && revoked.bytes === 0);
  check((await issue(scene, turn, item, alex.context.request, ack)).status === 404);
  check((await issue(scene, turn, item, alex.context.request)).status === 404);
  check((await issue(scene, turn, item, approver.context.request, ack)).status === 200);
  return {
    result: {
      session: card.sessionId,
      channel: message.conversationId,
      artifact: card.artifactId,
      version: card.artifactVersion,
    },
    nonReaderStatus,
    revocationStatus: revoked.status,
    revokedBytes: revoked.bytes,
  };
}

// This third turn is deliberately outside the ten positive steps. It must
// reach its own host decision and must leave the approved result unchanged.
async function denialControl(scene: Scene, turn: QueuedTurn) {
  const { origin, approver, owner } = scene.team;
  const { recorder } = scene.host;
  const api = approver.context.request;
  recorder.armDenial();
  const operationId = randomUUID();
  const prompt = WorkPrompt.parse(
    await ok(
      await api.post(origin + turn.path + "/prompts", {
        headers: { origin },
        maxRedirects: 0,
        data: { operationId, body: "Check a separate operation." },
      }),
    ),
  );
  check(
    prompt.operationId === operationId &&
      prompt.authorUserId === owner.me.user.id &&
      prompt.workSessionId === turn.session,
  );
  check(prompt.id !== turn.first.id && prompt.id !== turn.next.id);
  await expect
    .poll(async () => {
      const current = await turn.detail(api);
      const pending = current.approvals.filter((a) => a.status === "pending");
      return (
        current.prompts.some((p) => p.id === prompt.id && p.status === "running") &&
        pending.length === 1 &&
        pending[0]?.id === recorder.denialRequest &&
        pending[0]?.canDecide &&
        pending[0].request.tool === "Write" &&
        pending[0].request.paths.length === 1 &&
        pending[0].request.paths[0] === "control.txt"
      );
    }, deadline)
    .toBe(true);
  const control = recorder.denialRequest;
  check(control && control !== turn.before.approval);
  const denied = WorkApproval.parse(
    await ok(
      await api.post(origin + turn.path + "/approvals/" + control, {
        headers: { origin },
        maxRedirects: 0,
        data: { decision: "deny" },
      }),
    ),
  );
  check(
    denied.id === control &&
      denied.workSessionId === turn.session &&
      denied.decision === "deny" &&
      denied.status === "denied",
  );
  check(denied.decidedBy === owner.me.user.id);
  await expect
    .poll(async () => {
      const finished = await turn.detail(api);
      return (
        finished.prompts.length === 3 &&
        finished.prompts.some((p) => p.id === prompt.id && p.status === "failed") &&
        finished.events.filter(
          ({ event }) =>
            event.type === "approval.resolved" && event.approvalId === control && event.decision === "deny",
        ).length === 1
      );
    }, deadline)
    .toBe(true);
  recorder.verifyDenial(prompt.id, control);
  check(recorder.dispatches.length === 3 && recorder.dispatches[2] === prompt.id);
  check((await currentFiles(scene, turn)).length === 1);
}
