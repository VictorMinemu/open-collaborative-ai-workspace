import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { changeDevice, type DeviceChange, deviceChanges } from "../../testing-device-change";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { invite, pairDevice, startSession } from "../../testing-workzone";
import { DeviceAuthorityLost } from "../device";
import { holdFrame } from "../device/testing-frame-order";
import { type WorkLiveSocket, waitFor, waitState, workLiveSocket } from "./live-testing";

const options = { browser: { version: 1 as const, optIn: true } };
const ORIGIN = "http://localhost:3000";

function environment() {
  let stack: DeviceReplicas;
  let admin: TestClient;
  beforeAll(async () => {
    stack = await startDeviceReplicas();
    admin = new TestClient(stack.baseUrl);
    const setup = await admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Ada",
      email: "ada@example.test",
      password: "correct-horse-battery",
      orgName: "Independent fixtures",
    });
    expect(setup.status).toBe(200);
  }, 60_000);
  afterAll(async () => {
    await stack?.stop();
  }, 60_000);
  return async (change: DeviceChange) => {
    const { client } = await invite(stack, admin, `viewer-${change}@example.test`, "Viewer", "developer");
    const paired = await pairDevice(stack, client, "Viewing device");
    return { stack, client, paired };
  };
}

describe("a completed browser reconciliation retains its original reply destination", () => {
  const fixture = environment();
  it.each(deviceChanges)(
    "cancels a pending reply on %s",
    async (change) => {
      const { stack, client, paired } = await fixture(change);
      const core = stack.built.core;
      const handler = stack.built.deviceHub.browserHandler!;
      const original = handler.onHello!.bind(handler);
      const active = new AsyncLocalStorage<true>();
      const gate = holdFrame();
      let committed = false;
      let finished = false;
      let lost = false;
      let replies = 0;
      let sender: FakeDevice | undefined;
      let replacement: FakeDevice | undefined;
      const run = core.db.withTenant.bind(core.db);
      const tenant = vi.spyOn(core.db, "withTenant").mockImplementation(async (...args) => {
        const value = await run(...args);
        if (active.getStore() && !committed) {
          committed = true;
          await gate.run(async () => {});
        }
        return value;
      });
      const hello = vi.spyOn(handler, "onHello").mockImplementation(async (device, frame, reply) => {
        if (device.deviceId !== paired.deviceId) return original(device, frame, reply);
        try {
          await active.run(true, () =>
            original(device, frame, (out) => {
              replies++;
              return reply(out);
            }),
          );
        } catch (error) {
          lost = error instanceof DeviceAuthorityLost;
          throw error;
        } finally {
          finished = true;
        }
      });
      try {
        // An orphaned page would normally receive a close. The callback waits
        // outside the transaction, exactly between reconciliation and the reply.
        sender = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, {
          ...options,
          browserPages: [{ sessionId: randomUUID(), signedIn: true }],
        });
        await gate.entered();
        replacement = await changeDevice(stack, client, paired, change, options);
        gate.release();
        await eventually(async () => finished);
        expect(lost).toBe(true);
        expect(replies).toBe(0);
      } finally {
        gate.release();
        hello.mockRestore();
        tenant.mockRestore();
        await sender?.close().catch(() => {});
        await replacement?.close().catch(() => {});
      }
    },
    30_000,
  );
});

describe("a delivered focus hint and the next pending one have separate lifetimes", () => {
  const fixture = environment();
  it.each(deviceChanges)(
    "keeps the acknowledged hint, cancels the pending publish on %s",
    async (change) => {
      const { stack, client, paired } = await fixture(change);
      const sender = await FakeDevice.connect(stack.baseUrl, paired.token, undefined, options);
      const core = stack.built.core;
      const live = stack.built.workBrowser.live()!;
      const onFocus = live.onFocus.bind(live);
      const gate = holdFrame();
      let deferred = false;
      let lost = false;
      let publishes = 0;
      const focus = vi.spyOn(live, "onFocus").mockImplementation((device, frame) => {
        if (!deferred) return onFocus(device, frame);
        return gate.run(async () => {
          try {
            await onFocus(device, frame);
          } catch (error) {
            lost = error instanceof DeviceAuthorityLost;
            throw error;
          }
        });
      });
      const publish = core.bus.publish.bind(core.bus);
      const events = vi.spyOn(core.bus, "publish").mockImplementation((channel, value) => {
        if (channel === "ocw:wb:focus") publishes++;
        return publish(channel, value);
      });
      let viewer: WorkLiveSocket | undefined;
      let replacement: FakeDevice | undefined;
      try {
        sender.send({
          type: "projects.sync",
          projects: [{ localId: "focus", name: "Focus", gitRemote: null, defaultBranch: "main" }],
        });
        await sender.next((f) => f.type === "projects.ack");
        const projects = (await client.request("GET", "/api/v1/projects")).body!.projects as { id: string }[];
        const sessionId = await startSession(client, sender, projects[0]!.id);
        const prompt = await client.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
          body: "Review the sample view",
        });
        expect(prompt.status).toBe(200);
        const command = await sender.command("prompt", sessionId);
        sender.ack(command.id);
        sender.event(sessionId, { type: "prompt.started", promptId: prompt.body!.id as string });
        sender.browserEvent(sessionId, { kind: "opened", origin: ORIGIN });
        const socket = await workLiveSocket(stack.peer.baseUrl, await client.token(), sessionId);
        viewer = socket;
        await waitState(socket, "live");
        socket.socket.send(JSON.stringify({ type: "take" }));
        const held = await sender.next(
          (f) => f.type === "browser.lease" && f.sessionId === sessionId && f.state === "held",
        );
        await waitState(socket, "controlling");
        const hint = { type: "browser.focus", sessionId, leaseId: held.leaseId };
        sender.send({ ...hint, sensitive: true });
        await waitFor(() => socket.json.some((f) => f.type === "focus" && f.sensitive === true));
        expect(publishes).toBe(1);
        deferred = true;
        sender.send({ ...hint, sensitive: false });
        await gate.entered();
        replacement = await changeDevice(stack, client, paired, change, options);
        gate.release();
        await gate.finished();
        expect(lost).toBe(true);
        expect(publishes).toBe(1);
        expect(socket.json.filter((f) => f.type === "focus").length).toBe(1);
      } finally {
        gate.release();
        events.mockRestore();
        focus.mockRestore();
        viewer?.close();
        await sender.close().catch(() => {});
        await replacement?.close().catch(() => {});
      }
    },
    30_000,
  );
});
