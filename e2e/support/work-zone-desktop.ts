import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type { APIRequestContext } from "@playwright/test";
import { ConfigStore, type TokenCipher } from "../../apps/desktop/src/main/config-store";
import { buildDaemonEnv, prepareDesktopLaunch } from "../../apps/desktop/src/main/daemon-launch";
import { pairDesktop } from "../../apps/desktop/src/main/enroll";
import { DESKTOP_CLIENT_ID } from "../../apps/local-runtime/src/desktop-identity.js";
import { API_URL } from "../tests/env";
import { approveFixtureRequest } from "./device-review";

const unavailable = () => new Error("Isolated desktop unavailable");

/** Only random handles reach this fresh fixture's files. The private
 * in-memory store is released with the fixture and never opens Keychain. */
function disposableStore(): TokenCipher {
  const values = new Map<string, string>();
  return {
    isAvailable: () => true,
    encrypt(plain) {
      const handle = randomBytes(32);
      values.set(handle.toString("hex"), plain);
      return handle;
    },
    decrypt(handle) {
      const value = values.get(handle.toString("hex"));
      if (value === undefined) throw unavailable();
      return value;
    },
  };
}

export async function enrollFixtureDesktop(owner: APIRequestContext, home: string, deviceName: string) {
  const input = {
    apiUrl: API_URL,
    webUrl: process.env.OCW_E2E_BASE_URL ?? "http://localhost:3000",
    deviceName,
  };
  for (const origin of [input.apiUrl, input.webUrl]) {
    const url = new URL(origin);
    if (origin !== url.origin || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      throw unavailable();
  }
  const store = new ConfigStore(home, disposableStore());
  await store.load();
  await store.migrate();
  await store.update(input);
  const abort = new AbortController();
  let review: Promise<boolean> | undefined;
  try {
    await pairDesktop(
      store,
      { ...input, intent: "new" },
      {
        signal: abort.signal,
        onReview({ userCode, fingerprint }) {
          if (review) throw unavailable();
          review = approveFixtureRequest(
            owner,
            {
              code: userCode,
              checksum: fingerprint,
              name: deviceName,
              clientId: DESKTOP_CLIENT_ID,
            },
            () => !abort.signal.aborted,
          )
            .catch(() => false)
            .then((ok) => {
              if (!ok) abort.abort();
              return ok;
            });
        },
      },
    );
    if (!(await review) || !store.config.deviceId) throw unavailable();
    return { deviceId: store.config.deviceId, start: (env: NodeJS.ProcessEnv) => launch(store, env, home) };
  } catch {
    throw unavailable();
  } finally {
    abort.abort();
  }
}

async function launch(store: ConfigStore, base: NodeJS.ProcessEnv, home: string) {
  const identity = store.launchIdentity();
  if (identity?.kind !== "signed" || base.OCW_HOME !== home || base.OCW_RUNTIME_FAKE !== "1")
    throw unavailable();
  const handoff = prepareDesktopLaunch(identity, await store.controlAuthority());
  const env = buildDaemonEnv(base, { home, apiUrl: API_URL, electronAsNode: false });
  env.OCW_RUNTIME_FAKE = "1";
  env.OCW_RUNTIME_FAKE_DELAY_MS = base.OCW_RUNTIME_FAKE_DELAY_MS;
  env.OCW_RUNTIME_UPDATES = "off";
  env.OCW_PROJECTS_ROOT = base.OCW_PROJECTS_ROOT;
  const cwd = join(import.meta.dirname, "..", "..");
  const child = spawn(process.execPath, ["--import", "tsx", "apps/local-runtime/src/cli.ts", "run"], {
    env,
    cwd,
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  try {
    await once(child, "spawn");
    if (!child.pid) throw unavailable();
    await handoff.transfer(child.stdio[4] as Duplex, child.pid);
    return child;
  } catch {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit");
      child.kill("SIGTERM");
      await closed;
    }
    throw unavailable();
  }
}
