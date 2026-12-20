import { randomUUID } from "node:crypto";
import {
  WORK_SESSION_GRAINS as G,
  Id,
  WorkLaunchReview,
  type WorkLaunchReviewRef,
  WorkSessionDraft,
  workLaunchPrompt,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchChat, launchEffects, launchProject } from "../../testing-work-launch";
import { deviceBarrier } from "../../testing-work-session-core";
import { grantWorkHost, settled } from "../../testing-workzone";
import { reviewChatLaunch } from "./chat-launch";
import { consumeLaunchReview, loadLaunchReview } from "./launch-review";
import * as visibility from "./visibility";

const fixture = keysFixture();
let world: Awaited<ReturnType<typeof launchProject>>;
const route = "/api/v1/work-sessions/launch-review";
beforeAll(async () => {
  world = await launchProject(fixture());
}, 120_000);
afterAll(async () => {
  await world?.device.close();
});

async function prepare() {
  const f = fixture(),
    chat = await launchChat(f);
  const host = await chat.grant({ kind: "user", id: world.host.userId }, "view");
  const guest = await chat.grant({ kind: "user", id: f.samId }, "chat");
  await chat.grant({ kind: "user", id: f.luisId }, "view");
  const text = "Preserve the review window.";
  const messageId = await chat.send(f.sam, text);
  const input = {
    operationId: randomUUID(),
    source: chat.source,
    deviceId: world.deviceId,
    projectId: world.projectId,
    runtime: "claude-code" as const,
    settings: { model: "sonnet", permissionMode: "default" as const },
    task: "Prepare the next step",
    readerIds: [f.victorId, world.host.userId, f.samId],
  };
  return { input, chat, text, messageId, host, guest };
}
function post(input: unknown, client = fixture().victor) {
  return client.request("POST", route, input);
}
async function review(input: unknown) {
  const result = await post(input);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  return WorkLaunchReview.parse(result.body);
}
function ref({ reviewId, operationId, revision, fingerprint }: WorkLaunchReviewRef) {
  return { reviewId, operationId, revision, fingerprint };
}
function actor() {
  const f = fixture();
  return { organizationId: f.orgA, userId: f.victorId, clientKind: "web" };
}
function load(previous: WorkLaunchReviewRef) {
  const deps = fixture().stack.built;
  return deps.core.db.withTenant(actor(), (tx) => loadLaunchReview(deps, tx, actor(), previous));
}
async function stored(operationId: string) {
  const f = fixture();
  return (
    await f.su.query(
      `select state,protected_input is not null as retained from app.work_launch_reviews
    where organization_id=$1 and requester_id=$2 and operation_id=$3`,
      [f.orgA, f.victorId, operationId],
    )
  ).rows;
}
it("returns only the owner's current source, quotation, authors and permitted readers", async () => {
  const f = fixture(),
    { input, messageId, text } = await prepare();
  const before = await launchEffects(f);
  const dto = await review(input);
  expect(dto.source).toEqual(input.source);
  expect(dto.task === input.task).toBe(true);
  expect(dto.summary?.includes(text)).toBe(true);
  expect(dto.tainted).toBe(true);
  expect(dto.attribution).toEqual([
    {
      messageId,
      author: { kind: "user", userId: f.samId },
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    },
  ]);
  expect(dto.readers.find((r) => r.host)).toMatchObject({
    userId: world.host.userId,
    sourceAccess: "view",
    template: "viewer",
    permissions: [G.VIEW],
  });
  expect(dto.readers.find((r) => r.userId === f.samId)).toMatchObject({
    sourceAccess: "chat",
    template: "collaborator",
    permissions: expect.arrayContaining([G.VIEW, G.PROMPT]),
  });
  expect(dto.omitted.map((p) => p.userId)).toEqual([f.luisId]);
  expect(dto.readers.map((r) => r.userId)).not.toContain(f.luisId);
  for (const other of [world.host.client, f.sam, f.eve]) {
    const denied = await post(input, other);
    expect(denied.status).toBe(404);
    expect(JSON.stringify(denied.body).includes(text)).toBe(false);
  }
  expect(await launchEffects(f)).toEqual(before);
});
function edit(
  input: Awaited<ReturnType<typeof prepare>>["input"],
  previous: WorkLaunchReviewRef,
  summary = "Retain only the approved detail.",
) {
  return { ...input, operationId: randomUUID(), previousReview: ref(previous), summary };
}
const pending = [{ state: "pending", retained: true }];
const retired = [{ state: "rejected", retained: false }];

it("supersedes one exact review and returns its winner after a lost reply", async () => {
  const f = fixture(),
    { input } = await prepare();
  const before = await launchEffects(f),
    original = await review(input);
  const change = edit(input, original);
  const replacement = await review(change);
  expect(replacement.summary === change.summary).toBe(true);
  expect(replacement.attribution).toEqual(original.attribution);
  expect(replacement.operationId).toBe(change.operationId);
  expect(replacement.reviewId).not.toBe(original.reviewId);
  expect(replacement.expiresAt).toBe(original.expiresAt);
  const protectedOnly = await f.su.query(
    `select position($2 in to_jsonb(r)::text)=0 and position($3 in to_jsonb(r)::text)=0 as protected
     from app.work_launch_reviews r where organization_id=$1 and id=$4`,
    [f.orgA, change.summary, input.task, replacement.reviewId],
  );
  expect(protectedOnly.rows).toEqual([{ protected: true }]);
  expect(replacement.fingerprint).not.toBe(original.fingerprint);
  expect(await stored(original.operationId)).toEqual(retired);
  expect(await stored(change.operationId)).toEqual(pending);
  expect(ref(await review(change))).toEqual(ref(replacement));
  expect((await post({ ...change, summary: "Different text." })).status).toBe(404);
  expect((await post({ ...change, operationId: randomUUID() })).status).toBe(404);
  expect(await load(ref(original))).toBeNull();
  const deps = f.stack.built;
  expect(
    await deps.core.db.withTenant(actor(), (tx) => consumeLaunchReview(deps, tx, actor(), ref(original))),
  ).toBeNull();
  expect((await load(ref(replacement)))?.summary === change.summary).toBe(true);
  expect(await launchEffects(f)).toEqual(before);
});

it("keeps the prior review when inputs are forged, the target fails or activation rolls back", async () => {
  const f = fixture(),
    { input } = await prepare(),
    original = await review(input);
  const change = edit(input, original);
  const previousReview = ref(original);
  for (const patch of [
    { previousReview: undefined },
    { operationId: input.operationId },
    { summary: "unapproved@example.test" },
    { task: "x".repeat(50_000) },
    { tainted: false },
    { attribution: [] },
    { readers: [] },
    { previousReview: { ...previousReview, deviceId: world.deviceId } },
  ]) {
    expect((await post({ ...change, ...patch })).status).toBe(400);
  }
  for (const patch of [
    { projectId: randomUUID() },
    { source: { ...input.source, conversationId: randomUUID() } },
    { readerIds: [...input.readerIds, f.martaId] },
    { previousReview: { ...previousReview, fingerprint: "a".repeat(64) } },
    { previousReview: { ...previousReview, revision: original.revision + 1 } },
    { previousReview: { ...previousReview, reviewId: randomUUID() } },
  ]) {
    expect((await post({ ...change, ...patch })).status).toBe(404);
  }
  expect((await post(change, world.host.client)).status).toBe(404);
  const deps = f.stack.built;
  const desktop = { ...actor(), clientKind: "desktop" };
  expect(
    await deps.core.db.withTenant(desktop, (tx) => reviewChatLaunch(deps, tx, desktop, change)),
  ).toBeNull();
  await expect(
    deps.core.db.withTenant(actor(), async (tx) => {
      const answer = await reviewChatLaunch(deps, tx, actor(), change);
      expect(answer?.operationId).toBe(change.operationId);
      throw new Error("Synthetic rollback");
    }),
  ).rejects.toThrow("Synthetic rollback");
  expect(await stored(change.operationId)).toEqual([]);
  expect(await stored(input.operationId)).toEqual(pending);
  expect((await load(previousReview))?.ref).toEqual(previousReview);
});

it("admits one competing edit and rejects its loser without creating a second private review", async () => {
  const { input } = await prepare(),
    first = await review(input);
  const left = edit(input, first, "First proposal"),
    right = edit(input, first, "Alternative proposal");
  const results = await Promise.all([post(left), post(right)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
  const winner = WorkLaunchReview.parse(results.find((r) => r.status === 200)?.body);
  const accepted = winner.operationId === left.operationId ? left : right,
    other = accepted === left ? right : left;
  expect(await stored(accepted.operationId)).toEqual(pending);
  expect(await stored(other.operationId)).toEqual([]);
  expect(ref(await review(accepted))).toEqual(ref(winner));
  expect(await stored(input.operationId)).toEqual(retired);
});

it("refuses stale AI source changes, loss of a mandatory host and a permission removed mid-review", async () => {
  const f = fixture(),
    { input, chat, host } = await prepare(),
    first = await review(input);
  await chat.send(f.victor, "A new source entry.");
  expect((await post(edit(input, first))).status).toBe(404);
  expect(await load(ref(first))).toBeNull();
  await chat.revoke(host);
  expect((await post({ ...input, operationId: randomUUID() })).status).toBe(404);
  const next = await prepare(),
    read = visibility.readers;
  const barrier = vi.spyOn(visibility, "readers").mockImplementationOnce(async (...args) => {
    const resolved = await read(...args);
    expect((await next.chat.revoke(next.guest)).status).toBe(204);
    return resolved;
  });
  try {
    const result = await post(next.input);
    expect(barrier).toHaveBeenCalled();
    expect(result.status).toBe(404);
    expect(JSON.stringify(result.body).includes(next.text)).toBe(false);
  } finally {
    barrier.mockRestore();
  }
  expect(await stored(next.input.operationId)).toEqual([]);
});

it("does not recover the original AI review when a unit membership is removed and restored", async () => {
  const f = fixture(),
    { input, chat, guest } = await prepare();
  await chat.grant({ kind: "unit", id: f.sales }, "chat");
  expect((await chat.revoke(guest)).status).toBe(204);
  const original = await review(input);
  const path = `/api/v1/units/${f.sales}/members`;
  await ok(f.victor.request("DELETE", `${path}/${f.samId}`));
  try {
    expect((await post({ ...input, operationId: randomUUID() })).status).toBe(404);
  } finally {
    await ok(f.victor.request("POST", path, { userId: f.samId }));
  }
  expect((await post(edit(input, original))).status).toBe(404);
  expect(await stored(input.operationId)).toEqual(retired);
  expect(await load(ref(original))).toBeNull();
});

it.each(["decision", "grant"] as const)(
  "delivers the approved AI quotation once, under the human author after a host %s",
  async (kind) => {
    const f = fixture(),
      { device, host, deviceId, projectId } = world;
    if (kind === "grant")
      await grantWorkHost(f.stack, host.client, {
        deviceId,
        projectId,
        runtime: "claude-code",
        maxMode: "default",
      });
    const { input, chat, text } = await prepare();
    const omit = "A second sentence stays behind.";
    await chat.send(f.victor, `Context for the reviewer. ${omit}`);
    const task = `Plan the next step for the ${kind}`;
    const raw = { ...input, task },
      original = await review(raw);
    const summary = `Only this decision.\nKeep the release date for the ${kind}.`;
    const approved = await review(edit(raw, original, summary));
    expect(approved.requiresHostConsent).toBe(kind === "decision");
    const confirmed = { operationId: approved.operationId, origin: { ...ref(approved), confirmed: true } };
    const path = "/api/v1/work-sessions",
      start = () => f.victor.request("POST", path, confirmed);
    const before = await launchEffects(f);
    const first = await start();
    expect(first.status).toBe(kind === "decision" ? 202 : 200);
    if (kind === "decision") {
      const request = WorkSessionDraft.parse(first.body);
      expect(await launchEffects(f)).toEqual(before);
      const decision = () =>
        host.client.request("POST", `/api/v1/work-admissions/${request.requestId}/decision`, {
          decision: "accept",
          expectedRevision: 1,
        });
      expect((await Promise.all([decision(), decision()])).map((r) => r.status)).toEqual([200, 200]);
    }
    const session = await ok(start()),
      id = Id.parse(session.id);
    expect((await ok(start())).id).toBe(id);
    expect(session.createdBy).toBe(f.victorId);
    const hidden = await f.su.query(
      `select r.protected_input is null as erased,r.state,
  p.author_user_id=$2 and p.operation_id=r.operation_id and p.tainted and p.learning_input='excluded' as bound,
  position($3 in to_jsonb(p)::text)=0 and position($4 in to_jsonb(p)::text)=0 as private,
  (select count(*)::int from app.work_launch_readers x where x.work_session_id=r.session_id) as readers,
  (select count(*)::int from app.work_launch_origins o where o.work_session_id=r.session_id and o.review_id=r.id) as cards
  from app.work_launch_reviews r join app.work_prompts p on p.work_session_id=r.session_id
  where r.session_id=$1 and r.id=$5`,
      [id, f.victorId, summary.split("\n")[1], task, approved.reviewId],
    );
    expect(hidden.rows).toEqual([
      { erased: true, state: "consumed", bound: true, private: true, readers: 3, cards: 1 },
    ]);
    const launch = await device.command("session.start", id);
    expect(launch.payload).not.toHaveProperty("launchContext");
    expect(JSON.stringify(launch.payload).includes(task)).toBe(false);
    expect(JSON.stringify(launch.payload).includes(summary.split("\n")[1]!)).toBe(false);
    device.ack(launch.id);
    device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
    device.event(id, { type: "session.state", status: "idle" });
    const frame = await device.command("prompt", id),
      promptId = Id.parse(frame.payload.promptId);
    expect(frame.payload.text === workLaunchPrompt(task, summary)).toBe(true);
    expect(frame.payload.permissionMode).toBe("default");
    expect(JSON.stringify(frame.payload).includes(text) || JSON.stringify(frame.payload).includes(omit)).toBe(
      false,
    );
    expect(frame.payload).not.toHaveProperty("promptAuthority");
    expect(frame.payload).not.toHaveProperty("launchContext");
    device.ack(frame.id);
    device.emitTurn(id, { promptId, text: "Done" });
    device.ack((await device.command("diff.request", id)).id);
    await deviceBarrier(device);
    await settled(f.stack, f.orgA);
    expect((await ok(start())).id).toBe(id);
    const evidence = await f.su.query(
      `select
   (select count(*)::int from app.device_commands where work_session_id=$1 and kind='prompt') as sent,
   (select count(*)::int from app.device_commands where work_session_id=$1 and (position($2 in payload::text)>0 or position($3 in payload::text)>0)) as leaked,
   (select count(*)::int from app.device_commands where work_session_id=$1 and payload #> '{launchContext,input}' is not null) as retained,
   (select count(*)::int from app.audit_events where session_id=$1::uuid::text and (position($2 in metadata::text)>0 or position($3 in metadata::text)>0)) as logged,
   (select count(*)::int from app.ai_usage_records where work_session_id=$1 and kind='work_zone' and requester_user_id=$4) as paid`,
      [id, summary.split("\n")[1], task, f.victorId],
    );
    expect(evidence.rows).toEqual([{ sent: 1, leaked: 0, logged: 0, paid: 1, retained: 0 }]);
    const after = await launchEffects(f);
    expect(after.calls).toBe(before.calls);
    expect(after.generations).toBe(before.generations);
  },
);
