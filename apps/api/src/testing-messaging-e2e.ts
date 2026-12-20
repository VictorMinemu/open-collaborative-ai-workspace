// Started only by the messaging harness. Its isolated peer is injected in place of the worker transport.
import { createHash, randomBytes } from "node:crypto";
import { duplexPair } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { answerGrant, brokerGrant, sendBootstrap, wire } from "@ocw/contracts/messaging-wire";
import { checkSchema } from "@ocw/db";
import { z } from "zod";
import { syntheticPeer } from "../../messaging-whatsapp/src/testing-peer";
import { runWorker } from "../../messaging-whatsapp/src/worker";
import { buildApp } from "./app";
import { loadConfig } from "./config/env";
import { egressFor } from "./lib/egress";
import { type ConnectWorker, workerConnector } from "./modules/messaging";

function unavailable() {
  return new Error("Messaging fixture unavailable");
}
async function start() {
  const cfg = process.env;
  const key = cfg.OCW_E2E_MESSAGING_KEY;
  if (
    !key ||
    !/^[a-f0-9]{64}$/.test(key) ||
    cfg.OCW_E2E_MESSAGING !== "1" ||
    cfg.HOST !== "127.0.0.1" ||
    cfg.OCW_MODEL_PROVIDER !== "mock" ||
    cfg.OCW_MESSAGING_TEST_URL !== `http://fake-messaging:${cfg.OCW_E2E_FAKE_PORT}` ||
    cfg.OCW_AI_MOCK_BASE_URL !== `http://127.0.0.1:${cfg.OCW_E2E_FAKE_PORT}/v1` ||
    !/^ocw-msg-\d{2,3}$/.test(cfg.COMPOSE_PROJECT_NAME ?? "") ||
    new URL(cfg.DATABASE_URL ?? "").pathname !== "/ocw_e2e"
  )
    throw unavailable();
  cfg.NODE_ENV = "test";
  cfg.OCW_MESSAGING_TARIFFS = JSON.stringify([
    {
      revision: 1,
      model: { provider: "mock", backend: "mock", modelId: "mock-1" },
      providerRevision: `fixture-${createHash("sha256").update(key).digest("hex").slice(0, 20)}`,
      from: "2020-01-01T00:00:00Z",
      until: "2099-01-01T00:00:00Z",
      maxInput: 8192,
      maxOutput: 512,
      maxReasoning: 0,
      overhead: 2,
      inputPerMillion: 5000,
      outputPerMillion: 15000,
      reasoningPerMillion: 0,
      conversionNumerator: 3,
      conversionDenominator: 2,
      selfHosted: false,
    },
  ]);
  const env = await loadConfig();
  if (
    env.NODE_ENV !== "test" ||
    env.OCW_JOBS_WORKER !== "on" ||
    env.OCW_EGRESS_TEST_HOSTS.get("fake-messaging") !== "127.0.0.1" ||
    (await checkSchema(env.DATABASE_URL)).status !== "ok"
  )
    throw unavailable();
  const dropped = new Set<() => void>();
  const rpc = async (body: Record<string, unknown>) => {
    const response = await egressFor(env).fetch(
      `${env.OCW_MESSAGING_TEST_URL}/__messaging`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      },
      { maxBytes: 65536, timeoutMs: 3000 },
    );
    if (!response.ok) throw unavailable();
    return z
      .object({
        mode: z.string().optional(),
        identity: z.string().optional(),
        events: z.array(z.unknown()).optional(),
        stale: z.boolean().optional(),
      })
      .parse(await response.json());
  };
  const messagingWorker: ConnectWorker = async (lease, until) => {
    const scope = { id: lease.linkId, epoch: lease.epoch };
    const { identity } = await rpc({ ...scope, op: "attach" });
    if (!identity) throw unavailable();
    const fake = syntheticPeer(
      identity,
      async (payload) => (await rpc({ ...payload, ...scope })).mode ?? "unknown",
    );
    const [server, client] = duplexPair();
    const token = randomBytes(32).toString("hex");
    const { boot } = answerGrant(token, brokerGrant(token, "open", lease, until), "http://172.22.4.2:3128");
    const controller = wire(server, boot, "controller");
    const cleanup = () => controller.close();
    dropped.add(cleanup);
    void runWorker(client, fake.provider).catch(cleanup);
    setImmediate(() => void sendBootstrap(server, boot).catch(cleanup));
    void (async () => {
      try {
        while (controller.live()) {
          if (!fake.ready()) {
            await delay(20);
            continue;
          }
          const next = await rpc({ ...scope, op: "pull" });
          if (next.stale) break;
          for (const event of next.events ?? []) if (controller.live()) fake.signal(event);
        }
      } catch {
        /* Close this worker only. */
      } finally {
        cleanup();
        dropped.delete(cleanup);
        await rpc({ ...scope, op: "close" }).catch(() => {});
      }
    })();
    return { wire: controller, renew: async (expires) => controller.renew(expires) };
  };
  // Only the isolated process can substitute a deployed test broker. Stall a key acknowledgment
  // here, before dispatch to the production controller. Never inspect the write payload.
  const deployed = cfg.OCW_E2E_MESSAGING_BROKER === "1";
  const brokerPort = cfg.OCW_E2E_SANDBOX_PORT;
  if (
    deployed &&
    (!brokerPort ||
      !/^\d{4,5}$/.test(brokerPort) ||
      brokerPort.slice(0, -2) !== cfg.COMPOSE_PROJECT_NAME?.split("-").at(-1))
  )
    throw unavailable();
  const broker: ConnectWorker = async (lease, until) => {
    const connect = workerConnector({ url: `http://127.0.0.1:${brokerPort}`, token: key });
    const upstream = await connect(lease, until);
    const seen = async (stage: "write" | "fenced" | "committed") => {
      const result = await egressFor(env).fetch(
        `http://fake-messaging:${brokerPort}/fixture/observe`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ id: lease.linkId, epoch: lease.epoch, stage }),
        },
        { maxBytes: 128, timeoutMs: 12500 },
      );
      if (result.status !== 204) throw unavailable();
    };
    return {
      ...upstream,
      wire: {
        ...upstream.wire,
        handle: (fn) =>
          upstream.wire.handle(async (frame) => {
            if (frame.kind !== "write") return fn(frame);
            await seen("write");
            try {
              const result = await fn(frame);
              await seen("committed");
              return result;
            } catch {
              await seen("fenced");
              throw unavailable();
            }
          }),
      },
    };
  };
  const built = await buildApp(env, { messagingWorker: deployed ? broker : messagingWorker, logger: false });
  const stop = () => {
    for (const close of dropped) close();
    void built.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  await built.app.listen({ host: env.HOST, port: env.PORT });
}
start().catch(() => {
  console.error("Isolated messaging API startup failed.");
  process.exitCode = 1;
});
