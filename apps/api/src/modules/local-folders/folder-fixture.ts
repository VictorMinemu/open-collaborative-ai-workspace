import { randomUUID } from "node:crypto";
import type { LocalFolderCall } from "@ocw/contracts";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { createClient } from "redis";
import { expect, vi } from "vitest";
import { FakeDevice, registerTestDevice, rotateTestDevice } from "../../testing-device";
import { pairSignedDevice } from "../../testing-device-grant";
import { type DeviceReplicas, startDeviceReplicas } from "../../testing-device-replicas";
import { returnStack } from "./testing-result";
import type { SnapshotStack } from "./testing-snapshot";

/** Synthetic markers are unique per run. Only the named turn and authorized
 * owner control should see private input, never a transport diagnostic. */
export function folderPrivacy() {
  const marker = randomUUID().replaceAll("-", "").slice(0, 16);
  const alias = "Reading " + marker;
  const content = "Authorised text " + marker;
  const path = "writing/part-" + marker + ".txt";
  const hostile = [
    "/private/fixture/" + marker,
    "Q:\\fixture\\" + marker,
    "\\\\synthetic\\folder\\" + marker,
    ["sk", "proj", marker.repeat(2)].join("-"),
  ];
  return { marker, content, path, alias, hostile };
}
async function secondOrganization(f: SnapshotStack) {
  const { invite, pairDevice } = await import("../../testing-workzone");
  const { FakeDevice } = await import("../../testing-device");
  const { client, userId } = await invite(f.stack, f.admin, "casey@example.test", "Casey", "developer");
  const { moveToNewOrganization } = await import("../../testing-dictation");
  const org = await moveToNewOrganization(f.seed, userId, "admin");
  const me = await client.request("GET", "/api/v1/me");
  expect(me.body).toMatchObject({ organization: { id: org }, user: { id: userId } });
  const device = await pairDevice(f.stack, client, "Second tenant");
  const link = await f.connect(undefined, device.token);
  const key = await FakeDevice.exchange(f.stack.baseUrl, device.token);
  const otherDevice = (route: string, body: unknown) =>
    fetch(f.stack.baseUrl + "/api/v1/runtime/local-folders/" + route, {
      method: route === "identity" ? "GET" : "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
        "x-ocw-folder-link": f.hub.folderConnection(device.deviceId)?.id ?? "",
      },
      ...(route === "identity" ? {} : { body: JSON.stringify(body) }),
    });
  expect(link).toBeDefined();
  const identity = await otherDevice("identity", {});
  expect(identity.status).toBe(200);
  expect(await identity.json()).toMatchObject({ organizationId: org, deviceId: device.deviceId });
  return { other: client, otherDevice };
}

export async function privateTestStack(x: ReturnType<typeof folderPrivacy>) {
  const spans = new InMemorySpanExporter();
  const [{ NodeSDK }, { HttpInstrumentation }, { PgInstrumentation }, { FastifyOtelInstrumentation }] =
    await Promise.all([
      import("@opentelemetry/sdk-node"),
      import("@opentelemetry/instrumentation-http"),
      import("@opentelemetry/instrumentation-pg"),
      import("@fastify/otel"),
    ]);
  const sdk = new NodeSDK({
    resourceDetectors: [],
    spanProcessors: [new SimpleSpanProcessor(spans)],
    instrumentations: [
      new HttpInstrumentation(),
      new PgInstrumentation(),
      new FastifyOtelInstrumentation({ registerOnInitialization: true }),
    ],
  });
  sdk.start();
  const { returnStack, hash } = await import("./testing-result");
  const { invite, settled } = await import("../../testing-workzone");
  const { eventually } = await import("../../testing-device");
  const logs: string[] = [],
    commands: string[] = [];
  const f = await returnStack({ alias: x.alias, logs, allowBot: true }).catch(async (e) => {
    await sdk.shutdown();
    throw e;
  });
  const tap = createClient({ url: f.stack.redis.getConnectionUrl() });
  async function close() {
    if (tap.isOpen) tap.destroy();
    try {
      await f.close();
    } finally {
      await sdk.shutdown();
    }
  }
  try {
    await tap.connect();
    await tap.monitor((line) => {
      commands.push(String(line));
    });
    const { client: peer } = await invite(f.stack, f.admin, "robin@example.test", "Robin", "developer");
    const second = await secondOrganization(f);
    function privateEnvelopes(label: string, value: unknown) {
      const text = JSON.stringify(value);
      expect(text.length, label).toBeGreaterThan(0);
      for (const needle of [x.marker, f.registration.nonce, f.cellToken, f.token, f.jwt]) {
        expect(text.includes(needle), label).toBe(false);
      }
    }
    async function verifyTraces() {
      await settled(f.stack);
      const probe = "folder-test-" + randomUUID();
      await f.core.bus.publish("ocw:test:probe", probe);
      await eventually(async () => commands.some((line) => line.includes(probe)) || undefined);
      const audits = await f.seed.query(
        "select action,result,resource_id,metadata from app.audit_events where action like 'local_folder.%'",
      );
      const replay = await f.seed.query("select stream_id,payload from app.stream_events");
      const envelopes = await f.seed.query("select kind,error,payload from app.device_commands");
      const jobs = await f.seed.query("select name,data from pgboss.job where name like 'local_folder.%'");
      expect(audits.rowCount).toBeGreaterThan(2);
      expect(replay.rowCount).toBeGreaterThan(0);
      expect(envelopes.rowCount).toBeGreaterThan(0);
      expect(jobs.rows.some((r) => r.name === "local_folder.supervise")).toBe(true);
      for (const j of jobs.rows) {
        expect(
          Object.keys(j.data).every((k) =>
            ["organizationId", "ownerId", "preparationId", "objectId"].includes(k),
          ),
        ).toBe(true);
      }
      for (const [name, records] of Object.entries({ audits, replay, envelopes, jobs }))
        privateEnvelopes(name, records.rows);
      expect(logs.some((line) => line.includes("local-folders"))).toBe(true);
      privateEnvelopes("debug log", logs);
      privateEnvelopes("Redis commands and invalidations", commands);
      const traces = spans
        .getFinishedSpans()
        .map((s) => ({ name: s.name, attributes: s.attributes, events: s.events, status: s.status }));
      expect(traces.length).toBeGreaterThan(0);
      expect(traces.some((s) => JSON.stringify(s).includes("local-folders"))).toBe(true);
      privateEnvelopes("trace attributes and events", traces);
    }
    async function cell(call: LocalFolderCall) {
      const response = await fetch(f.stack.baseUrl + "/agent-channel/v1/local-folders", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + f.cellToken },
        body: JSON.stringify({ eventId: f.eventId, toolCallId: randomUUID(), agentId: f.agentId, call }),
      });
      return { status: response.status, body: (await response.json()) as unknown };
    }
    return { ...f, peer, ...second, cell, close, privateEnvelopes, verifyTraces, hash, eventually };
  } catch (e) {
    await close();
    throw e;
  }
}
export type PrivacyStack = Awaited<ReturnType<typeof privateTestStack>>;

/** Real signed devices on one listener. The other instance changes a key or
 * removes authority while the first instance still holds an admitted request. */
export async function transportStack() {
  const logs: string[] = [];
  let replicas: DeviceReplicas | undefined;
  const f = await returnStack({
    logs,
    allowBot: true,
    startStack: async (options) => {
      replicas = await startDeviceReplicas(options);
      return replicas;
    },
  });
  if (!replicas) {
    await f.close();
    throw new Error("No second listener");
  }
  const servers: DeviceReplicas = replicas;
  const remote = { ...servers, ...servers.peer };
  const change = async (service: boolean, kind: "rotate" | "replace" | "revoke") => {
    const source = service ? f.service : { deviceId: f.deviceId, token: f.token };
    const { deviceId, token } = source;
    const actor = servers.clientOnPeer(service ? f.operator.client : f.owner);
    const bus = remote.built.core.bus;
    const send = bus.publish.bind(bus);
    const suppress = vi
      .spyOn(bus, "publish")
      .mockImplementation((channel, payload) =>
        channel === `ocw:device:${deviceId}` ? Promise.resolve() : send(channel, payload),
      );
    try {
      if (kind === "revoke") {
        expect((await actor.request("DELETE", `/api/v1/devices/${deviceId}`)).status).toBe(200);
        return;
      }
      const next =
        kind === "rotate"
          ? await rotateTestDevice(remote, token)
          : registerTestDevice(
              servers,
              await pairSignedDevice(remote, actor, { intent: "replace_lost_key", deviceId }),
            );
      expect(next.deviceId === deviceId).toBe(true);
      return { token: next.token, access: await FakeDevice.exchange(servers.baseUrl, next.token) };
    } finally {
      suppress.mockRestore();
    }
  };
  return { ...f, servers, change, logs };
}
