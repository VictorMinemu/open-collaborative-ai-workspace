import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { eventually } from "../../testing-device";
import {
  deviceBarrier,
  grantSessionActions,
  sessionView,
  submitPrompt,
  workSessionCore,
} from "../../testing-work-session-core";
import { startSession } from "../../testing-workzone";

let stack: TestStack;
let admin: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    name: "Host",
    email: "dispatcher@example.test",
    password: randomUUID(),
    orgName: "Action controls",
  });
  expect(setup.status).toBe(200);
  core = await workSessionCore(stack, admin, su);
});

afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

const start = () =>
  startSession(admin, core.device, core.projectId, { title: "Authority", visibility: { kind: "project" } });

async function receipt(id: string) {
  const result = await su.query(
    `select c.status,c.error,c.sent_at, c.payload ? 'text' as has_body,
      p.status as prompt_status from app.device_commands c join app.work_prompts p
      on p.id::text=c.payload->>'promptId' and p.work_session_id=c.work_session_id
        and p.organization_id=c.organization_id
      where c.id=$1 and c.organization_id=$2`,
    [id, core.organizationId],
  );
  expect(result.rowCount).toBe(1);
  return result.rows[0];
}

/** Stop after the last asynchronous hydration and policy callback. The real
 * authenticated send, lock acquisition and mutation still run in the hub. */
async function paused(id: string, run: () => Promise<string>, change: (commandId: string) => Promise<void>) {
  const hub = stack.built.deviceHub;
  const original = hub.withCurrentSocket.bind(hub);
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<string>();
  const spy = vi.spyOn(hub, "withCurrentSocket").mockImplementation(async (...args) => {
    const cmd = args[3];
    if (cmd?.workSessionId === id && cmd.kind === "prompt") {
      if (!args[2]) entered.reject(new Error("Unexpected refusal before the paused send"));
      else {
        entered.resolve(cmd.id);
        await held.promise;
      }
    }
    return original(...args);
  });
  const pending = run();
  try {
    const commandId = await Promise.race([entered.promise, pending.then(() => entered.promise)]);
    expect((await receipt(commandId)).status).toBe("pending");
    await change(commandId);
    held.resolve();
    const promptId = await pending;
    await eventually(async () => {
      const r = await receipt(commandId);
      return r.status !== "pending" && r.prompt_status === "failed";
    });
    await deviceBarrier(core.device);
    expect(core.device.frames.some((f) => f.type === "command" && f.id === commandId)).toBe(false);
    expect(await receipt(commandId)).toMatchObject({
      status: "failed",
      error: "access_revoked",
      sent_at: null,
      has_body: false,
      prompt_status: "failed",
    });
    return promptId;
  } finally {
    held.resolve();
    spy.mockRestore();
    await pending;
  }
}

async function deny(subjectId: string, permission: string) {
  const id = randomUUID();
  await su.query(
    "insert into app.permission_rules (id, organization_id, subject_kind, subject_id, permission, effect, scope_unit_id) values ($1,$2,'user',$3,$4,'deny',$5)",
    [id, core.organizationId, subjectId, permission, core.unitId],
  );
  return async () => {
    await su.query("delete from app.permission_rules where id=$1 and organization_id=$2", [
      id,
      core.organizationId,
    ]);
  };
}

async function complete(id: string, promptId: string) {
  const { device } = core;
  const cmd = await device.command("prompt", id);
  expect(cmd.payload.promptId).toBe(promptId);
  expect(cmd.payload).not.toHaveProperty("promptAuthority");
  device.ack(cmd.id);
  device.emitTurn(id, { promptId, text: "Done" });
  await deviceBarrier(device);
}

it("the author loses audience while hydration is paused", async () => {
  const { teammate, organizationId, unitId, device } = core;
  const id = await start();
  await complete(id, await submitPrompt(teammate.client, id));
  let successor = "";
  try {
    const promptId = await paused(
      id,
      () => submitPrompt(teammate.client, id),
      async () => {
        const removed = await su.query(
          "delete from app.unit_memberships where organization_id=$1 and unit_id=$2 and user_id=$3",
          [organizationId, unitId, teammate.userId],
        );
        expect(removed.rowCount).toBe(1);
        successor = await submitPrompt(admin, id);
      },
    );
    await complete(id, successor);
    const view = await sessionView(admin, id);
    expect(view.prompts.find((p) => p.id === promptId)?.status).toBe("failed");
    expect(view.prompts.find((p) => p.id === successor)?.status).toBe("completed");
    expect(device.pending("prompt").filter((f) => f.sessionId === id)).toEqual([]);
    expect((await teammate.client.request("GET", "/api/v1/work-sessions/" + id)).status).toBe(404);
  } finally {
    await su.query(
      "insert into app.unit_memberships(organization_id,unit_id,user_id,role) values ($1,$2,$3,'member') on conflict do nothing",
      [organizationId, unitId, teammate.userId],
    );
  }
});

for (const [name, grain] of [
  ["module", "work_session.*"],
  ["explicit queue", G.QUEUE],
  ["author", G.PROMPT],
] as const) {
  it("rechecks the " + name + " permission at the final write", async () => {
    const { teammate } = core;
    const id = await start();
    const send = async () => {
      const response = await teammate.client.request("POST", "/api/v1/work-sessions/" + id + "/prompts", {
        body: randomUUID(),
        requestedMode: "queue",
      });
      expect(response.status).toBe(200);
      return String(response.body!.id);
    };
    await complete(id, await send());
    let restore: (() => Promise<void>) | undefined;
    try {
      await paused(id, send, async () => {
        restore = await deny(teammate.userId, grain);
      });
    } finally {
      await restore?.();
    }
  });
}

it("discards a replaced execution grant even for the same prompt and host", async () => {
  const id = await start();
  await paused(
    id,
    () => submitPrompt(admin, id),
    async (commandId) => {
      const changed = await su.query(
        `update app.work_prompts p set execution_grant=jsonb_set(p.execution_grant,'{id}',to_jsonb($1::text))
        from app.device_commands c where c.id=$2 and c.organization_id=$3 and c.work_session_id=$4
        and p.id::text=c.payload->>'promptId' and p.organization_id=c.organization_id and p.work_session_id=c.work_session_id`,
        [randomUUID(), commandId, core.organizationId, id],
      );
      expect(changed.rowCount).toBe(1);
    },
  );
});

it("rechecks the retained MCP audience independently of project membership", async () => {
  const { teammate, organizationId, host } = core;
  const id = await start();
  await complete(id, await submitPrompt(teammate.client, id));
  await paused(
    id,
    () => submitPrompt(teammate.client, id),
    async () => {
      await su.query(
        "insert into app.workspace_mcp_audience(organization_id,work_session_id,user_id) values($1,$2,$3)",
        [organizationId, id, host.userId],
      );
      await su.query("update app.work_sessions set mcp_bound=true where id=$1 and organization_id=$2", [
        id,
        organizationId,
      ]);
    },
  );
});

async function consentVisible(id: string, actor: string, userId: string | null = null) {
  return stack.built.core.db.withTenant({ organizationId: core.organizationId, userId }, async (tx) => {
    const result = await tx.execute(sql`select 1 from app.work_session_consent(${id}::uuid,${actor}::uuid)`);
    return result.rows.length === 1;
  });
}

async function running() {
  const { device } = core;
  const id = await start();
  const first = await submitPrompt(admin, id);
  const cmd = await device.command("prompt", id);
  device.ack(cmd.id);
  device.event(id, { type: "prompt.started", promptId: first });
  await deviceBarrier(device);
  return { id, first };
}

async function finish(id: string, first: string) {
  core.device.event(id, {
    type: "prompt.completed",
    promptId: first,
    usage: { inputTokens: 0, outputTokens: 0 },
  });
  await deviceBarrier(core.device);
}

it("a third controller can steer the current attempt without becoming its author", async () => {
  const { requester, teammate, device, unitId, sponsor } = core;
  const rule = (await grantSessionActions(admin, requester.userId, [G.STEER], unitId)).get(G.STEER)!;
  try {
    const { id, first } = await running();
    const queued = await submitPrompt(teammate.client, id);
    expect(await consentVisible(id, requester.userId)).toBe(false);
    const response = await requester.client.request(
      "POST",
      `/api/v1/work-sessions/${id}/prompts/${queued}/steer`,
    );
    expect(response.status).toBe(200);
    expect(await consentVisible(id, requester.userId)).toBe(true);
    expect(await consentVisible(id, sponsor.userId)).toBe(false);
    expect(await consentVisible(id, requester.userId, teammate.userId)).toBe(false);
    const cmd = await device.command("prompt", id);
    expect(cmd.payload).toMatchObject({ promptId: queued, delivery: "steer" });
    expect(cmd.payload).not.toHaveProperty("promptAuthority");
    device.ack(cmd.id);
    device.event(id, { type: "prompt.steered", promptId: queued, intoPromptId: first });
    await finish(id, first);
    expect(await consentVisible(id, requester.userId)).toBe(false);
  } finally {
    expect((await admin.request("DELETE", "/api/v1/permission-rules/" + rule)).status).toBe(200);
  }
});

for (const grain of [G.QUEUE, G.REORDER_QUEUE] as const) {
  it("rechecks the author edit or third-party reorder before delivery of " + grain, async () => {
    const { requester, teammate, unitId } = core;
    let restore: (() => Promise<void>) | undefined;
    const grants = await grantSessionActions(
      admin,
      requester.userId,
      grain === G.QUEUE ? [grain] : [G.QUEUE, grain],
      unitId,
    );
    try {
      const { id, first } = await running();
      const queued = await submitPrompt(grain === G.QUEUE ? requester.client : teammate.client, id);
      const prior = await sessionView(requester.client, id);
      const row = prior.prompts.find((p) => p.id === queued)!;
      const expected = { expectedVersion: row.version, expectedQueueRevision: prior.session.queueRevision };
      const edit = {
        operationId: randomUUID(),
        ...expected,
        ...(grain === G.QUEUE ? { body: randomUUID() } : { index: 0 }),
      };
      const path = `/api/v1/work-sessions/${id}/prompts/${queued}`;
      if (grain === G.REORDER_QUEUE) {
        expect(
          (
            await requester.client.request("PATCH", path, {
              ...expected,
              operationId: randomUUID(),
              body: randomUUID(),
            })
          ).status,
        ).toBe(403);
        const after = await sessionView(requester.client, id);
        expect(after.prompts).toEqual(prior.prompts);
        expect(after.session.queueRevision).toBe(prior.session.queueRevision);
      }
      expect((await requester.client.request("PATCH", path, edit)).status).toBe(200);
      expect(await consentVisible(id, requester.userId)).toBe(true);
      await paused(
        id,
        async () => {
          await finish(id, first);
          return queued;
        },
        async () => {
          // One's own message follows prompting (ADR-0176): only a deny takes it away.
          if (grain === G.QUEUE) {
            restore = await deny(requester.userId, grain);
            return;
          }
          expect(
            (await admin.request("DELETE", "/api/v1/permission-rules/" + grants.get(grain))).status,
          ).toBe(200);
          grants.delete(grain);
        },
      );
      expect(await consentVisible(id, requester.userId)).toBe(false);
    } finally {
      await restore?.();
      for (const rule of grants.values())
        expect((await admin.request("DELETE", "/api/v1/permission-rules/" + rule)).status).toBe(200);
    }
  });
}

it("the controller loses STEER while the target and author retain their own rights", async () => {
  const { requester, teammate, unitId } = core;
  await grantSessionActions(admin, requester.userId, [G.STEER], unitId);
  let restore: (() => Promise<void>) | undefined;
  const { id, first } = await running();
  const queued = await submitPrompt(teammate.client, id);
  const steer = async () => {
    const response = await requester.client.request(
      "POST",
      `/api/v1/work-sessions/${id}/prompts/${queued}/steer`,
    );
    expect(response.status).toBe(200);
    return queued;
  };
  await paused(id, steer, async () => {
    restore = await deny(requester.userId, G.STEER);
  });
  const view = await sessionView(requester.client, id);
  expect(view.viewerCan).toContain(G.PROMPT);
  expect(view.viewerCan).not.toContain(G.STEER);
  expect(view.prompts.find((p) => p.id === first)?.status).toBe("running");
  expect(view.prompts.find((p) => p.id === queued)?.status).toBe("failed");
  await finish(id, first);
  await restore?.();
});
