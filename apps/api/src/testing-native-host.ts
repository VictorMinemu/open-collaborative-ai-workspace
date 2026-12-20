// Test-only TLS entry to the same disposable workspace. It adds no route to
// the shipped app, rewrites no credentials, and never selects a live provider.
import { createServer } from "node:https";
import {
  checkFixtureEndpoints,
  checkFixtureHost,
  deviceControl,
  deviceOrigin,
  faultPlan,
  fixturePath,
} from "../../../e2e/native/fixture-control";
import { buildApp } from "./app";
import { loadEnv } from "./config/env";
import { localNativeProvider } from "./testing-native-provider";

export async function openNativeFixture(source: NodeJS.ProcessEnv, tls: { cert: Buffer; key: Buffer }) {
  checkFixtureHost(source);
  checkFixtureEndpoints(source);
  const env = loadEnv({
    NODE_ENV: "test",
    OCW_TEST_ROUTES: "on",
    OCW_JOBS_WORKER: "off",
    LOG_LEVEL: "silent",
    OCW_MODEL_PROVIDER: "mock",
    OCW_PUBLIC_API_URL: deviceOrigin,
    OCW_PUBLIC_WEB_URL: source.OCW_PUBLIC_WEB_URL,
    DATABASE_URL: source.DATABASE_URL,
    AUTH_DATABASE_URL: source.AUTH_DATABASE_URL,
    REDIS_URL: source.REDIS_URL,
    BETTER_AUTH_SECRET: source.BETTER_AUTH_SECRET,
    OCW_SETUP_TOKEN: source.OCW_SETUP_TOKEN,
    OCW_ENCRYPTION_KEY: source.OCW_ENCRYPTION_KEY,
  });
  const control = deviceControl();
  const provider = await localNativeProvider(control.accept);
  const server = await buildApp(
    { ...env, ...provider.env },
    {
      secretStore: provider.secretStore,
      nativePushFixture: provider.transport,
      logger: false,
    },
  ).catch(async (error) => {
    await provider.stop();
    throw error;
  });
  let faults = faultPlan("initial");
  const listener = createServer(
    { ...tls, minVersion: "TLSv1.2", requestTimeout: 20_000 },
    async (req, res) => {
      try {
        const { method, url, headers } = req;
        const kind = fixturePath(req.socket.remoteAddress, method, url, headers);
        res.setHeader("cache-control", "no-store");
        if (!url || !method || !kind) {
          res.writeHead(404);
          res.end();
          return;
        }
        if (kind === "test") {
          const state = control.take(url);
          res.writeHead(state ? 200 : 204, { "content-type": "text/plain" });
          res.end(state ?? undefined);
          return;
        }
        const fault = faults;
        if (fault.before(method, url)) {
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const data of req) {
          const part = Buffer.from(data);
          size += part.length;
          if (size > 262144) {
            res.destroy();
            return;
          }
          chunks.push(part);
        }
        if (method !== "GET" && method !== "POST" && method !== "PATCH") {
          res.destroy();
          return;
        }
        const reply = await server.app.inject({
          method,
          url,
          headers,
          remoteAddress: "127.0.0.1",
          ...(size ? { payload: Buffer.concat(chunks) } : {}),
        });
        // Drop only a committed decision in the ambiguous-response scenario.
        // A retried mutation is refused and makes the entire measurement fail.
        if (fault.after(method, url, reply.statusCode)) {
          res.destroy();
          return;
        }
        for (const header of ["content-type", "set-cookie", "cache-control"]) {
          const value = reply.headers[header];
          if (value !== undefined) res.setHeader(header, value);
        }
        res.writeHead(reply.statusCode);
        res.end(reply.rawPayload);
      } catch {
        res.destroy();
      }
    },
  );
  async function close() {
    try {
      control.reset();
      if (listener.listening) {
        const stopped = new Promise<void>((resolve) => listener.close(() => resolve()));
        listener.closeAllConnections();
        await stopped;
      }
    } finally {
      try {
        await server.close();
      } finally {
        await provider.stop();
      }
    }
  }
  try {
    await server.app.ready();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(6978, "127.0.0.1", resolve);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    async step(input: Parameters<typeof control.step>[0]) {
      faults = faultPlan(input.step);
      control.step(input);
      if (input.scenario === "notifications" && input.step === "display") {
        const dispatched = await server.core.jobs.drain("notice.native_alert");
        if (!dispatched || provider.counts.malformed || provider.counts.wrong)
          throw Error("Missing verified local delivery");
      }
    },
    verifyStep() {
      control.verifyStep();
      faults.check();
    },
  };
}
