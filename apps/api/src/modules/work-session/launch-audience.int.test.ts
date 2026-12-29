import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G, WorkLaunchReview, type WorkLaunchSource } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { keysFixture } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { launchChat, launchEffects, launchProject } from "../../testing-work-launch";
import { grantWorkHost } from "../../testing-workzone";
import { reviewLaunchAudience } from "./launch-audience";
import * as visibility from "./visibility";

const fixture = keysFixture();
let world: Awaited<ReturnType<typeof launchProject>>;
let channel: WorkLaunchSource;
beforeAll(async () => {
  const f = fixture();
  world = await launchProject(f);
  const row = await ok(
    f.victor.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  channel = { kind: "channel", conversationId: String(row.id) };
}, 120_000);
afterAll(async () => {
  await world?.device.close();
});

function draft(source = channel) {
  const f = fixture();
  return {
    operationId: randomUUID(),
    source,
    deviceId: world.deviceId,
    projectId: world.projectId,
    runtime: "claude-code" as const,
    settings: { model: "sonnet", permissionMode: "default" as const },
    task: "Describe the next step",
    readerIds: [f.victorId, world.host.userId, f.samId],
  };
}

function review(input: unknown, userId = fixture().victorId) {
  const f = fixture(),
    core = f.stack.built.core;
  return core.db.withTenant({ organizationId: userId === f.eveId ? f.orgB : f.orgA, userId }, (tx) =>
    reviewLaunchAudience(f.stack.built, tx, input),
  );
}

it("previews a workspace account without a device login and rechecks availability before activation", async () => {
  const f = fixture();
  const host = await launchProject(f, "desktop", { accountPool: 1, claudeLoggedIn: false });
  const client = host.host.client;
  const origin = await ok(
    client.request("POST", "/api/v1/channels", { name: randomUUID(), visibility: "private" }),
  );
  const sessions = "/api/v1/work-sessions";
  const preview = () =>
    client.request("POST", `${sessions}/launch-review`, {
      ...draft({ kind: "channel", conversationId: String(origin.id) }),
      projectId: host.projectId,
      deviceId: host.deviceId,
      readerIds: [host.host.userId, f.victorId],
    });
  const confirm = ({ operationId, reviewId, revision, fingerprint }: WorkLaunchReview) =>
    client.request("POST", sessions, {
      operationId,
      origin: { operationId, reviewId, revision, fingerprint, confirmed: true },
    });
  const account = await ok(
    f.victor.request("POST", "/api/v1/account-pool/claude/accounts", {
      label: "Review fixture",
      token: ["sk", "ant", "oat01", "A".repeat(48)].join("-"),
    }),
  );
  const used = async () =>
    (
      await f.su.query("select last_used_at is not null as used from app.account_pool_accounts where id=$1", [
        account.id,
      ])
    ).rows[0].used;
  try {
    const before = await launchEffects(f);
    const ready = await ok(client.request("GET", `/api/v1/account-pool/preview?deviceId=${host.deviceId}`));
    expect(ready["claude-code"].source).toBe("pool");
    const first = await preview();
    expect(first.status).toBe(200);
    const reviewed = WorkLaunchReview.parse(first.body);
    expect(reviewed.requiresHostConsent).toBe(false);
    expect(JSON.stringify(reviewed).includes(String(account.id))).toBe(false);
    expect(await used()).toBe(false);
    expect(await launchEffects(f)).toEqual(before);
    await f.su.query(
      "update app.account_pool_accounts set cooldown_until=now()+interval '1 hour' where id=$1",
      [account.id],
    );
    expect((await preview()).status).toBe(404);
    expect((await confirm(reviewed)).status).toBe(404);
    expect(await used()).toBe(false);
    expect(await launchEffects(f)).toEqual(before);
    await f.su.query("update app.account_pool_accounts set cooldown_until=null where id=$1", [account.id]);
    const fresh = WorkLaunchReview.parse(await ok(preview()));
    expect(await used()).toBe(false);
    const session = await ok(confirm(fresh));
    expect(session.poolAccount.id).toBe(account.id);
    expect(await used()).toBe(true);
  } finally {
    await host.device.close();
    await ok(f.victor.request("DELETE", `/api/v1/account-pool/accounts/${account.id}`));
  }
});

it("rechecks a service host, unit grant and owner consent without queuing any commands", async () => {
  const f = fixture(),
    s = await launchProject(f, "service");
  const input = {
    ...draft(),
    projectId: s.projectId,
    deviceId: s.deviceId,
    readerIds: [f.victorId, s.host.userId, f.samId],
  };
  const owner = s.host.client;
  const url = `/api/v1/devices/${s.deviceId}`;
  try {
    // ADR-0168: the owner's own link answers for them; a folder somebody else linked still asks.
    expect((await review(input)).requiresHostConsent).toBe(false);
    await f.su.query("update app.work_project_repos set linked_by=$2 where project_id=$1", [
      s.projectId,
      f.victorId,
    ]);
    const pending = await review(input);
    expect(pending.requiresHostConsent).toBe(true);
    await grantWorkHost(f.stack, owner, {
      deviceId: s.deviceId,
      projectId: s.projectId,
      runtime: input.runtime,
      maxMode: "default",
    });
    const agreed = await review(input);
    expect(agreed.requiresHostConsent).toBe(false);
    expect(agreed.fingerprint).not.toBe(pending.fingerprint);
    expect(agreed.readers.filter((r) => r.host).map((r) => r.userId)).toEqual([s.host.userId]);
    expect(s.device.pending("session.start")).toHaveLength(0);
    expect((await owner.request("DELETE", `${url}/grants/unit/${s.unitId}`)).status).toBe(200);
    await expect(review(input)).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    await s.device.close();
  }
});

it("rejects a replacement that arrived between the live hello and destination lookup", async () => {
  const f = fixture(),
    id = world.deviceId;
  const { rows } = await f.su.query("select current_connection_id from app.devices where id=$1", [id]);
  const prior = rows[0].current_connection_id;
  const next = randomUUID();
  expect(prior).toBeTruthy();
  const input = draft(),
    before = await review(input);
  await f.su.query("update app.devices set current_connection_id=$2 where id=$1", [id, next]);
  try {
    await expect(review(input)).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    const { rowCount } = await f.su.query(
      "update app.devices set current_connection_id=$2 where id=$1 and current_connection_id=$3",
      [id, prior, next],
    );
    expect(rowCount).toBe(1);
  }
  expect((await review(input)).fingerprint).toBe(before.fingerprint);
});

it("projects only the named people, creator and mandatory host without copying a channel or starting work", async () => {
  const f = fixture(),
    input = draft();
  const before = await launchEffects(f);
  const answer = await review(input);
  expect(answer.readers.map((r) => r.userId).sort()).toEqual([...input.readerIds].sort());
  expect(answer.readers).toContainEqual(expect.objectContaining({ userId: world.host.userId, host: true }));
  expect(answer.readers).toContainEqual(expect.objectContaining({ userId: f.victorId, creator: true }));
  expect(answer.readers.some((r) => r.userId === f.martaId)).toBe(false);
  expect(answer.adminAccess).toBe(true);
  expect(answer.requiresHostConsent).toBe(true);
  expect(answer.summary).toBeNull();
  expect(answer.attribution).toEqual([]);
  expect(answer.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(await launchEffects(f)).toEqual(before);
  expect(world.device.pending("session.start")).toHaveLength(0);
});

it("refuses missing, duplicate, foreign, unknown or inaccessible readers and mismatched destinations", async () => {
  const f = fixture(),
    input = draft(),
    ids = input.readerIds,
    before = await launchEffects(f);
  for (const readerIds of [
    ids.slice(1),
    [f.victorId, f.samId],
    [...ids, f.samId],
    [...ids, f.eveId],
    [...ids, randomUUID()],
    [...ids, f.danaId],
  ]) {
    await expect(review({ ...input, readerIds })).rejects.toMatchObject({ statusCode: expect.any(Number) });
  }
  await expect(review(input, f.eveId)).rejects.toMatchObject({ statusCode: 404 });
  for (const change of [
    { deviceId: randomUUID() },
    { projectId: randomUUID() },
    { runtime: "codex" },
    { settings: { ...input.settings, model: "unknown" } },
  ]) {
    await expect(review({ ...input, ...change })).rejects.toMatchObject({ statusCode: expect.any(Number) });
  }
  expect(await launchEffects(f)).toEqual(before);
});

it("shows structural authors, mandatory readers, source omissions and the intersected participant permissions", async () => {
  const f = fixture(),
    chat = await launchChat(f);
  await chat.grant({ kind: "user", id: f.samId }, "chat");
  await chat.grant({ kind: "user", id: f.luisId }, "view");
  await chat.grant({ kind: "user", id: f.martaId }, "chat");
  const messageId = await chat.send(f.sam, "Preserve the review window.");
  const input = draft(chat.source);
  input.readerIds.push(f.luisId);
  await expect(review(input)).rejects.toMatchObject({ statusCode: 409 });
  const hostGrant = await chat.grant({ kind: "user", id: world.host.userId }, "view");
  const before = await launchEffects(f);
  const answer = await review(input);
  expect(answer.readers).toHaveLength(4);
  expect(answer.summary).toContain("Preserve the review window.");
  expect(answer.tainted).toBe(true);
  expect(answer.attribution).toEqual([
    {
      messageId,
      author: { kind: "user", userId: f.samId },
      revision: expect.stringMatching(/^[0-9a-f]{64}$/),
    },
  ]);
  expect(answer.omitted.map((p) => p.userId)).toEqual([f.martaId]);
  const read = (userId: string) => answer.readers.find((r) => r.userId === userId);
  expect(read(f.luisId)).toMatchObject({ template: "viewer", permissions: [G.VIEW] });
  expect(read(world.host.userId)).toMatchObject({ host: true, template: "viewer", permissions: [G.VIEW] });
  expect(read(f.victorId)).toMatchObject({
    creator: true,
    template: "owner",
    permissions: expect.arrayContaining([G.PROMPT]),
  });
  const sam = read(f.samId);
  expect(sam?.template).toBe("collaborator");
  expect(sam?.permissions).toEqual(expect.arrayContaining([G.VIEW, G.PROMPT]));
  expect(
    sam?.permissions.every((p) => new Set<string>([G.VIEW, G.COMMENT, G.PROMPT, G.STEER, G.QUEUE]).has(p)),
  ).toBe(true);
  const edit = { ...input, summary: "Edited review\nFor humans" };
  const updated = await review(edit);
  expect(updated.summary).toBe(edit.summary);
  expect(updated.attribution).toEqual(answer.attribution);
  expect(updated.fingerprint).not.toBe(answer.fingerprint);
  expect((await review({ ...edit, readerIds: [...edit.readerIds].reverse() })).fingerprint).toBe(
    updated.fingerprint,
  );
  for (const change of [
    { task: "Write a list" },
    { operationId: randomUUID() },
    { readerIds: [...input.readerIds, f.martaId] },
  ]) {
    expect((await review({ ...edit, ...change })).fingerprint).not.toBe(updated.fingerprint);
  }
  await expect(review({ ...edit, summary: "name@example.test" })).rejects.toMatchObject({ statusCode: 400 });
  await expect(review({ ...edit, task: "a".repeat(49999) })).rejects.toMatchObject({ statusCode: 400 });
  await expect(review(edit, f.samId)).rejects.toMatchObject({ statusCode: 404 });
  const deny = randomUUID();
  await f.su.query(
    "insert into app.permission_rules(id,organization_id,subject_kind,subject_id,permission,effect) values ($1,$2,'user',$3,$4,'deny')",
    [deny, f.orgA, f.samId, G.PROMPT],
  );
  try {
    const denied = await review(edit);
    expect(denied.readers.find((p) => p.userId === f.samId)?.permissions).not.toContain(G.PROMPT);
    expect(denied.fingerprint).not.toBe(updated.fingerprint);
  } finally {
    await f.su.query("delete from app.permission_rules where id=$1", [deny]);
  }
  expect(await launchEffects(f)).toEqual(before);
  await chat.revoke(hostGrant);
  await expect(review(edit)).rejects.toMatchObject({ statusCode: 409 });
});

it("discards a review if a source grant is withdrawn while projecting the destination", async () => {
  const f = fixture(),
    chat = await launchChat(f);
  await chat.grant({ kind: "user", id: world.host.userId }, "view");
  const share = await chat.grant({ kind: "user", id: f.samId }, "chat");
  await chat.send(f.victor, "Prepare a handoff.");
  const input = draft(chat.source);
  expect((await review(input)).readers).toHaveLength(3);
  const before = await launchEffects(f);
  const read = visibility.readers;
  const barrier = vi.spyOn(visibility, "readers").mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    expect((await chat.revoke(share)).status).toBe(204);
    return result;
  });
  try {
    await expect(review(input)).rejects.toMatchObject({ statusCode: 409 });
    expect(barrier).toHaveBeenCalled();
  } finally {
    barrier.mockRestore();
  }
  // Revoking a user writes exactly one system notice to the source chat.
  const notice = await f.su.query(
    "select author_kind, body, mentions from app.messages where conversation_id = $1 order by seq desc limit 1",
    [chat.source.conversationId],
  );
  expect(notice.rows).toEqual([
    {
      author_kind: "system",
      body: expect.stringContaining(" removed access for "),
      mentions: [{ kind: "user", id: f.samId }],
    },
  ]);
  expect(await launchEffects(f)).toEqual({ ...before, messages: String(Number(before.messages) + 1) });
});

it("reviews the exact thread root without copying its text and rejects an archived destination", async () => {
  const f = fixture(),
    conversationId = channel.conversationId;
  const body = "Original thread content stays here.";
  const root = String(
    (await ok(f.victor.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body }))).id,
  );
  const entry = draft({ kind: "thread", conversationId, threadRootId: root });
  const before = await launchEffects(f);
  const answer = await review(entry);
  expect(answer.source).toEqual(entry.source);
  expect(answer.sourceRevision).toMatch(/^[a-f0-9]{64}$/);
  expect(answer.hostGeneration).toBe(1);
  expect(JSON.stringify(answer)).not.toContain(body);
  expect(answer.summary).toBeNull();
  expect(answer.tainted).toBe(false);
  await expect(
    review({ ...entry, source: { ...entry.source, threadRootId: randomUUID() } }),
  ).rejects.toMatchObject({ statusCode: 404 });
  expect(await launchEffects(f)).toEqual(before);
  const extra = await launchProject(f);
  try {
    const incoming = {
      ...entry,
      projectId: extra.projectId,
      deviceId: extra.deviceId,
      readerIds: [f.victorId, extra.host.userId],
    };
    expect((await review(incoming)).readers).toHaveLength(2);
    await ok(f.victor.request("POST", `/api/v1/work-projects/${extra.unitId}/archive`));
    await expect(review(incoming)).rejects.toMatchObject({ statusCode: 409 });
    expect(extra.device.pending("session.start")).toHaveLength(0);
  } finally {
    await extra.device.close();
  }
});

it("cannot send a reviewed chat to a new reader or reuse the review after the source changes", async () => {
  const f = fixture(),
    chat = await launchChat(f);
  await chat.grant({ kind: "user", id: world.host.userId }, "view");
  const input = { ...draft(chat.source), summary: "Keep this short" };
  await chat.send(f.victor, "Review first");
  await expect(review(input)).rejects.toMatchObject({ statusCode: 409 });
  await chat.grant({ kind: "user", id: f.samId }, "view");
  const original = await review(input);
  await chat.send(f.victor, "An additional instruction.");
  expect((await review(input)).fingerprint).not.toBe(original.fingerprint);
  await expect(review({ ...input, readerIds: [...input.readerIds, f.luisId] })).rejects.toMatchObject({
    statusCode: 409,
  });
});
