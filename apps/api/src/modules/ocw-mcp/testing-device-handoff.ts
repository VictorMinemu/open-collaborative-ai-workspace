import { randomUUID } from "node:crypto";
import { WorkspaceMcpGrant } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import { changeDevice, type DeviceChange } from "../../testing-device-change";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { fixtureMcp } from "../../testing-workspace-mcp";
import { CLAUDE_CATALOG, connectWithProject, invite, pairDevice, startSession } from "../../testing-workzone";
import type { DeviceCommandRow, DeviceWorkspaceRelay } from "../device";
import { holdFrame } from "../device/testing-frame-order";
import { createDeviceWorkspace } from "./device-calls";

const options = { host: "service" as const, workspaceMcp: fixtureMcp };

/** Real grants and real socket delivery. Observe the reply before the hub's transport checks,
 * so a stale projection cannot hide behind a second refusal lower in the stack. */
export function workspaceHandoff() {
  let stack: DeviceReplicas;
  let admin: TestClient;
  let author: { organizationId: string; userId: string };
  let sql: pg.Client;
  beforeAll(async () => {
    stack = await startDeviceReplicas();
    sql = new pg.Client({ connectionString: stack.db.superuserUrl });
    await sql.connect();
    admin = new TestClient(stack.baseUrl);
    const setup = await admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Ada",
      email: "ada@example.test",
      password: "correct-horse-battery",
      orgName: "Workspace test",
    });
    expect(setup.status).toBe(200);
    const ids = setup.body as { user: { id: string }; organization: { id: string } };
    author = { organizationId: ids.organization.id, userId: ids.user.id };
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
    await stack?.stop();
  }, 60_000);
  return async (change: DeviceChange, label: string = change) => {
    const { client } = await invite(stack, admin, `worker-${label}@example.test`, "Worker", "developer");
    const paired = await pairDevice(stack, client, "Service");
    const { deviceHub, core, workSession, workspaceMcp } = stack.built;
    const factory = createDeviceWorkspace(core, workSession, workspaceMcp);
    let relay: DeviceWorkspaceRelay | undefined;
    let start: DeviceCommandRow | undefined;
    let pending: Promise<void> | void;
    const sent: string[] = [];
    deviceHub.setWorkspaceMcp((ref, hello, current, send) => {
      const link = factory(ref, hello, current, (frame) => {
        sent.push(frame.type);
        send(frame);
      });
      relay = link;
      return {
        ...link,
        grant(row) {
          if (row.kind === "session.start") start = row;
          return link.grant(row);
        },
        dispatchWorkspaceMcp(frame, at) {
          pending = link.dispatchWorkspaceMcp(frame, at);
        },
      };
    });
    const projectLocalId = randomUUID();
    const { device, projectId } = await connectWithProject(
      stack,
      client,
      paired.token,
      { localId: projectLocalId, name: `Workspace ${label}` },
      options,
    );
    let other: FakeDevice | undefined;
    const gate = holdFrame();
    const reconciliation = holdFrame();
    const inventory = Promise.withResolvers<void>();
    const scans = new Set<Promise<void>>();
    async function close() {
      gate.release();
      reconciliation.release();
      inventory.resolve();
      await Promise.all(scans);
      vi.restoreAllMocks();
      await other?.close();
      await device.close();
      deviceHub.setWorkspaceMcp(factory);
    }
    try {
      await sql.query("update app.devices set runtime_catalog=$2::jsonb where id=$1", [
        paired.deviceId,
        JSON.stringify([CLAUDE_CATALOG]),
      ]);
      const sessionId = await startSession(client, device, projectId);
      const prompt = await client.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
        body: "Project summary",
      });
      expect(prompt.status).toBe(200);
      const promptId = prompt.body?.id;
      if (typeof promptId !== "string" || !relay || !start) throw Error("Missing prompt or workspace");
      const command = await device.command("prompt", sessionId);
      device.ack(command.id);
      device.event(sessionId, { type: "prompt.started", promptId });
      const grant = WorkspaceMcpGrant.parse(command.payload.workspaceMcp);
      await eventually(
        async () =>
          (await sql.query("select status from app.work_prompts where id=$1", [promptId])).rows[0]?.status ===
          "running",
      );
      const call = () => ({
        type: "workspace.mcp.call" as const,
        sessionId,
        promptId,
        generation: grant.generation,
        requestId: randomUUID(),
        call: { name: "whoami" as const, arguments: {} },
      });
      const positive = call();
      device.send(positive);
      expect((await device.next((m) => m.requestId === positive.requestId)).response).toMatchObject({
        status: "ok",
        name: "whoami",
      });
      expect(sent.splice(0)).toEqual(["workspace.mcp.result"]);
      const successes = async () =>
        Number(
          (
            await sql.query(
              "select count(*) as n from app.audit_events where action='workspace_mcp.call' and result='success' and resource_id=$1",
              [sessionId],
            )
          ).rows[0].n,
        );
      expect(await successes()).toBe(1);
      const ready = relay;
      return {
        stack,
        client,
        sessionId,
        promptId,
        device,
        call,
        grant,
        relay: ready,
        start,
        close,
        gate,
        workspaceMcp,
        workSession,
        sent,
        successes,
        sql,
        async proposal() {
          const memory = stack.built.memory;
          const args = await core.db.withTenant(author, async (tx) => {
            const scope = await memory.ensureScope(tx, { kind: "org" });
            const file = await memory.writeFile(
              tx,
              { kind: "user", userId: author.userId },
              { op: "create", scopeId: scope.id, path: `team-${randomUUID()}.md`, content: "First edition" },
            );
            if (!file) throw Error("Missing note");
            return {
              op: "propose",
              change: "append",
              scopeId: scope.id,
              noteId: file.id,
              revision: 1,
              body: "Updated team notes",
              requestId: randomUUID(),
            };
          });
          const state = async () =>
            (
              await sql.query(
                `select
               (select count(*)::int from app.memory_proposals where file_id=$1) as proposals,
               (select count(*)::int from app.workspace_mcp_sources where work_session_id=$2 and source_id=$1) as sources`,
                [args.noteId, sessionId],
              )
            ).rows[0];
          return { frame: { ...call(), call: { name: "memory", arguments: args } }, memory, state };
        },
        async handoff(scheduleCleanup = false) {
          // Pause the peer after its new connection commits, before normal
          // inventory reconciliation independently clears the old MCP generation.
          // The independent 2.5 s reconciliation may otherwise close the
          // old socket during handoff. Run its actual scan after the held
          // operation to isolate authority checks from periodic cleanup.
          const background = deviceHub as unknown as { reconcileConnections(): Promise<void> };
          const scan = background.reconcileConnections.bind(background);
          vi.spyOn(background, "reconcileConnections").mockImplementation(() => {
            const task = inventory.promise.then(scan);
            scans.add(task);
            return task;
          });
          // Queue a real scan so this scenario includes the same housekeeping on fast hosts.
          if (scheduleCleanup) void background.reconcileConnections();
          const handler = stack.peer.built.deviceHub.sessionHandler!;
          const hello = handler.onHello.bind(handler);
          vi.spyOn(handler, "onHello").mockImplementationOnce((...args) =>
            reconciliation.run(() => hello(...args)),
          );
          // A binding change now parks the session immediately and retires its
          // MCP generation. Simulate an interrupted fast path so the stale
          // operation must still be refused by the binding check alone.
          const interrupted =
            change === "rotate" || change === "replace"
              ? vi.spyOn(handler, "onOffline").mockRejectedValueOnce(new Error("transient"))
              : undefined;
          other = await changeDevice(stack, client, paired, change, options, [sessionId]);
          if (change !== "revoke") {
            await reconciliation.entered();
            if (interrupted) {
              expect(interrupted).toHaveBeenCalledTimes(1);
              expect(interrupted.mock.calls[0]?.[0].deviceId).toBe(paired.deviceId);
              // Exercise the durable follow-up on a real second replica. The
              // new link is current, so it must not park it or retire the offer.
              expect(await stack.built.core.jobs.drain("device.reconcile_sessions")).toBeGreaterThan(0);
            }
            expect(
              (await sql.query("select mcp_generation from app.work_sessions where id=$1", [sessionId]))
                .rows[0]?.mcp_generation,
            ).toBe(grant.generation);
            expect(ready.offer(sessionId, "claude-code")?.current?.grant.generation).toBe(grant.generation);
          }
        },
        async finish(beforeCleanup?: () => void) {
          gate.release();
          await gate.finished();
          await pending;
          // A delayed operation and the independent socket cleanup are different writers.
          beforeCleanup?.();
          inventory.resolve();
          await Promise.all(scans);
          if (other) {
            reconciliation.release();
            await reconciliation.finished();
            other.send({
              type: "projects.sync",
              projects: [
                {
                  localId: projectLocalId,
                  name: `Workspace ${label}`,
                  gitRemote: null,
                  defaultBranch: "main",
                },
              ],
            });
            await other.next((m) => m.type === "projects.ack");
          }
          expect(sent).toEqual([]);
          for (const link of [device, other])
            expect(link?.frames.some((m) => m.type === "workspace.mcp.result") ?? false).toBe(false);
        },
      };
    } catch (error) {
      await close();
      throw error;
    }
  };
}
