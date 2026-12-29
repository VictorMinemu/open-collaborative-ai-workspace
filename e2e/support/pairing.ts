import { type KeyObject, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, expect, type Page } from "@playwright/test";
import {
  type ProtectedDeviceProvider,
  protectedSignerSlots,
  type ServiceKeyState,
} from "../../apps/local-runtime/src/device-key-store.ts";
import { enroll } from "../../apps/local-runtime/src/enroll.ts";
import {
  type PairingAuthority,
  PairingCancelledError,
  PairingError,
  type PairOptions,
  pairByDeviceCode,
} from "../../apps/local-runtime/src/pair.ts";
import { CreateEnrollmentResponse, TypedEnrollmentCode } from "../../packages/contracts/src/device.ts";
import { checksumOf } from "./headless-server";

/** Only the signed-in synthetic owner can issue a one-use code. Keep it out of reports. */
async function issueCode(issuer: APIRequestContext) {
  const reply = await issuer.post("/api/v1/devices/enrollments", { maxRedirects: 0 });
  try {
    if (reply.status() === 200) {
      const issued = CreateEnrollmentResponse.safeParse(await reply.json());
      if (issued.success) {
        const value = TypedEnrollmentCode.safeParse(issued.data.code);
        if (value.success) return value.data;
      }
    }
    throw new Error("Expected a one-use code from the device owner");
  } finally {
    await reply.dispose();
  }
}

/** A disposable supervisor for the genuine terminal flow. Only its in-memory signer can see the
 * private keys. Replay the original poll in this process and discard the complete transcript. */
export function protectedTerminal(apiUrl: string, machine: string) {
  const origin = new URL(apiUrl);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) || origin.username || origin.password)
    throw new Error("Expected the isolated device workspace");
  const home = mkdtempSync(join(tmpdir(), "ocw-grant-"));
  const config = join(home, "runtime.json");
  const context = {
    origin: origin.origin,
    clientId: "ocw-runtime",
    account: "fixture",
    manager: "none" as const,
    uid: 1234,
    reference: randomUUID(),
  };
  const slots = new Map<string, KeyObject>();
  const pending = new Map<AbortController, Promise<string>>();
  let state: ServiceKeyState | null = null;
  const provider: ProtectedDeviceProvider = {
    ...protectedSignerSlots((_scope, id) => ({
      async save(key) {
        slots.set(id, key);
      },
      async load() {
        const key = slots.get(id);
        if (!key) throw new Error("Key unavailable");
        return key;
      },
    })),
    async attest() {
      return {
        manager: "none",
        uid: context.uid,
        account: context.account,
        kind: "restricted-signer",
        isolation: "restricted-helper",
      };
    },
    async read() {
      return structuredClone(state);
    },
    async replace(_scope, revision, next) {
      if (revision !== (state?.revision ?? null)) return false;
      state = structuredClone(next);
      return true;
    },
    authorize: (_scope, id) => slots.has(id),
  };
  const authority: PairingAuthority = {
    context,
    provider,
    keyStatus: async () => (state?.active && !slots.has(state.active.id) ? "lost" : "present"),
  };
  const tokenAbsent = () => !existsSync(join(home, "device-token"));
  const unpaired = () => tokenAbsent() && !existsSync(config) && !state?.active;
  /** Without a protected store the runtime may only ask for ADR-0104's announced keyless pairing: one start request
   * that carries no key and, when it gets no answer, leaves nothing saved on the device. */
  async function requireProtection() {
    const sent: { path: string; keyless: boolean }[] = [];
    const refused = await pairByDeviceCode({
      home,
      serverUrl: apiUrl,
      name: machine,
      warn: () => undefined,
      fetchFn: async (input, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        sent.push({
          path: new URL(String(input)).pathname,
          keyless: Object.keys(body).sort().join() === "name,platform,runtimeVersion",
        });
        throw new Error("Unexpected request");
      },
    }).then(
      () => false,
      (err) => err instanceof PairingError && err.reason === "refused",
    );
    const [only] = sent;
    return (
      refused && sent.length === 1 && only?.path === "/api/v1/devices/pairings" && only.keyless && unpaired()
    );
  }
  async function start(
    intent: "new" | "replace_lost_key",
    options: { dropResponse?: boolean; issuer?: APIRequestContext } = {},
  ) {
    const typed = options.issuer ? await issueCode(options.issuer) : undefined;
    const controller = new AbortController();
    let code = "",
      verification = "",
      checksum = "",
      request = "",
      polls = 0,
      recoveries = 0,
      displayed = false;
    const output: string[] = [];
    const sensitive = new Set<string>();
    if (typed) sensitive.add(typed);
    const out = (line: string) => {
      output.push(line);
      if (line.startsWith("User code ")) code = line.slice("User code ".length);
      if (line.startsWith("Direct link ")) verification = line.slice("Direct link ".length);
      if (line.startsWith("Key checksum ")) checksum = checksumOf(line);
      if (line.startsWith("Waiting for approval")) displayed = true;
    };
    const fetchFn: typeof fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      // The confirmation exchange is a different JSON request from an owner-review poll.
      if (path.endsWith("/pairings/token")) {
        polls++;
        request = String(init?.body);
        sensitive.add(new URLSearchParams(request).get("device_code") ?? "");
      }
      if (path.endsWith("/devices/token")) sensitive.add(JSON.parse(String(init?.body)).proof.signature);
      if (path.endsWith("/enroll")) sensitive.add(JSON.parse(String(init?.body)).public_key);
      if (path.endsWith("/pairings"))
        sensitive.add(new URLSearchParams(String(init?.body)).get("public_key") ?? "");
      if (path.endsWith("/complete") || path.endsWith("/recover")) {
        const body = JSON.parse(String(init?.body));
        sensitive.add(body.proof.signature);
        const auth = new Headers(init?.headers).get("authorization");
        if (auth) sensitive.add(auth.slice("Bearer ".length));
        if (path.endsWith("/recover")) recoveries++;
      }
      const reply = await fetch(url, init);
      if (options.dropResponse && path.endsWith("/complete") && reply.ok) {
        await reply.body?.cancel();
        throw new Error("Simulated lost reply");
      }
      return reply;
    };
    const opts: PairOptions = {
      home,
      serverUrl: apiUrl,
      name: machine,
      intent,
      authority,
      out,
      warn: out,
      fetchFn,
      signal: controller.signal,
    };
    const run = typed ? enroll({ ...opts, code: typed }) : pairByDeviceCode(opts);
    const done = run
      .then(
        (result) => {
          const raw = readFileSync(config, "utf8");
          const saved = JSON.parse(raw);
          const exposed = JSON.stringify([output, raw, result]);
          const keys = ["deviceId", "deviceKeyRef", "deviceName", "organizationId", "serverUrl", "webUrl"];
          const current = state?.active;
          const safe =
            tokenAbsent() &&
            current?.fingerprint === checksum &&
            current.recovery.deviceId === result.deviceId &&
            current.generation === result.generation &&
            saved.deviceId === result.deviceId &&
            saved.organizationId === result.organizationId &&
            saved.deviceKeyRef === context.reference &&
            Object.keys(saved).every((key) => keys.includes(key)) &&
            (statSync(config).mode & 0o777) === 0o600 &&
            ![...sensitive].some((secret) => exposed.includes(secret));
          return safe ? "approved" : "unsafe";
        },
        (err) =>
          err instanceof PairingCancelledError
            ? "cancelled"
            : err instanceof PairingError
              ? err.reason
              : "failed",
      )
      .catch(() => "failed")
      .finally(() => {
        pending.delete(controller);
        sensitive.clear();
        output.length = 0;
      });
    pending.set(controller, done);
    await expect.poll(() => displayed || !pending.has(controller), { timeout: 18000 }).toBe(true);
    if (!displayed || !code || !verification || !checksum || checksum !== state?.pending?.fingerprint)
      throw new Error("Missing terminal review");
    return {
      code,
      verification,
      checksum,
      done,
      polls: () => polls,
      recoveries: () => recoveries,
      cancel: () => controller.abort(),
      async replayRefused() {
        if (!request) return false;
        const reply = await fetch(`${apiUrl}/api/v1/devices/pairings/token`, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: request,
        });
        request = "";
        const body = (await reply.json()) as { error?: string };
        return reply.status === 400 && (body.error === "invalid_grant" || body.error === "expired_token");
      },
    };
  }
  function loseKey() {
    if (!state?.active || !slots.delete(state.active.id)) throw new Error("No active test device");
  }
  async function close() {
    for (const abort of pending.keys()) abort.abort();
    await Promise.allSettled([...pending.values()]);
    slots.clear();
    state = null;
    rmSync(home, { recursive: true, force: true });
  }
  return { start, loseKey, requireProtection, unpaired, close, active: () => state?.active?.recovery };
}

/** Keep URL parameters out of automation command diagnostics. */
export async function followPairingLink(page: Page, link: string) {
  try {
    await page.evaluate((url) => window.location.assign(url), link);
  } catch {
    throw new Error("Could not open device review");
  }
}

/**
 * Terminal pairing (07.12, RFC 8628 shape) from a test: what a server's `ocw-runtime enroll` does (start, then poll the
 * token route at the answered interval), and the owner's approval in Settings › Devices. Used by headless-pairing.spec
 * (07.12-07) and the server specs of 07.12-09 and 07.12-10. The device code stays in this process: it only ever goes in
 * request bodies to the API, never in a URL or a log line.
 */

/** Anonymous `POST /api/v1/devices/pairings`, like a server that has no token yet. */
export async function startPairing(apiUrl: string, body: StartPairingBody): Promise<StartPairingAnswer> {
  const res = await fetch(`${apiUrl}/api/v1/devices/pairings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error("Legacy pairing request refused");
  const answer = (await res.json()) as StartPairingAnswer;
  expect(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/u.test(answer.userCode)).toBe(true);
  return answer;
}

/** `StartPairingRequest` of `@ocw/contracts` (e2e keeps its own copy: it does not depend on the workspace packages). */
export interface StartPairingBody {
  name: string;
  platform: "darwin" | "linux" | "win32";
  runtimeVersion?: string;
}

/** `StartPairingResponse` of `@ocw/contracts`. */
export interface StartPairingAnswer {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

/** The fields of `EnrollDeviceResponse` the specs read. */
export interface PairingToken {
  deviceId: string;
  deviceToken: string;
  name?: string;
  webUrl?: string;
}

export type PollResult = { ok: true; token: PairingToken } | { ok: false; error: string };

/**
 * Polls `POST /api/v1/devices/pairings/token` at `intervalSeconds` (5 s, the answered interval; + 5 s on `slow_down`,
 * RFC 8628 §3.5) until the owner decides: the device token on approval, or the first error other than
 * `authorization_pending` / `slow_down` (`access_denied`, `expired_token`). Fails the test after `timeoutMs`.
 */
export async function pollPairingToken(
  apiUrl: string,
  deviceCode: string,
  { timeoutMs = 60_000, intervalSeconds = 5 }: { timeoutMs?: number; intervalSeconds?: number } = {},
): Promise<PollResult> {
  const deadline = Date.now() + timeoutMs;
  let interval = intervalSeconds;
  for (;;) {
    const res = await fetch(`${apiUrl}/api/v1/devices/pairings/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode }),
    });
    const json = (await res.json().catch(() => null)) as
      | (PairingToken & { error?: { code?: string } })
      | null;
    if (res.ok && json) return { ok: true, token: json };
    const code = json?.error?.code ?? `http_${res.status}`;
    if (code === "slow_down") interval += 5;
    else if (code !== "authorization_pending" && res.status !== 429) return { ok: false, error: code };
    if (Date.now() + interval * 1000 > deadline) {
      throw new Error("No pairing decision before the deadline");
    }
    await new Promise((r) => setTimeout(r, interval * 1000));
  }
}

/**
 * The owner's side: opens the link the server printed (`verificationUriComplete`, already signed in), checks the code
 * matches, optionally renames the device and presses Approve. Resolves once the dialog says it waits for the server.
 */
export async function approvePairingInUi(
  page: Page,
  verificationUriComplete: string,
  name?: string,
): Promise<void> {
  await followPairingLink(page, verificationUriComplete);
  const dialog = page.getByTestId("pair-approve-dialog");
  const userCode = new URL(verificationUriComplete).searchParams.get("pair") ?? "";
  await expect
    .poll(async () => (await dialog.getByTestId("pair-request-code").textContent()) === userCode, {
      timeout: 15000,
    })
    .toBe(true);
  if (name !== undefined) await dialog.getByTestId("pair-request-name").fill(name);
  await dialog.getByTestId("pair-approve").click();
  await expect(dialog.getByTestId("pair-approved")).toBeVisible();
}
