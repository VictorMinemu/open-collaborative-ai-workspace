import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type APIResponse,
  expect,
  type Page,
  type Response,
  type TestInfo,
} from "@playwright/test";
import {
  AiChatGrant,
  AiChatGrantList,
  AiChatParticipants,
  AiChatSnapshot,
} from "../../packages/contracts/src/ai-chat.ts";
import { Id } from "../../packages/contracts/src/common.ts";
import { MeResponse } from "../../packages/contracts/src/identity.ts";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions.ts";
import {
  type PostArtifactResultRequest,
  PostArtifactResultResponse,
  type SessionArtifactItem,
  SessionArtifactLinkRequest,
  SessionArtifactList,
} from "../../packages/contracts/src/session-artifacts.ts";
import {
  WorkLaunchAction,
  WorkLaunchOpen,
  WorkLaunchRefresh,
  type WorkLaunchReview,
  workLaunchPrompt,
} from "../../packages/contracts/src/work-launch.ts";
import {
  StartFromReview,
  WorkAdmissionStatus,
  WorkSessionDetail,
  WorkSessionDraft,
  WorkSessionList,
} from "../../packages/contracts/src/work-session.ts";
import { type Defer, ok, withArtifactResources } from "./artifact-actors.ts";
import { assertArtifactProof } from "./artifact-proof.ts";
import { artifactChatCounts } from "./artifact-receipts.ts";
import {
  assertAiReturn,
  checkAiFileReview,
  checkLaunchWaiting,
  downloadArtifactCard,
  focusConfirmedLaunch,
  followFromCard,
  launchViewport,
  pendingWrite,
  previewArtifactCard,
  returnArtifactToOrigin,
  reviewLaunchWithKeys,
  soleLaunch,
} from "./launch-browser.ts";

type Original = { chatId: string; organizationId: string; ownerId: string; viewerId: string };
type Counts = Awaited<ReturnType<typeof artifactChatCounts>>;
type Replies = readonly [string, string, string];
type Entry = {
  id: string;
  organizationId: string;
  conversationId: string;
  threadId: string | null;
  seq: number;
  authorId: string | null;
  authorKind: string;
  mentions?: readonly { kind: string; id: string }[] | undefined;
  status: string;
  body: string;
  deletedAt?: string | null | undefined;
  generation?:
    | {
        id: string;
        requesterUserId?: string | undefined;
        status: string;
        backend: string;
        provider: string;
        modelId: string;
        attempt: number;
      }
    | undefined;
};

function check(value: unknown): asserts value {
  if (!value) throw new Error("Scenario B continuity check failed");
}
export function checkConversation(original: Original, rows: readonly Entry[], replies: Replies) {
  const { chatId, organizationId, ownerId, viewerId } = original;
  for (const id of [chatId, organizationId, ownerId, viewerId]) Id.parse(id);
  check(ownerId !== viewerId && rows.length === 7);
  const speakers = [ownerId, viewerId, ownerId];
  const prompts = ["Propose an architecture", "But we need multi-tenancy", "What about cost?"];
  const ids: string[] = [],
    answers: string[] = [];
  for (const [index, row] of rows.entries()) {
    check(
      row.conversationId === chatId &&
        row.organizationId === organizationId &&
        row.threadId === null &&
        !row.deletedAt,
    );
    check(Number.isSafeInteger(row.seq) && row.seq > (rows[index - 1]?.seq ?? 0));
    if (index === 2) {
      // Sharing writes one inert, attributed access notice between the solo and shared turns.
      check(row.authorKind === "system" && row.authorId === null && row.status === "sent" && !row.generation);
      check(
        row.mentions?.length === 1 && row.mentions[0]?.kind === "user" && row.mentions[0].id === viewerId,
      );
      check(row.body === "Víctor Ruiz shared this chat with Alex Kim · Can chat");
      continue;
    }
    const turn = Math.floor(ids.length / 2);
    ids.push(Id.parse(row.id));
    if (ids.length % 2 === 1) {
      check(
        row.authorKind === "user" &&
          row.authorId === speakers[turn] &&
          row.status === "sent" &&
          !row.generation &&
          row.body === prompts[turn],
      );
      continue;
    }
    const answer = row.generation;
    check(
      row.authorKind === "agent" &&
        row.authorId === null &&
        row.status === "completed" &&
        row.body === replies[turn],
    );
    check(
      answer &&
        answer.status === "completed" &&
        answer.attempt === 1 &&
        answer.requesterUserId === speakers[turn],
    );
    check(answer.backend === "mock" && answer.provider === "mock" && answer.modelId === "mock-1");
    answers.push(Id.parse(answer.id));
  }
  const notice = Id.parse(rows[2]?.id);
  check(new Set([...ids, notice]).size === 7 && new Set(answers).size === 3);
  // Independently expected first sentences of the six known, synthetic B1–B4 turns.
  return {
    ids,
    notice,
    answers,
    proposal:
      "Propose an architecture\nHi there!\nBut we need multi-tenancy\nHi Alex Kim!\nWhat about cost?\nHi Víctor Ruiz!",
  };
}

export function checkCounts(before: Counts, after: Counts) {
  for (const count of [before, after]) {
    check(
      count.generations === 3 && count.queued === 0 && Number.isSafeInteger(count.usage) && count.usage >= 3,
    );
  }
  check(after.usage === before.usage);
  return after.generations;
}

type Scenario = {
  admin: APIRequestContext;
  owner: Page;
  grantee: Page;
  info: TestInfo;
  viewerId: string;
  chatId: string;
  replies: Replies;
};
const base = "/api/v1";
const sessions = `${base}/work-sessions`;
const admissions = `${base}/work-admissions`;
const timeout = { timeout: 30_000 };
const task = "Summarize the deployment options for this workspace.";
const edited = "Compare tenant isolation and monthly cost for the architecture.";
const pathFor = (id: string) => `${base}/ai-chats/${id}`;
const sessionPath = (id: string) => `${sessions}/${id}`;
const sourceFor = (id: string) => ({ kind: "ai_chat" as const, conversationId: id });
const cardFor = (page: Page, id: string) =>
  page.locator(`[data-message-id="${id}"]`).getByRole("region", { name: "Work Zone update", exact: true });

function sameOperation(origin: string, path: string, method = "POST") {
  return (response: Response) => response.url() === origin + path && response.request().method() === method;
}
async function read(response: Response | APIResponse, status = 200): Promise<unknown> {
  expect(response.status()).toBe(status);
  return response.json();
}
async function me(api: APIRequestContext, origin = "") {
  return MeResponse.parse(await ok(await api.get(`${origin + base}/me`, { maxRedirects: 0 })));
}
async function identify(s: Scenario, defer: Defer) {
  const { apiAs } = await import("./actors.ts");
  const { ALEX } = await import("./chat.ts");
  const { ADMIN } = await import("../tests/env.ts");
  const { VICTOR } = await import("./ai-chat.ts");
  const origin = new URL(s.owner.url()).origin;
  check(
    origin === process.env.OCW_E2E_BASE_URL &&
      origin === process.env.OCW_E2E_API_URL &&
      origin.startsWith("https://"),
  );
  const viewerApi = await apiAs(ALEX);
  defer(() => viewerApi.dispose());
  const [victor, alex, admin, viewer] = await Promise.all([
    me(s.owner.context().request, origin),
    me(s.grantee.context().request, origin),
    me(s.admin),
    me(viewerApi),
  ]);
  check(
    victor.user.id === admin.user.id &&
      victor.user.email === ADMIN.email &&
      victor.user.name === VICTOR.name &&
      victor.organization.role === "admin",
  );
  check(
    alex.user.id === s.viewerId &&
      alex.user.id === viewer.user.id &&
      alex.user.email === ALEX.email &&
      alex.user.name === ALEX.name &&
      alex.organization.role === "developer",
  );
  const organizationId = victor.organization.id;
  check([admin, viewer, alex].every((person) => person.organization.id === organizationId));
  check(new Set([victor, alex, admin, viewer].map((person) => person.sessionId)).size === 4);
  const original = {
    organizationId,
    chatId: Id.parse(s.chatId),
    ownerId: victor.user.id,
    viewerId: alex.user.id,
  };
  const sourceUrl = `${origin}/chat/ai/${s.chatId}`;
  check(victor.user.id !== alex.user.id && s.owner.url() === sourceUrl && s.grantee.url() === sourceUrl);
  return { ...s, original, victor, alex, viewerApi, origin, sourceUrl };
}
type Pair = Awaited<ReturnType<typeof identify>>;

async function snapshot(f: Pair, who: "owner" | "chat", length: number) {
  const { original, replies, victor, alex } = f;
  const api = who === "owner" ? f.admin : f.viewerApi;
  const path = pathFor(original.chatId);
  const data = AiChatSnapshot.parse(await ok(await api.get(path)));
  const { chat, messages } = data;
  check(
    chat.id === original.chatId && chat.shared && !chat.archived && !chat.generating && chat.access === who,
  );
  check(who === "owner" || chat.owner?.id === original.ownerId);
  check(
    chat.lastModel?.backend === "mock" &&
      chat.lastModel.provider === "mock" &&
      chat.lastModel.modelId === "mock-1",
  );
  check(
    !data.hasMore &&
      !data.running &&
      data.queue &&
      !data.queue.running &&
      !data.queue.pending.length &&
      messages.length === length,
  );
  const { participants, audience } = AiChatParticipants.parse(
    await ok(await api.get(`${path}/participants`)),
  );
  check(audience === "listed" && participants.length === 2);
  for (const [person, access] of [
    [victor, "owner"],
    [alex, "chat"],
  ] as const) {
    const row = participants.find((p) => p.id === person.user.id);
    check(
      row?.access === access &&
        row.kind === "user" &&
        row.displayName === person.user.name &&
        row.orgRole === person.organization.role,
    );
  }
  const transcript = checkConversation(original, messages.slice(0, 7), replies);
  return { title: chat.title, transcript, messages };
}

type Transcript = ReturnType<typeof checkConversation>;
async function history(f: Pair, length: number, initial?: Transcript) {
  const [owner, viewer] = await Promise.all([snapshot(f, "owner", length), snapshot(f, "chat", length)]);
  const basis = initial ?? owner.transcript;
  for (const { transcript } of [owner, viewer]) {
    check(
      basis.notice === transcript.notice &&
        basis.ids.every((id, i) => id === transcript.ids[i]) &&
        basis.answers.every((id, i) => id === transcript.answers[i]),
    );
  }
  check(owner.title === viewer.title && owner.messages.every((row, i) => row.id === viewer.messages[i]?.id));
  return { owner, viewer };
}
const counts = ({ chatId: conversationId, ownerId, viewerId }: Original) =>
  artifactChatCounts({ conversationId, ownerId, viewerId });

// The only simulated component here is the local adapter. Pause before the write
// so the second person must observe both states on the same source document.
function recording() {
  let resume!: () => void;
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const starts: { id: string; model: string | null; mode: string }[] = [],
    prompts: { id: string; text: string; mode: string | null }[] = [];
  async function runtime() {
    assertArtifactProof("compose");
    const { FakeRuntime } = await import("../../apps/local-runtime/src/fake/fake-runtime.ts");
    class Held extends FakeRuntime {
      override async start(...args: Parameters<InstanceType<typeof FakeRuntime>["start"]>) {
        const [input] = args;
        starts.push({ id: input.sessionId, model: input.model ?? null, mode: input.permissionMode });
        await super.start(...args);
      }
      override async prompt(...args: Parameters<InstanceType<typeof FakeRuntime>["prompt"]>) {
        const [id, input] = args;
        prompts.push({ id, text: input.text, mode: input.permissionMode ?? null });
        await held;
        await super.prompt(...args);
      }
    }
    return new Held("claude-code", 80, { findExecutable: () => null });
  }
  function verify(id: string, raw: string) {
    const [first] = starts,
      [prompt] = prompts;
    check(starts.length === 1 && first?.id === id && first.model === "sonnet" && first.mode === "default");
    check(prompts.length === 1 && prompt?.id === id && (!prompt.mode || prompt.mode === "default"));
    check(
      prompt.text === workLaunchPrompt(task, edited) &&
        !prompt.text.includes(raw) &&
        !prompt.text.includes("participants:"),
    );
  }
  function empty() {
    check(!starts.length && !prompts.length);
  }
  return { runtime, resume, verify, empty, started: () => prompts.length };
}
type Recorder = ReturnType<typeof recording>;
type Host = Parameters<Parameters<typeof import("./artifact-desktop.ts").withComposeHost>[1]>[0];

export function verifyManagement(
  ownerId: string,
  unitId: string,
  rule: {
    subjectKind: string;
    subjectId: string | null;
    scopeUnitId: string | null;
    permission: string;
    effect: string;
    pathPrefix: string | null;
    tool: string | null;
  },
) {
  check(
    rule.subjectKind === "user" &&
      rule.subjectId === ownerId &&
      rule.scopeUnitId === unitId &&
      rule.permission === G.FULL_CONTROL &&
      rule.effect === "allow" &&
      rule.pathPrefix === null &&
      rule.tool === null,
  );
}

async function prepare(f: Pair, host: Host, defer: Defer) {
  const {
    admin,
    original: { ownerId, viewerId },
  } = f;
  const { OrgUnit, UnitMemberList, PermissionRule } = await import(
    "../../packages/contracts/src/organization.ts"
  );
  const { WorkProjectDetail } = await import("../../packages/contracts/src/work-projects.ts");
  const { linkRepo, shareDevice } = await import("./work-zone-projects.ts");
  const { prepareArtifactStorage, grantArtifactFiles } = await import("./artifact-desktop.ts");
  const setup = { profile: "compose" as const, admin, defer };
  await prepareArtifactStorage(setup);
  const tag = randomUUID().slice(0, 10);
  const parent = OrgUnit.parse(
    await ok(
      await admin.post(`${base}/units`, {
        data: { name: `Scenario B ${tag}`, kind: "department", parentId: null },
      }),
    ),
  );
  defer(async () => {
    await ok(await admin.delete(`${base}/units/${parent.id}`));
  });
  const project = WorkProjectDetail.parse(
    await ok(
      await admin.post(`${base}/work-projects`, {
        data: { name: `Architecture ${tag}`, parentId: parent.id },
      }),
    ),
  );
  const unitId = project.id;
  const unit = `${base}/units/${unitId}`;
  defer(async () => {
    await ok(await admin.delete(unit));
  });
  await ok(await admin.post(`${unit}/members`, { data: { userId: viewerId, role: "member" } }));
  const { members } = UnitMemberList.parse(await ok(await admin.get(`${unit}/members`)));
  check(members.length === 2);
  for (const [id, role, orgRole] of [
    [ownerId, "lead", "admin"],
    [viewerId, "member", "developer"],
  ] as const) {
    const row = members.find((m) => m.userId === id);
    check(row?.status === "active" && row.role === role && row.orgRole === orgRole);
  }

  await shareDevice(f.viewerApi, host.deviceId, ownerId, "default");
  defer(async () => {
    await ok(await f.viewerApi.delete(`${base}/devices/${host.deviceId}/grants/user/${ownerId}`));
  });
  await linkRepo(admin, unitId, host.project.id);
  defer(async () => {
    await ok(await admin.delete(`${base}/work-projects/${unitId}/repos/${host.project.id}`));
  });

  // Only the creator may manage this private publication. Admin alone does not confer this named grain.
  const rules = `${base}/permission-rules`;
  const rule = PermissionRule.parse(
    await ok(
      await admin.post(rules, {
        data: {
          subjectKind: "user",
          subjectId: ownerId,
          scopeUnitId: unitId,
          permission: G.FULL_CONTROL,
          effect: "allow",
        },
      }),
    ),
  );
  defer(async () => {
    await ok(await admin.delete(`${rules}/${rule.id}`));
  });
  verifyManagement(ownerId, unitId, rule);
  await grantArtifactFiles({ ...setup, subjectId: viewerId, unitId, permissions: [G.FILES_VIEW] });
  await grantArtifactFiles({
    ...setup,
    subjectId: ownerId,
    unitId,
    permissions: [G.FILES_VIEW, G.FILES_SHARE, G.FILES_REQUEST],
  });
  const allowDownload = () =>
    grantArtifactFiles({ ...setup, subjectId: ownerId, unitId, permissions: [G.FILES_DOWNLOAD] });
  const download = await allowDownload();
  await host.verify();
  return { download, allowDownload };
}

function reviewAudience(f: Pair, transcript: Transcript, review: WorkLaunchReview) {
  check(
    review.adminAccess &&
      review.requiresHostConsent &&
      review.tainted &&
      review.attribution.length === 6 &&
      !review.omitted.length,
  );
  for (const [index, ref] of review.attribution.entries()) {
    check(ref.messageId === transcript.ids[index]);
    if (index % 2) check(ref.author.kind === "assistant");
    else
      check(
        ref.author.kind === "user" &&
          ref.author.userId === (index === 2 ? f.original.viewerId : f.original.ownerId),
      );
  }
  check(review.readers.length === 2);
  const owner = review.readers.find((r) => r.userId === f.original.ownerId);
  const viewer = review.readers.find((r) => r.userId === f.original.viewerId);
  check(
    owner?.creator &&
      owner.administrator &&
      !owner.host &&
      owner.displayName === f.victor.user.name &&
      owner.sourceAccess === "owner" &&
      owner.template === "owner",
  );
  checkAiFileReview(f.original.ownerId, review.readers, true);
  for (const grain of [G.VIEW, G.PROMPT, G.APPROVE]) check(owner.permissions.includes(grain));
  check(
    viewer?.host &&
      !viewer.creator &&
      !viewer.administrator &&
      viewer.displayName === f.alex.user.name &&
      viewer.sourceAccess === "chat" &&
      viewer.template === "collaborator",
  );
  const ceiling = new Set<string>([G.VIEW, G.COMMENT, G.PROMPT, G.STEER, G.QUEUE]);
  check(viewer.permissions.includes(G.VIEW) && viewer.permissions.every((right) => ceiling.has(right)));
}

const detail = async (api: APIRequestContext, id: string) =>
  WorkSessionDetail.parse(await ok(await api.get(sessionPath(id))));
async function approve(f: Pair, host: Host, draft: WorkSessionDraft, proposal: string) {
  const page = await f.grantee.context().newPage();
  let done = false;
  try {
    await page.goto(`${f.origin}/settings/devices`);
    const row = page
      .getByTestId("device-card")
      .filter({ hasText: host.deviceName })
      .getByTestId("host-request");
    await expect(row).toHaveCount(1, timeout);
    for (const label of [host.project.name, f.victor.user.name, "Claude Code", "Ask first"])
      await expect(row).toContainText(label);
    const text = await row.textContent();
    check(
      text && ![task, proposal, edited, draft.sessionId, ...f.replies].some((value) => text.includes(value)),
    );
    const [answer] = await Promise.all([
      page.waitForResponse(sameOperation(f.origin, `${admissions}/${draft.requestId}/decision`)),
      row.getByRole("button", { name: "Approve once", exact: true }).press("Enter"),
    ]);
    expect(answer.status()).toBe(200);
    await expect(row).toHaveCount(0, timeout);
    done = true;
  } finally {
    await page.close().catch((error) => {
      if (done) throw error;
    });
  }
}

async function onlySession(
  f: Pair,
  host: Host,
  sessionId: string,
  review: WorkLaunchReview,
  viewer: "active" | "retired" = "active",
) {
  for (const [api, id] of [
    [f.admin, f.original.ownerId],
    [f.viewerApi, f.original.viewerId],
  ] as const) {
    const { sessions: all } = WorkSessionList.parse(await ok(await api.get(sessions)));
    const inProject = all.filter((row) => row.projectId === host.project.id);
    if (id === f.original.viewerId && viewer === "retired") {
      check(inProject.length === 0 && !all.some((row) => row.id === sessionId));
      expect((await api.get(sessionPath(sessionId))).status()).toBe(404);
      continue;
    }
    check(inProject.length === 1 && inProject[0]?.id === sessionId);
    const { session, prompts, viewerCan } = await detail(api, sessionId);
    check(
      session.id === sessionId &&
        session.createdBy === f.original.ownerId &&
        session.deviceId === host.deviceId &&
        session.projectId === host.project.id &&
        !session.checkoutConflict,
    );
    check(
      session.model === "sonnet" &&
        session.runtime === "claude-code" &&
        session.permissionMode === "default" &&
        prompts.length === 1,
    );
    const audience = review.readers.find((r) => r.userId === id);
    check(audience && viewerCan);
    // The detail route renders these controls. Download is checked separately per file.
    for (const action of [
      G.PROMPT,
      G.QUEUE,
      G.REORDER_QUEUE,
      G.CANCEL,
      G.STEER,
      G.APPROVE,
      G.FILES_VIEW,
      G.FILES_REQUEST,
      G.FILES_SHARE,
      G.DIFF_VIEW,
      G.TERMINAL_VIEW,
    ])
      check(viewerCan.includes(action) === audience.permissions.includes(action));
    if (id === f.original.viewerId)
      check(!viewerCan.some((right) => right.startsWith("work_session.files_")));
  }
}

async function launch(
  f: Pair,
  host: Host,
  defer: Defer,
  recorder: Recorder,
  original: Awaited<ReturnType<typeof snapshot>>,
  before: Counts,
) {
  const {
    owner: page,
    grantee: alex,
    original: { organizationId, ownerId, chatId, viewerId },
  } = f;
  const { title, transcript } = original;
  const source = sourceFor(chatId);
  const documentStart = await alex.evaluate(() => performance.timeOrigin);
  const ready = await reviewLaunchWithKeys({
    profile: "compose",
    page,
    project: launchViewport(f.info.project.name),
    source,
    label: title,
    folder: host.project,
    device: { id: host.deviceId, name: host.deviceName, ownerId: viewerId },
    requesterId: ownerId,
    runtime: "claude-code",
    model: "sonnet",
    task,
    guests: [],
    hostConsent: true,
    ai: { proposal: transcript.proposal, edited },
    verify(review) {
      reviewAudience(f, transcript, review);
    },
  });
  const { review } = ready;
  check(review.summary === edited);
  recorder.empty();
  checkCounts(before, await counts(f.original));
  await focusConfirmedLaunch(ready);
  const [response] = await Promise.all([
    page.waitForResponse(sameOperation(f.origin, sessions)),
    page.keyboard.press("Enter"),
  ]);
  const body = StartFromReview.parse(response.request().postDataJSON());
  check(
    body.operationId === review.operationId &&
      body.origin.reviewId === review.reviewId &&
      body.origin.revision === review.revision &&
      body.origin.confirmed &&
      body.origin.fingerprint === review.fingerprint,
  );
  const draft = WorkSessionDraft.parse(await read(response, 202));
  const { requestId, sessionId } = draft;
  check(draft.state === "pending" && draft.revision === 1 && draft.expiresAt === review.expiresAt);

  defer(async () => {
    const current = WorkAdmissionStatus.parse(await ok(await f.admin.get(`${admissions}/${requestId}`)));
    if (current.state === "pending") {
      await ok(
        await f.admin.delete(`${admissions}/${requestId}`, {
          data: { expectedRevision: current.revision },
        }),
      );
    } else if (
      current.state === "activated" &&
      current.activeSessionId === sessionId &&
      (await detail(f.admin, sessionId)).session.status !== "archived"
    ) {
      await ok(await f.admin.post(`${sessionPath(sessionId)}/archive`, { data: {} }));
    }
  });
  await checkLaunchWaiting(ready);
  check((await f.admin.get(sessionPath(sessionId))).status() === 404);
  await history(f, 7, transcript);
  recorder.empty();
  await approve(f, host, draft, transcript.proposal);
  await expect(page).toHaveURL(`${f.origin}/work-zone/${sessionId}`, timeout);
  await expect(page.getByTestId("session-view")).toBeVisible(timeout);
  const active = WorkAdmissionStatus.parse(await ok(await f.admin.get(`${admissions}/${requestId}`)));
  check(
    active.state === "activated" &&
      active.activeSessionId === sessionId &&
      active.sessionId === sessionId &&
      active.revision === 4,
  );
  await expect.poll(recorder.started, timeout).toBe(1);
  recorder.verify(sessionId, transcript.proposal);
  await onlySession(f, host, sessionId, review);
  const target = { source, organizationId, sessionId, initiatorId: ownerId };
  const live = await history(f, 8, transcript);
  const ownerLaunch = soleLaunch(target, live.owner.messages, []);
  const alexLaunch = soleLaunch(target, live.viewer.messages, []);
  const sourceMessageId = ownerLaunch.id;
  check(
    alexLaunch.id === sourceMessageId &&
      alexLaunch.card.workCard?.generation === ownerLaunch.card.workCard?.generation,
  );
  const card = cardFor(alex, sourceMessageId);
  await expect(card).toHaveCount(1, timeout);
  await expect(card).toContainText(host.deviceName, timeout);
  await expect(card.getByRole("status")).toHaveText(/^(?:Ready|Running|Starting)$/u, timeout);
  recorder.resume();
  const banner = page.getByTestId("approval-banner");
  await expect(banner).toBeVisible(timeout);
  await expect(card.getByRole("status")).toHaveText("Waiting for approval", timeout);
  check(pendingWrite(sessionId, (await detail(f.admin, sessionId)).approvals));
  await banner.getByTestId("deny").press("Enter");
  await banner.getByTestId("confirm-deny").press("Enter");
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", timeout);
  await expect(card.getByRole("status")).toHaveText("Turn complete", timeout);
  const final = await detail(f.admin, sessionId);
  check(
    final.approvals.some(
      (row) => row.status === "denied" && row.decision === "deny" && row.decidedBy === ownerId,
    ),
  );
  check(final.prompts[0]?.status === "completed");
  check((await alex.evaluate(() => performance.timeOrigin)) === documentStart && alex.url() === f.sourceUrl);
  checkCounts(before, await counts(f.original));
  recorder.verify(sessionId, transcript.proposal);
  f.info.annotations.push({ type: "artifact-case", description: "B5" });
  return { review, sessionId, sourceMessageId, ownerLaunch, transcript };
}

export async function continueScenarioB(s: Scenario) {
  assertArtifactProof("compose");
  check(process.env.OCW_MODEL_PROVIDER === "mock");
  const { withComposeHost } = await import("./artifact-desktop.ts");
  return withArtifactResources(async (defer) => {
    const f = await identify(s, defer);
    const { owner } = await history(f, 7);
    const before = await counts(f.original);
    checkCounts(before, before);
    const recorder = recording();
    const pair = {
      owner: { api: f.viewerApi, me: f.alex },
      controller: { me: f.victor },
      runtime: recorder.runtime,
    };
    return withComposeHost(pair, async (host, release) => {
      try {
        const grants = await prepare(f, host, release);
        const started = await launch(f, host, release, recorder, owner, before);
        return await returnJourney(f, host, release, recorder, before, started, grants);
      } finally {
        recorder.resume();
      }
    });
  });
}

type Started = Awaited<ReturnType<typeof launch>>;
type DownloadRights = Awaited<ReturnType<typeof prepare>>;
type Identity = Omit<Original, "organizationId">;
type Publication = { artifactId: string; version: number; digest: string };
type Match = {
  original: Identity;
  launch: Identity & { sessionId: string; sourceMessageId: string };
  publication: Publication;
  returned: Publication & {
    chatId: string;
    sessionId: string;
    sourceMessageId: string;
    viewerId: string;
    downloadedBy: string;
  };
  viewerStatus: number;
  revocationStatus: number;
  revokedBytes: number;
};

export function checkReturn(observed: Match) {
  const { original, launch, publication, returned } = observed;
  for (const id of [
    original.chatId,
    original.ownerId,
    original.viewerId,
    launch.sessionId,
    launch.sourceMessageId,
    publication.artifactId,
  ])
    Id.parse(id);
  check(
    original.ownerId !== original.viewerId &&
      launch.ownerId === original.ownerId &&
      launch.viewerId === original.viewerId &&
      launch.chatId === original.chatId,
  );
  check(
    returned.viewerId === original.viewerId &&
      returned.downloadedBy === original.ownerId &&
      returned.chatId === original.chatId,
  );
  check(returned.sessionId === launch.sessionId && returned.sourceMessageId === launch.sourceMessageId);
  check(
    publication.artifactId === returned.artifactId &&
      Number.isSafeInteger(publication.version) &&
      publication.version > 0 &&
      publication.version === returned.version,
  );
  check(/^[0-9a-f]{64}$/u.test(publication.digest) && returned.digest === publication.digest);
  check(observed.viewerStatus === 404 && observed.revocationStatus === 404 && observed.revokedBytes === 0);
  return observed;
}

const originPath = (started: Started) => `${sessions}/origins/${started.sourceMessageId}`;
const followPath = (started: Started) => `${sessionPath(started.sessionId)}/follow`;
const artifactPath = (started: Started) => `${sessionPath(started.sessionId)}/artifacts`;
async function sourceAction(api: APIRequestContext, started: Started) {
  const { origin, card } = WorkLaunchRefresh.parse(await ok(await api.get(originPath(started))));
  check(
    origin.messageId === started.sourceMessageId &&
      card.workCard?.sessionId === started.sessionId &&
      origin.generation === started.ownerLaunch.card.workCard?.generation,
  );
  return WorkLaunchAction.parse({ origin });
}
export function followGeneration(
  expected: Original & { sessionId: string; messageId: string },
  actualViewer: string,
  row: {
    id: string;
    organizationId: string;
    conversationId: string;
    threadId: string | null;
    card: {
      workCard?: { kind: string; generation: string; sessionId: string; initiatorId: string } | undefined;
    };
  },
) {
  const binding = row.card.workCard;
  check(
    actualViewer === expected.viewerId &&
      row.organizationId === expected.organizationId &&
      row.conversationId === expected.chatId &&
      row.id === expected.messageId &&
      row.threadId === null &&
      binding?.kind === "launch" &&
      binding.sessionId === expected.sessionId &&
      binding.initiatorId === expected.ownerId,
  );
  return Id.parse(binding.generation);
}

async function follow(f: Pair, started: Started, on: boolean) {
  const { sessionId, sourceMessageId, ownerLaunch } = started;
  const viewer = await me(f.grantee.context().request, f.origin);
  check(viewer.sessionId === f.alex.sessionId && f.grantee.url() === f.sourceUrl);
  const generation = followGeneration(
    { ...f.original, sessionId, messageId: sourceMessageId },
    viewer.user.id,
    ownerLaunch,
  );
  await followFromCard({ page: f.grantee, api: f.viewerApi }, sessionId, sourceMessageId, on, generation);
}
async function open(f: Pair, started: Started, page: Page) {
  const { sessionId, sourceMessageId } = started;
  check(page.url() === f.sourceUrl);
  const card = cardFor(page, sourceMessageId);
  const [response] = await Promise.all([
    page.waitForResponse(sameOperation(f.origin, `${originPath(started)}/open`)),
    card.getByRole("button", { name: "Open session", exact: true }).press("Enter", timeout),
  ]);
  const command = WorkLaunchAction.parse(response.request().postDataJSON());
  check(
    command.origin.messageId === sourceMessageId &&
      command.origin.generation === started.ownerLaunch.card.workCard?.generation,
  );
  const result = WorkLaunchOpen.parse(await read(response));
  check(result.sessionId === sessionId);
  await expect(page).toHaveURL(f.origin + result.target, timeout);
  await expect(page.getByTestId("session-view")).toBeVisible(timeout);
}
async function actions(f: Pair, host: Host, started: Started) {
  const { sessionId, review } = started;
  await follow(f, started, true);
  await open(f, started, f.grantee);
  const { showDetails } = await import("./session-controls.ts");
  await showDetails(f.grantee);
  await expect(
    f.grantee.getByTestId("session-details").getByRole("button", { name: "Unfollow", exact: true }),
  ).toBeVisible(timeout);
  await f.grantee.goto(f.sourceUrl);
  await follow(f, started, false);
  await f.owner.goto(f.sourceUrl);
  await open(f, started, f.owner);
  await onlySession(f, host, sessionId, review);
}

async function list(f: Pair, started: Started) {
  const { items, sharing } = SessionArtifactList.parse(
    await ok(await f.admin.get(`${artifactPath(started)}?sharing=true`)),
  );
  check(
    sharing &&
      "recipientIds" in sharing &&
      sharing.recipientIds.length === 1 &&
      sharing.recipientIds[0] === f.original.ownerId,
  );
  return items;
}
async function publish(f: Pair, host: Host, started: Started) {
  const { openArtifactFiles } = await import("./artifact-browser.ts");
  const { owner: page, original } = f;
  check((await list(f, started)).length === 0);
  const files = await openArtifactFiles(page);
  const checkout = page.getByTestId("files-panel");
  await checkout.getByRole("searchbox", { name: "Search files" }).fill(host.file, timeout);
  await checkout.getByRole("button", { name: host.file, exact: true }).press("Enter", timeout);
  await expect(checkout.getByRole("status").filter({ hasText: "Selected file" })).toBeVisible(timeout);
  await checkout.getByRole("button", { name: "Share file", exact: true }).press("Enter", timeout);
  // The AI collaborator cannot receive files. The only choice is the creator's private copy.
  const group = checkout.getByRole("group", { name: "Choose recipients" });
  await expect(group.getByRole("checkbox")).toHaveCount(1, timeout);
  const choice = group.getByRole("checkbox", { name: new RegExp(original.ownerId, "u") });
  await expect(choice).not.toBeChecked();
  await expect(group).not.toContainText(original.viewerId);
  const confirm = checkout.getByRole("button", { name: "Confirm share", exact: true });
  await expect(confirm).toBeDisabled();
  await choice.press("Space");
  await expect(choice).toBeChecked();
  await confirm.press("Enter", timeout);
  // A rights refresh may already list the file while the publisher still awaits its receipt.
  await expect(files.getByText("File published in Session files.", { exact: true })).toBeVisible(timeout);
  await expect(files.getByRole("heading", { name: host.file, exact: true })).toBeVisible(timeout);
  await expect(files.getByRole("button", { name: "Return to original AI chat", exact: true })).toBeEnabled();
  const items = await list(f, started),
    item = items[0];
  check(
    items.length === 1 &&
      item &&
      item.filename === host.file &&
      item.sizeBytes === host.sizeBytes &&
      item.canDownload &&
      !item.shares?.length,
  );
  check(
    item.aiOrigin?.conversationId === original.chatId &&
      item.aiOrigin.messageId === started.sourceMessageId &&
      item.aiOrigin.generation === started.ownerLaunch.card.workCard?.generation,
  );
  return item;
}

type Published = { sessionId: string; item: SessionArtifactItem; receipt: PostArtifactResultResponse };
async function boundResult(f: Pair, started: Started, target: Published, size = 9) {
  const { owner, viewer } = await history(f, size, started.transcript);
  const { organizationId, chatId: conversationId, ownerId: initiatorId } = f.original;
  const id = assertAiReturn({ ...target, organizationId, conversationId, initiatorId }, owner.messages);
  const returned = owner.messages.find((row) => row.id === id);
  const notice = viewer.messages.find((row) => row.id === id);
  check(returned && returned.seq > started.ownerLaunch.seq && returned.card?.workCard?.kind === "result");
  check(
    notice?.authorKind === "system" &&
      notice.authorId === null &&
      notice.body === "Work Zone update" &&
      !notice.card &&
      !notice.generation,
  );
  check(!returned.generation && !returned.mentions.length && !notice.mentions.length);
  return { returned, ref: returned.card.workCard };
}

async function deniedViewer(f: Pair, started: Started, target: Published) {
  const { item, receipt } = target;
  const message = f.grantee.locator(`[data-message-id="${receipt.messageId}"]`);
  await expect(message).toHaveText("Work Zone update", timeout);
  await expect(message.getByRole("button")).toHaveCount(0);
  await expect(message).not.toContainText(item.filename);
  const path = `${artifactPath(started)}/${item.artifactId}/links`;
  const issue = (action: "preview" | "download") =>
    f.viewerApi.post(path, {
      data: SessionArtifactLinkRequest.parse({ origin: receipt, action, version: item.version }),
    });
  expect((await issue("preview")).status()).toBe(404);
  const denied = await issue("download");
  expect(denied.status()).toBe(404);
  return denied.status();
}

export function checkRetiredSession(
  id: string,
  state: {
    session: number;
    transcript: number;
    origin: number;
    follow: number;
    artifacts: number;
    sessions: { id: string }[];
  },
) {
  check(state.session === 404);
  check(state.transcript === 404);
  check(state.origin === 404);
  check(state.follow === 404);
  check(state.artifacts === 404);
  check(!state.sessions.some((row) => row.id === id));
}

async function staleActions(
  api: APIRequestContext,
  started: Started,
  data: WorkLaunchAction,
  access: "denied" | "restored-owner",
) {
  expect((await api.post(`${originPath(started)}/open`, { data })).status()).toBe(404);
  expect((await api.put(followPath(started), { data })).status()).toBe(404);
  if (access === "restored-owner") {
    check((await detail(api, started.sessionId)).following === false);
    return;
  }
  const path = sessionPath(started.sessionId);
  checkRetiredSession(started.sessionId, {
    session: (await api.get(path)).status(),
    transcript: (await api.get(`${path}/transcript`)).status(),
    origin: (await api.get(originPath(started))).status(),
    follow: (await api.put(followPath(started))).status(),
    artifacts: (await api.get(`${artifactPath(started)}?sharing=true`)).status(),
    sessions: WorkSessionList.parse(await ok(await api.get(sessions))).sessions,
  });
}

async function revokeViewer(f: Pair, host: Host, started: Started, target: Published) {
  const {
    viewerApi,
    admin,
    grantee: page,
    original: { chatId, viewerId },
  } = f;
  const path = `${pathFor(chatId)}/grants`;
  const { grants } = AiChatGrantList.parse(await ok(await admin.get(path)));
  const current = grants[0];
  check(
    grants.length === 1 &&
      current?.subject.kind === "user" &&
      current.subject.id === viewerId &&
      current.level === "chat" &&
      current.chatId === chatId,
  );
  await follow(f, started, true);
  const stale = await sourceAction(viewerApi, started);
  expect((await admin.delete(`${path}/${current.id}`)).status()).toBe(204);
  // The reviewed source generation also binds the device owner. Reinviting
  // the same person restores the chat without restoring the previous launch.
  await withArtifactResources(async (defer) => {
    defer(async () => {
      const replacement = AiChatGrant.parse(
        await read(await admin.post(path, { data: { subject: current.subject, level: "chat" } }), 201),
      );
      check(
        replacement.id !== current.id &&
          replacement.chatId === chatId &&
          replacement.subject.kind === "user" &&
          replacement.subject.id === viewerId &&
          replacement.level === "chat",
      );
    });
    expect((await viewerApi.get(pathFor(chatId))).status()).toBe(404);
    await staleActions(viewerApi, started, stale, "denied");
    await expect(cardFor(page, started.sourceMessageId)).toHaveCount(0, timeout);
    await expect(
      page.locator(`[data-message-id="${started.sourceMessageId}"]`).filter({ hasText: host.deviceName }),
    ).toHaveCount(0);
    await expect(page.getByText(target.item.filename, { exact: true })).toHaveCount(0);
    await page.reload();
    expect((await viewerApi.get(pathFor(chatId))).status()).toBe(404);
    await staleActions(viewerApi, started, stale, "denied");
  });
  const restored = AiChatSnapshot.parse(await ok(await viewerApi.get(pathFor(chatId))));
  check(restored.chat.id === chatId && restored.chat.access === "chat");
  const launch = restored.messages.find((row) => row.id === started.sourceMessageId);
  check(launch?.body === "Work Zone update" && !launch.card && !launch.generation);
  await staleActions(viewerApi, started, stale, "denied");
  await page.goto(f.sourceUrl);
  const notice = page.locator(`[data-message-id="${started.sourceMessageId}"]`);
  await expect(notice).toHaveText("Work Zone update", timeout);
  await expect(notice.getByRole("button")).toHaveCount(0);
  await expect(notice.getByRole("link")).toHaveCount(0);
  await deniedViewer(f, started, target);
}

function issue(f: Pair, started: Started, target: Published) {
  const data = SessionArtifactLinkRequest.parse({
    action: "download",
    version: target.item.version,
    origin: target.receipt,
  });
  return f.admin.post(`${artifactPath(started)}/${target.item.artifactId}/links`, { data });
}
async function revokeDownload(
  f: Pair,
  started: Started,
  target: Published,
  view: Page,
  host: Host,
  grants: DownloadRights,
) {
  const { item, receipt } = target;
  const card = cardFor(view, receipt.messageId);
  const original = await downloadArtifactCard("compose", view, target, host.sha256);
  // The action is tied to the exact login, even for the same user's second session.
  await original(f.admin);
  await original(f.viewerApi);
  await grants.download.revoke();
  await original(view.context().request);
  const denied = await issue(f, started, target);
  expect(denied.status()).toBe(404);
  const latest = async () => {
    const entries = await list(f, started);
    const file = entries[0];
    check(
      entries.length === 1 &&
        file?.artifactId === item.artifactId &&
        file.version === item.version &&
        // The posted revision drops its launch origin: it has no second destination.
        file.resultPosted === true &&
        file.aiOrigin === undefined,
    );
    return file;
  };
  check(!(await latest()).canDownload);
  await expect(card.getByRole("button", { name: "Download", exact: true })).toHaveCount(0, timeout);
  await expect(card.getByRole("button", { name: "Preview", exact: true })).toBeVisible(timeout);
  const restored = await grants.allowDownload();
  check(restored.rules.length === 1 && restored.rules[0]?.id !== grants.download.rules[0]?.id);
  check((await latest()).canDownload);
  // A fresh named grant can restore the reviewed upper bound, never an old URL.
  await original(view.context().request);
  await view.reload();
  await expect(card.getByRole("button", { name: "Download", exact: true })).toBeVisible(timeout);
  return { revocationStatus: denied.status(), revokedBytes: 0 };
}

async function retireSource(
  f: Pair,
  started: Started,
  target: Published,
  view: Page,
  host: Host,
  body: PostArtifactResultRequest,
) {
  const {
    admin,
    original: { chatId },
  } = f;
  const { item, receipt } = target;
  const stale = await sourceAction(admin, started);
  const refuse = await downloadArtifactCard("compose", view, target, host.sha256);
  const path = pathFor(chatId);
  const { AiChatDetail } = await import("../../packages/contracts/src/ai-chat.ts");
  const change = async (archived: boolean) => {
    const changed = AiChatDetail.parse(await ok(await admin.patch(path, { data: { archived } })));
    check(changed.id === chatId && changed.archived === archived);
  };
  // An archived AI chat remains ordinary readable history. It explicitly
  // ceases to be an active Work Zone origin for either of these notices.
  await change(true);
  await withArtifactResources(async (defer) => {
    defer(() => change(false));
    await refuse(view.context().request);
    expect((await issue(f, started, target)).status()).toBe(404);
    expect(
      (await admin.post(`${artifactPath(started)}/${item.artifactId}/result`, { data: body })).status(),
    ).toBe(404);
    await staleActions(admin, started, stale, "denied");
    const hidden = AiChatSnapshot.parse(await ok(await admin.get(path)));
    check(hidden.chat.id === chatId && hidden.chat.archived);
    const turns = checkConversation(f.original, hidden.messages.slice(0, 7), f.replies);
    check(turns.ids.every((id, i) => id === started.transcript.ids[i]));
    for (const id of [started.sourceMessageId, receipt.messageId]) {
      const row = hidden.messages.find((m) => m.id === id);
      check(row?.body === "Work Zone update" && !row.card);
    }
    await view.reload();
    for (const id of [started.sourceMessageId, receipt.messageId]) {
      const notice = view.locator(`[data-message-id="${id}"]`);
      await expect(notice).toHaveText("Work Zone update", timeout);
      await expect(notice.getByRole("button")).toHaveCount(0);
    }
    await expect(view.getByText(item.filename, { exact: true })).toHaveCount(0);
    await refuse(view.context().request);
    await staleActions(admin, started, stale, "denied");
  });
  const [owned] = await list(f, started);
  check(
    owned?.artifactId === item.artifactId &&
      owned.canDownload &&
      owned.resultPosted === true &&
      owned.aiOrigin === undefined,
  );
  const restored = await sourceAction(admin, started);
  check(restored.origin.revision !== stale.origin.revision);
  await staleActions(admin, started, stale, "restored-owner");
  await refuse(view.context().request);
  await view.reload();
  await expect(
    cardFor(view, receipt.messageId).getByRole("button", { name: "Download", exact: true }),
  ).toBeVisible(timeout);
  await downloadArtifactCard("compose", view, target, host.sha256);
}

async function returnJourney(
  f: Pair,
  host: Host,
  defer: Defer,
  recorder: Recorder,
  before: Counts,
  started: Started,
  grants: DownloadRights,
) {
  await actions(f, host, started);
  const { sessionId, sourceMessageId, review } = started;
  const { chatId, ownerId, viewerId } = f.original;
  const view = await f.owner.context().newPage();
  defer(() => view.close());
  await view.goto(f.sourceUrl);
  await expect(
    cardFor(view, sourceMessageId).getByRole("button", { name: "Open session", exact: true }),
  ).toBeVisible(timeout);
  const samePage = await view.evaluate(() => performance.timeOrigin);
  const item = await publish(f, host, started);
  const { receipt, body } = await returnArtifactToOrigin("compose", f.owner, sessionId, item);
  const target = { sessionId, item, receipt };
  const card = cardFor(view, receipt.messageId);
  await expect(card.getByRole("heading", { name: item.filename, exact: true })).toBeVisible(timeout);
  await expect(card).toContainText(`Version ${item.version} · ${item.sizeBytes} bytes`);
  check((await view.evaluate(() => performance.timeOrigin)) === samePage && view.url() === f.sourceUrl);
  const viewerStatus = await deniedViewer(f, started, target);
  const endpoint = `${artifactPath(started)}/${item.artifactId}/result`;
  const replay = PostArtifactResultResponse.parse(await ok(await f.admin.post(endpoint, { data: body })));
  check(replay.messageId === receipt.messageId && replay.generation === receipt.generation);
  const { returned, ref } = await boundResult(f, started, target);
  await view.reload();
  await boundResult(f, started, target);
  await previewArtifactCard("compose", view, target);
  const lost = await revokeDownload(f, started, target, view, host, grants);
  await revokeViewer(f, host, started, target);
  await retireSource(f, started, target, view, host, body);
  // Removing and restoring the sole membership adds exactly two inert notices.
  await boundResult(f, started, target, 11);
  const after = await counts(f.original);
  const generationsAfter = checkCounts(before, after);
  recorder.verify(sessionId, started.transcript.proposal);
  await onlySession(f, host, sessionId, review, "retired");
  await host.verify();
  const [reader, downloader] = await Promise.all([
    me(f.grantee.context().request, f.origin),
    me(view.context().request, f.origin),
  ]);
  check(downloader.sessionId === f.victor.sessionId && reader.sessionId === f.alex.sessionId);
  check(item.aiOrigin && ref.kind === "result" && started.ownerLaunch.card.workCard);
  const evidence = checkReturn({
    original: { chatId, ownerId, viewerId },
    launch: {
      chatId: started.ownerLaunch.conversationId,
      ownerId: started.ownerLaunch.card.workCard.initiatorId,
      viewerId: reader.user.id,
      sessionId: started.ownerLaunch.card.workCard.sessionId,
      sourceMessageId,
    },
    publication: { artifactId: item.artifactId, version: item.version, digest: host.sha256 },
    returned: {
      chatId: returned.conversationId,
      sessionId: ref.sessionId,
      sourceMessageId: item.aiOrigin.messageId,
      viewerId: reader.user.id,
      downloadedBy: downloader.user.id,
      artifactId: ref.artifactId,
      version: ref.artifactVersion,
      digest: host.sha256,
    },
    viewerStatus,
    ...lost,
  });
  f.info.annotations.push({ type: "artifact-case", description: "return" });
  return {
    ...evidence,
    caseId: "B" as const,
    steps: ["B1", "B2", "B3", "B4", "B5", "return"],
    generationsBefore: before.generations,
    generationsAfter,
  };
}
