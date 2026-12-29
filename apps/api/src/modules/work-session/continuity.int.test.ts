import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventTypes,
  WORK_SESSION_GRAINS as G,
  PromptControlTarget,
  WorkHistoryPage,
  WorkPrompt,
  WorkSessionDiff,
  WorkSessionDraft,
  WorkSessionEventPayload,
  WorkTranscriptPage,
} from "@ocw/contracts";
import { ServerToDeviceFrame } from "@ocw/protocol";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { Daemon, FakeRuntime } from "../../../../local-runtime/src/index";
import { type PairingReview, pairByDeviceCode } from "../../../../local-runtime/src/pair";
import { testDeviceSupervisor } from "../../../../local-runtime/src/testing-signed-device";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { type ConvSubscription, subscribeTopic } from "../../testing-ai";
import { eventually, FakeDevice, resumeCapabilities } from "../../testing-device";
import { approveTestDevice } from "../../testing-device-grant";
import { setupAdmin } from "../../testing-dictation";
import {
  coreEffects,
  deviceBarrier,
  grantSessionActions,
  sessionView,
  workSessionCore,
} from "../../testing-work-session-core";
import { invite, linkRepo, settled, shareDevice } from "../../testing-workzone";

let stack: TestStack;
let admin: TestClient;
let world: Awaited<ReturnType<typeof workSessionCore>>;
const root = "/api/v1/work-sessions";

beforeAll(async () => {
  stack = await startTestStack({ useListenerOrigin: true });
  ({ client: admin } = await setupAdmin(stack, { name: "Operator", email: "ops@continuity.test" }));
  const host = await invite(stack, admin, "host@continuity.test", "Host", "developer");
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  try {
    world = await workSessionCore(stack, admin, su, host.client);
  } finally {
    await su.end();
  }
  await world.device.close();
  await grantSessionActions(admin, world.requester.userId, [G.QUEUE, G.REORDER_QUEUE], world.unitId);
}, 180_000);

afterAll(async () => {
  await world?.device.close();
  await stack?.stop();
});

async function signedHost(home: string, runtime: FakeRuntime) {
  const { host, requester, organizationId, unitId } = world;
  const authority = testDeviceSupervisor(stack.baseUrl);
  const name = "Continuity";
  const profile = join(home, "profile");
  let approval: Promise<unknown> | undefined;
  const enrollment = {
    home: profile,
    serverUrl: stack.baseUrl,
    authority,
    name,
    onReview: ({ userCode }: PairingReview) => {
      approval = approveTestDevice(host.client, userCode, name);
      void approval.catch(() => {});
    },
    out() {},
    warn() {},
    sleep: async (ms: number) => {
      if (!approval) throw new Error("Missing enrollment review");
      await approval;
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  };
  const { deviceId } = await pairByDeviceCode(enrollment);
  const daemon = await Daemon.create({
    home: profile,
    env: { CODEX_HOME: join(home, "codex") },
    authority,
    config: { serverUrl: stack.baseUrl, deviceId, deviceKeyRef: authority.context.reference },
    controlSocket: false,
    runtimes: [runtime],
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    link: { backoffMinMs: 50, backoffMaxMs: 100 },
  });
  try {
    const tree = join(home, `continuity-${randomUUID()}`);
    mkdirSync(tree);
    const local = await daemon.registry.add(tree);
    await daemon.start();
    const projectId = await eventually(async () => {
      const result = await host.client.request("GET", "/api/v1/projects");
      const projects = result.body?.projects as Array<{ id: string; name: string }>;
      return projects.find((p) => p.name === local.name)?.id;
    });
    await linkRepo(stack, { organizationId, unitId, deviceId, projectId, linkedBy: host.userId });
    await shareDevice(host.client, deviceId, requester.userId);
    await settled(stack, organizationId);
    return { daemon, deviceId, projectId };
  } catch (error) {
    await daemon.stop();
    throw error;
  }
}

async function requestLaunch(projectId: string, runtime: "claude-code" | "codex") {
  const { requester, host, teammate, organizationId } = world;
  const input = {
    projectId,
    runtime,
    operationId: randomUUID(),
    title: "Continuity",
    prompt: randomUUID(),
    visibility: { kind: "project" },
  };
  const launch = () => requester.client.request("POST", root, input);
  const response = await launch();
  expect(response.status).toBe(202);
  const draft = WorkSessionDraft.parse(response.body);
  expect(draft.state).toBe("pending");
  expect((await launch()).body).toEqual(draft);
  const { sessionId: id, requestId, revision } = draft;
  const decide = (client: TestClient) =>
    client.request("POST", `/api/v1/work-admissions/${requestId}/decision`, {
      expectedRevision: revision,
      decision: "accept",
    });
  expect((await decide(teammate.client)).status).toBe(404);
  expect((await requester.client.request("GET", `${root}/${id}`)).status).toBe(404);
  expect(await coreEffects(stack, organizationId, id)).toEqual({ commands: [], actors: [], usage: 0 });
  expect((await decide(host.client)).status).toBe(200);
  expect((await launch()).body).toMatchObject({ id, createdBy: requester.userId });
  const admission = (org: string, userId: string) =>
    stack.built.core.db.withTenant(
      { organizationId: org, userId },
      async (tx) =>
        (
          await tx.execute(sql`
        select a.first_prompt_id as prompt, a.decided_by as owner, a.operation_id as op,
          a.grant_id is null as once, a.intent is null as erased, s.created_by as author
        from app.work_session_admissions a join app.work_sessions s on s.id=a.activated_session_id
          and s.organization_id=a.organization_id and s.device_id=a.device_id
        where a.id=${requestId} and a.state='activated' and s.id=${id} and s.project_id=${projectId}`)
        ).rows,
    );
  const accepted = await admission(organizationId, requester.userId);
  expect(accepted).toEqual([
    {
      prompt: expect.any(String),
      op: input.operationId,
      owner: host.userId,
      author: requester.userId,
      once: true,
      erased: true,
    },
  ]);
  expect(await admission(world.foreignOrg, world.outsider.userId)).toEqual([]);
  return { id, input, reserved: accepted[0]!.prompt };
}

// Keep the daemon and the adapter's command cache intact. Delay only the API's
// receipt handler. Every replay below uses an acknowledgement sent by the daemon.
function delayFirstReceipt(daemon: Daemon, deviceId: string) {
  const hub = stack.built.deviceHub;
  const receive = hub.onAck.bind(hub);
  const seen = vi.spyOn(daemon, "handleCommand");
  const deliveries = () => seen.mock.calls.map(([cmd]) => cmd).filter((c) => c.kind === "prompt");
  const held: Parameters<typeof receive>[] = [];
  let holding = true;
  vi.spyOn(hub, "onAck").mockImplementation(async (...args) => {
    if (holding && args[0].deviceId === deviceId && args[1].commandId === deliveries()[0]?.id) {
      held.push(args);
      return;
    }
    return receive(...args);
  });
  const inventory = vi.spyOn(hub.sessionHandler!, "onHello");
  return {
    deliveries,
    async reconnect(id: string) {
      const original = await eventually(async () => held[0]);
      expect(original[1].ok).toBe(true);
      original[2].terminate();
      await eventually(
        async () => held.some(([, , socket]) => socket !== original[2]) && deliveries().length >= 2,
      );
      expect(
        inventory.mock.calls.filter(([d]) => d.deviceId === deviceId).map(([, f]) => f.sessions),
      ).toEqual([[id]]);
      expect(deliveries().map((cmd) => cmd.id)).toEqual([original[1].commandId, original[1].commandId]);
      // The old connection's delayed packet may no longer release the queue.
      await receive(...original);
    },
    async release() {
      holding = false;
      const fresh = held.find(([, , socket]) => socket !== held[0]![2])!;
      expect(fresh[1]).toEqual(held[0]![1]);
      await receive(...fresh);
      await receive(...fresh);
    },
  };
}

async function reorder(id: string, second: WorkPrompt, third: WorkPrompt) {
  const { requester, teammate } = world;
  const path = (pid: string) => `${root}/${id}/prompts/${pid}`;
  const operations = [];
  const edited = randomUUID();
  for (const [author, pid, verb, change, order] of [
    [teammate, second.id, "edit", { body: edited }, [second.id, third.id]],
    [requester, third.id, "reorder", { index: 0 }, [third.id, second.id]],
    [requester, third.id, "priority", { priority: "high" }, [third.id, second.id]],
    [requester, second.id, "run_next", { runNext: true }, [second.id, third.id]],
  ] as const) {
    const { prompts, session } = await sessionView(author.client, id);
    const target = prompts.find((p) => p.id === pid)!;
    const patch = {
      operationId: randomUUID(),
      expectedVersion: target.version,
      expectedQueueRevision: session.queueRevision,
      ...change,
    };
    if (verb === "edit") {
      expect((await requester.client.request("PATCH", path(pid), patch)).status).toBe(403);
    }
    for (let i = 0; i < 2; i++) {
      expect((await author.client.request("PATCH", path(pid), patch)).status).toBe(200);
    }
    const after = await sessionView(teammate.client, id);
    expect(after.session.queueRevision).toBe(session.queueRevision! + 1);
    expect(after.prompts.filter((p) => p.status === "queued").map((p) => p.id)).toEqual(order);
    operations.push({ op: patch.operationId, author: author.userId, prompt: pid, verb });
  }
  return { edited, operations };
}

async function receipts(organizationId: string, userId: string, id: string) {
  return stack.built.core.db.withTenant({ organizationId, userId }, async (tx) => {
    const ops = await tx.execute(sql`
      select operation_id as op, user_id as author, prompt_id as prompt, verb
      from app.work_prompt_operations where work_session_id=${id} order by created_at, operation_id`);
    const attempts = await tx.execute(sql`
      select d.id as command, d.device_id as device, d.payload->>'promptId' as prompt,
        a.actor_id as author, a.metadata->>'operationId' as op, a.metadata->>'attemptId' as attempt,
        a.metadata->>'requestedDelivery' as delivery, a.metadata->>'effectiveMode' as mode,
        u.requester_user_id as payer, u.input_tokens as input, u.output_tokens as output
      from app.device_commands d
      join app.audit_events a on a.organization_id=d.organization_id and a.session_id=d.work_session_id::text
        and a.action='work_prompt.dispatched' and a.resource_id::text=d.payload->>'promptId'
        and a.device_id=d.device_id and a.result='success'
      join app.ai_usage_records u on u.organization_id=d.organization_id and u.work_session_id=d.work_session_id
        and u.subject_id::text=a.metadata->>'attemptId' and u.kind='work_zone'
      join app.usage_attempts r on r.organization_id=u.organization_id and r.ledger_id=u.id
        and r.grant_id::text=a.metadata->>'attemptId' and r.execution_key=r.grant_id
        and r.producer='work_zone' and r.ordinal=1 and r.state='settled'
      where d.work_session_id=${id} and d.kind='prompt' and d.status='acked' order by d.created_at, d.id`);
    return { operations: ops.rows, attempts: attempts.rows };
  });
}

async function history(client: TestClient, text: string) {
  const res = await client.request("GET", `${root}/history?q=${encodeURIComponent(text)}`);
  expect(res.status).toBe(200);
  return WorkHistoryPage.parse(res.body).items;
}

async function transcript(client: TestClient, id: string, cursor?: string) {
  const page = cursor ? `limit=1&before=${encodeURIComponent(cursor)}` : "limit=50";
  const res = await client.request("GET", `${root}/${id}/transcript?${page}`);
  expect(res.status).toBe(200);
  const result = WorkTranscriptPage.parse(res.body);
  expect(result.sessionId).toBe(id);
  return result;
}

async function verifyReplay(client: TestClient, id: string, after: number) {
  const view = await sessionView(client, id);
  const sub = await subscribeTopic(stack.baseUrl, client, `ws:${id}`, after);
  try {
    expect(sub.outcome).toBe("subscribed");
    const events = sub.durable(EventTypes.workSessionEvent).map(({ seq, data }) => ({
      seq,
      ...WorkSessionEventPayload.parse(data),
    }));
    expect(events).toEqual(view.events.filter((r) => r.seq > after));
    const seqs = sub.durable().map((r) => r.seq);
    expect(seqs).toEqual([...new Set(seqs)].sort((a, b) => a - b));
    expect(sub.frames.some((f) => f.op === "eph" && f.type === "assistant.delta")).toBe(false);
    const completed = sub
      .durable(EventTypes.promptUpdated)
      .map((f) => WorkPrompt.parse(f.data))
      .filter((p) => p.status === "completed");
    expect(completed.map((p) => [p.id, p.authorUserId])).toEqual(
      view.prompts.map((p) => [p.id, p.authorUserId]),
    );
    expect(completed.every((p) => p.operationId === undefined)).toBe(true);
    return view;
  } finally {
    sub.close();
  }
}

it("two members queue, reconnect and recover one authorized transcript", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-continuity-")));
  vi.stubEnv("OCW_RUNTIME_FAKE_REPLAY_DIR", home);
  const runtime = new FakeRuntime("claude-code", 0);
  const executed = vi.spyOn(runtime, "prompt");
  let daemon: Daemon | undefined;
  let live: ConvSubscription | undefined;
  try {
    const host = await signedHost(home, runtime);
    daemon = host.daemon;
    const held = delayFirstReceipt(daemon, host.deviceId);
    const { requester, teammate, organizationId } = world;
    const { id, input, reserved } = await requestLaunch(host.projectId, runtime.id);
    const view = () => sessionView(requester.client, id);
    const initial = await eventually(async () => {
      const d = await view();
      return d.assistantPrefixes?.items.length === 1 && d;
    });
    const stream = await subscribeTopic(stack.baseUrl, teammate.client, `ws:${id}`, initial.lastSeq);
    live = stream;
    expect(stream.outcome).toBe("subscribed");
    const first = initial.prompts[0]!;
    expect(first).toMatchObject({
      id: reserved,
      originDeviceId: null,
      originSource: "web",
      requestedMode: "queue",
      executionMode: "queue",
      operationId: input.operationId,
      authorUserId: requester.userId,
      executionDeviceId: host.deviceId,
      status: "running",
    });
    const submit = async (client: TestClient) => {
      const op = { operationId: randomUUID(), body: randomUUID() };
      const send = () => client.request("POST", `${root}/${id}/prompts`, op);
      const res = await send();
      expect(res.status).toBe(200);
      const p = WorkPrompt.parse(res.body);
      expect(p).toMatchObject({ ...op, status: "queued" });
      expect((await send()).body?.id).toBe(p.id);
      return p;
    };
    const second = await submit(teammate.client);
    const third = await submit(requester.client);
    const { edited, operations } = await reorder(id, second, third);
    const prefix = initial.assistantPrefixes!.items[0]!;
    expect(prefix).toMatchObject({
      attemptId: first.attemptId,
      messageId: `${first.id}-replay`,
      text: "Café 🪷",
      start: 0,
      end: Buffer.byteLength("Café 🪷"),
      interrupted: false,
    });
    await held.reconnect(id);
    for (const client of [requester.client, teammate.client]) {
      const after = await sessionView(client, id);
      expect(after.assistantPrefixes?.items).toEqual([prefix]);
      expect(after.prompts.map((p) => [p.id, p.authorUserId, p.status, p.runNext])).toEqual([
        [first.id, requester.userId, "running", false],
        [second.id, teammate.userId, "queued", true],
        [third.id, requester.userId, "queued", false],
      ]);
    }
    const finish = (turn: number) => {
      writeFileSync(join(home, `advance-${turn}`), "");
      writeFileSync(join(home, `complete-${turn}`), "");
    };
    finish(1);
    await eventually(async () => (await view()).prompts[0]?.status === "completed");
    const early = await coreEffects(stack, organizationId, id);
    expect(early.commands.map((c) => [c.prompt, c.status])).toEqual([
      [null, "acked"],
      [first.id, "sent"],
    ]);
    expect(early.usage).toBe(1);
    expect(executed.mock.calls.map(([, p]) => p.promptId)).toEqual([first.id]);
    expect((await view()).prompts.filter((p) => p.status === "queued").map((p) => p.id)).toEqual([
      second.id,
      third.id,
    ]);
    await held.release();
    finish(2);
    finish(3);
    const done = await eventually(async () => {
      const d = await view();
      // The last prompt's status arrives just before its event, the last of the session.
      const ended = d.events.filter((e) => e.event.type === "prompt.completed").length;
      return d.session.status === "idle" && ended === d.prompts.length && d;
    });
    await stream.waitFor(() => stream.durable().some((f) => f.seq === done.lastSeq));
    const streamed = stream
      .durable(EventTypes.workSessionEvent)
      .map(({ seq, data }) => ({ seq, ...WorkSessionEventPayload.parse(data) }));
    expect(streamed).toEqual(done.events.filter((row) => row.seq > initial.lastSeq));
    const prompts = [first, second, third];
    const ids = prompts.map((p) => p.id);
    expect(done.prompts.map((p) => p.id)).toEqual(ids);
    expect(done.assistantPrefixes?.items).toEqual([]);
    expect(done.prompts.map((p) => p.body === edited)).toEqual([false, true, false]);
    expect(executed.mock.calls.map(([session, p]) => [session, p.promptId, p.permissionMode])).toEqual(
      ids.map((pid) => [id, pid, "default"]),
    );
    expect(executed.mock.calls[1]![1].text === edited).toBe(true);
    const attempts = executed.mock.calls.map(([, p]) => PromptControlTarget.parse(p.controlTarget));
    expect(attempts.map((a) => a.promptId)).toEqual(ids);
    expect(new Set(attempts.map((a) => a.attemptId)).size).toBe(ids.length);
    const [original, repeated, ...later] = held.deliveries();
    expect(repeated?.id).toBe(original!.id);
    const commands = [original!, ...later].map((c) => c.id);
    expect(new Set(commands).size).toBe(ids.length);
    const effects = await coreEffects(stack, organizationId, id);
    expect(effects.commands.map((c) => [c.kind, c.id, c.status, c.prompt])).toEqual([
      ["session.start", expect.any(String), "acked", null],
      ...ids.map((pid, i) => ["prompt", commands[i], "acked", pid]),
    ]);
    expect(effects.usage).toBe(ids.length);
    expect(effects.actors).toHaveLength(2 * ids.length);
    for (const p of prompts) {
      for (const action of ["work_prompt.queued", "work_prompt.dispatched"]) {
        expect(effects.actors).toContainEqual(
          expect.objectContaining({
            action,
            author: p.authorUserId,
            prompt: p.id,
            device: host.deviceId,
            result: "success",
          }),
        );
      }
    }
    // Both operation receipts and billing attempts are owner-scoped under RLS.
    const writes = [
      ...prompts.map((p, i) => ({
        op: p.operationId,
        author: p.authorUserId,
        prompt: p.id,
        verb: i === 0 ? "start" : "submit",
      })),
      ...operations,
    ];
    const charges = prompts.map((p, i) => ({
      command: commands[i],
      device: host.deviceId,
      prompt: p.id,
      author: p.authorUserId,
      op: p.operationId,
      attempt: attempts[i]!.attemptId,
      delivery: "queue",
      mode: "default",
      payer: p.authorUserId,
      input: 1201 + i,
      output: 240,
    }));
    for (const { userId } of [requester, teammate]) {
      const ledger = await receipts(organizationId, userId, id);
      expect(ledger.operations).toEqual(writes.filter((w) => w.author === userId));
      expect(ledger.attempts).toEqual(charges.filter((c) => c.payer === userId));
    }
    expect(await receipts(world.foreignOrg, world.outsider.userId, id)).toEqual({
      operations: [],
      attempts: [],
    });

    const expected = attempts.map((a) => ({
      type: "assistant.message",
      attemptId: a.attemptId,
      messageId: `${a.promptId}-replay`,
      text: "Café 🪷 is ready.",
    }));
    for (const client of [requester.client, teammate.client]) {
      const replay = await verifyReplay(client, id, initial.lastSeq);
      expect(replay.session).toMatchObject({ id, status: "idle", offlineSince: null });
      expect(replay.prompts.map((p) => [p.id, p.authorUserId])).toEqual(
        prompts.map((p) => [p.id, p.authorUserId]),
      );
      expect(replay.events).toEqual(done.events);
      expect(replay.events.map((row) => row.event).filter((e) => e.type === "assistant.message")).toEqual(
        expected,
      );
      expect(replay.events.filter((r) => r.seq === prefix.firstSeq)).toHaveLength(1);
    }
    expect((await admin.request("POST", `${root}/${id}/archive`, {})).status).toBe(200);
    const positions = [];
    for (const client of [requester.client, teammate.client]) {
      expect((await sessionView(client, id)).session.status).toBe("archived");
      expect(await history(client, second.body)).toEqual([]);
      const hits = await history(client, edited);
      expect(hits.map((hit) => hit.sessionId)).toEqual([id]);
      const anchor = await transcript(client, id, hits[0]!.cursor);
      expect(anchor.items).toMatchObject([
        { kind: "prompt", seq: anchor.matchSeq, id: second.id, authorUserId: teammate.userId, body: edited },
      ]);
      positions.push(anchor.matchSeq);
    }
    expect(positions[0]).toBeGreaterThan(initial.lastSeq);
    expect(positions[1]).toBe(positions[0]);
    expect(await coreEffects(stack, organizationId, id)).toEqual(effects);
    expect(executed).toHaveBeenCalledTimes(3);
    for (const client of [world.denied.client, world.outsider.client]) {
      expect(await history(client, edited)).toEqual([]);
      expect((await client.request("GET", `${root}/${id}/transcript`)).status).toBe(404);
      expect((await client.request("GET", `${root}/${id}`)).status).toBe(404);
      const denied = await subscribeTopic(stack.baseUrl, client, `ws:${id}`, initial.lastSeq);
      try {
        expect(denied.outcome).toBe("error");
        expect(denied.durable()).toEqual([]);
      } finally {
        denied.close();
      }
    }
  } finally {
    live?.close();
    try {
      await daemon?.stop();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  }
}, 45_000);

async function connectCodex(sessions?: string[]) {
  await world.device.close();
  const peer = await FakeDevice.openPaired(stack.baseUrl, world.token);
  world.device = peer;
  peer.send({
    type: "hello",
    protocolVersion: 1,
    resume: 1,
    checkout: 1,
    park: 1,
    assistantSegments: 1,
    eventReceipts: 1,
    controlTargets: 1,
    device: { name: "Continuity host", platform: "darwin", host: "desktop" },
    runtimes: [
      { id: "codex", installed: true, loggedIn: true, version: "0.160.0", capabilities: resumeCapabilities },
    ],
  });
  const welcome = ServerToDeviceFrame.parse(await peer.next(() => true));
  if (welcome.type !== "welcome" || !welcome.park) throw new Error("Expected a signed park offer");
  expect(welcome).toMatchObject({ resume: 1, checkout: 1, eventReceipts: 1, assistantSegments: 1 });
  peer.send({ type: "resume", sessions });
  const reply = ServerToDeviceFrame.parse(await peer.next(() => true));
  if (reply.type !== "resume.ack" || !reply.cursors) throw new Error("Expected committed cursors");
  peer.seq = Math.max(0, ...reply.cursors.map((row) => row.localSeq));
  await deviceBarrier(peer);
  return { peer, park: welcome.park.requestId, cursors: reply.cursors };
}

async function followSources(organizationId: string, userId: string, id: string) {
  return stack.built.core.db.withTenant(
    { organizationId, userId },
    async (tx) =>
      (
        await tx.execute(sql`
      select split_part(dedupe_key,':',2) as event, source_ref_id as source
      from app.notices where kind='work_session.follow' and link_ref_id=${id}
      order by created_at,id`)
      ).rows,
  );
}

it("a role change clears cached actions before the next operation", async () => {
  const { host, requester, teammate, sponsor: observer, deviceId, projectId, organizationId, unitId } = world;
  await grantSessionActions(admin, teammate.userId, [G.DIFF_VIEW], unitId);
  await grantSessionActions(admin, requester.userId, [G.APPROVE, G.FULL_CONTROL], unitId);
  await shareDevice(host.client, deviceId, requester.userId);
  const { peer, park } = await connectCodex([]);
  const { id, reserved } = await requestLaunch(projectId, "codex");
  const path = `${root}/${id}`;
  const start = await peer.command("session.start", id);
  const runtimeSessionId = `thread-${id}`;
  const baseSha = "a".repeat(40);
  expect(start.payload.checkout).toBe(1);
  peer.ack(start.id);
  peer.event(id, {
    type: "session.started",
    runtime: "codex",
    runtimeSessionId,
    startCommandId: start.id,
    checkout: { kind: "commit", baseSha },
  });
  peer.event(id, { type: "session.state", status: "idle" });
  const first = await peer.command("prompt", id);
  const { promptId, attemptId } = PromptControlTarget.parse(first.payload.controlTarget);
  expect(promptId).toBe(reserved);
  peer.ack(first.id);
  peer.event(id, { type: "prompt.started", promptId });
  await deviceBarrier(peer);

  const assign = async (userId: string, template: "viewer" | "collaborator", expectedRevision: number) => {
    const res = await requester.client.request("PUT", `${path}/participants/${userId}/template`, {
      template,
      expectedRevision,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ template, userId, sessionId: id, revision: expectedRevision + 1 });
    await settled(stack, organizationId);
  };
  await assign(observer.userId, "viewer", 0);
  expect((await observer.client.request("PUT", `${path}/follow`)).status).toBe(200);
  const approvalId = randomUUID();
  peer.emitApproval(id, { approvalId, tool: "Write", paths: ["notes.txt"] });
  await deviceBarrier(peer);
  const decide = (client: TestClient) =>
    client.request("POST", `${path}/approvals/${approvalId}`, { decision: "once" });
  expect((await decide(observer.client)).status).toBe(403);
  expect((await decide(requester.client)).status).toBe(200);
  const decision = await peer.command("approval.resolve", id);
  expect(decision.payload).toMatchObject({ approvalId, decision: "once" });
  peer.ack(decision.id);
  peer.event(id, { type: "approval.resolved", approvalId, decision: "once" });
  peer.event(id, { type: "assistant.segment", attemptId, messageId: "partial", text: "Á", start: 0, end: 2 });
  await deviceBarrier(peer);
  expect(
    (
      await requester.client.request("POST", `${path}/interrupt`, {
        expectedActivePromptId: promptId,
        expectedAttemptId: attemptId,
      })
    ).status,
  ).toBe(200);
  const interrupt = await peer.command("interrupt", id);
  expect(interrupt.payload.controlTarget).toEqual({ promptId, attemptId });
  peer.ack(interrupt.id);
  peer.event(id, {
    type: "prompt.completed",
    promptId,
    interrupted: true,
    usage: { inputTokens: 7, outputTokens: 2 },
  });
  peer.ack((await peer.command("diff.request", id)).id);
  await deviceBarrier(peer);
  const before = await sessionView(teammate.client, id);
  expect(before.assistantPrefixes?.items).toMatchObject([{ attemptId, text: "Á", interrupted: true }]);
  expect(before.viewerCan).toContain(G.DIFF_VIEW);
  const review = async (source: FakeDevice) => {
    const pending = teammate.client.request("GET", `${path}/diff`);
    const cmd = await source.command("diff.request", id);
    source.send({
      type: "diff.result",
      requestId: cmd.id,
      sessionId: id,
      projectLocalId: cmd.payload.projectLocalId,
      baseState: "commit",
      baseSha,
      git: true,
      headSha: "b".repeat(40),
      branch: "review",
      dirty: true,
      conflict: false,
      truncated: false,
      files: [{ path: "notes.txt", status: "modified", additions: 1, deletions: 0 }],
      patch: "diff --git a/notes.txt b/notes.txt\n+synthetic review\n",
    });
    source.ack(cmd.id);
    const result = await pending;
    expect(result.status).toBe(200);
    expect(WorkSessionDiff.parse(result.body)).toMatchObject({ baseSha, branch: "review" });
    await deviceBarrier(source);
  };
  // Remote launch consent was decided for the requester. A different
  // controller still needs use of this host to dispatch a private diff.
  const noHost = await teammate.client.request("GET", `${path}/diff`);
  expect(noHost.status).toBe(409);
  expect(noHost.body?.error).toMatchObject({ code: "checkout_unavailable" });
  await deviceBarrier(peer);
  expect(peer.pending("diff.request")).toEqual([]);
  await shareDevice(host.client, deviceId, teammate.userId);
  await settled(stack, organizationId);
  await review(peer);
  await assign(teammate.userId, "viewer", 0);
  const restricted = await sessionView(teammate.client, id);
  expect(restricted.viewerCan).toContain(G.VIEW);
  expect(restricted.viewerCan).not.toContain(G.DIFF_VIEW);
  expect(restricted.session).toMatchObject({ id, diffStat: null, branch: null });
  expect((await teammate.client.request("GET", `${path}/diff`)).status).toBe(404);
  const op = { operationId: randomUUID(), body: randomUUID() };
  const queue = () => teammate.client.request("POST", `${path}/prompts`, op);
  expect((await queue()).status).toBe(403);
  await deviceBarrier(peer);
  expect(peer.pending("diff.request")).toEqual([]);
  expect(peer.pending("prompt")).toEqual([]);
  await assign(teammate.userId, "collaborator", 1);
  await review(peer);
  const cursor = peer.seq;
  peer.send({ type: "park", requestId: park });
  expect(await peer.next((f) => f.type === "park.ack" || f.type === "error")).toEqual({
    type: "park.ack",
    requestId: park,
  });
  const offline = await sessionView(requester.client, id);
  expect(offline.session).toMatchObject({ status: "host_offline", offlineSince: expect.any(String) });

  const unknown = await connectCodex();
  expect(unknown.cursors).toEqual([{ sessionId: id, localSeq: cursor }]);
  const queued = await queue();
  expect(queued.status).toBe(200);
  const later = WorkPrompt.parse(queued.body);
  expect((await queue()).body?.id).toBe(later.id);
  expect((await sessionView(teammate.client, id)).session).toMatchObject({
    id,
    status: "host_offline",
    offlineSince: offline.session.offlineSince,
  });
  await deviceBarrier(unknown.peer);
  expect(unknown.peer.pending("session.start")).toEqual([]);
  expect(unknown.peer.pending("prompt")).toEqual([]);

  // Only explicit inventory permits a replacement, and the provider launch
  // must be acknowledged before it can receive the other author's work.
  const { peer: restarted, cursors } = await connectCodex([]);
  expect(cursors).toEqual(unknown.cursors);
  const resume = await restarted.command("session.start", id);
  expect(resume.id).not.toBe(start.id);
  expect(resume.payload).toMatchObject({
    resumeRuntimeSessionId: runtimeSessionId,
    runtime: "codex",
    permissionMode: "default",
  });
  expect(resume.payload).not.toHaveProperty("checkout");
  expect(restarted.pending("prompt")).toEqual([]);
  restarted.ack(resume.id);
  const next = await restarted.command("prompt", id);
  expect(next.payload.promptId).toBe(later.id);
  restarted.ack(next.id);
  const resumed = PromptControlTarget.parse(next.payload.controlTarget);
  expect(resumed.promptId).toBe(later.id);
  expect(resumed.attemptId).not.toBe(attemptId);
  const answer = {
    type: "assistant.message",
    attemptId: resumed.attemptId,
    messageId: "partial",
    text: "Continued",
  };
  restarted.event(id, { type: "prompt.started", promptId: later.id });
  restarted.event(id, answer);
  restarted.event(id, answer);
  restarted.event(id, {
    type: "prompt.completed",
    promptId: later.id,
    usage: { inputTokens: 10, outputTokens: 5 },
  });
  restarted.ack((await restarted.command("diff.request", id)).id);
  await deviceBarrier(restarted);
  const done = await sessionView(teammate.client, id);
  expect(done.session).toMatchObject({ id, offlineSince: null, status: "idle" });
  expect(done.prompts.map((p) => [p.id, p.authorUserId, p.status])).toEqual([
    [promptId, requester.userId, "cancelled"],
    [later.id, teammate.userId, "completed"],
  ]);
  expect(done.assistantPrefixes).toEqual(before.assistantPrefixes);
  expect(done.events.map((row) => row.event).filter((e) => e.type === "assistant.message")).toEqual([answer]);
  const effects = await coreEffects(stack, organizationId, id);
  expect(effects.commands.map((c) => [c.id, c.prompt, c.status])).toEqual([
    [start.id, null, "acked"],
    [first.id, promptId, "acked"],
    [resume.id, null, "acked"],
    [next.id, later.id, "acked"],
  ]);
  expect(effects.usage).toBe(2);
  // A later attempt reused the runtime message ID. Its final cannot consume the
  // earlier interrupted answer, even on a fresh HTTP read after replacement.
  for (const reader of [requester.client, teammate.client]) {
    const page = await transcript(reader, id);
    expect(page.before).toBeNull();
    expect(
      page.items.filter((r) => r.kind === "event" && r.event.type.startsWith("assistant.")),
    ).toMatchObject([
      {
        seq: before.assistantPrefixes!.items[0]!.firstSeq,
        event: { type: "assistant.checkpoint", attemptId, messageId: "partial", text: "Á", start: 0, end: 2 },
      },
      { event: answer },
    ]);
  }
  expect(await followSources(organizationId, observer.userId, id)).toEqual([
    { event: "waiting_approval", source: approvalId },
    { event: "device_disconnected", source: expect.any(String) },
    { event: "prompt_completed", source: later.id },
  ]);
  expect(await followSources(organizationId, teammate.userId, id)).toEqual([]);
  expect(await followSources(world.foreignOrg, world.outsider.userId, id)).toEqual([]);
}, 45_000);
