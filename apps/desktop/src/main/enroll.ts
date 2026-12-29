import { z } from "zod";
import { DESKTOP_CLIENT_ID } from "../../../local-runtime/src/desktop-identity.js";
import {
  confirmDeviceKey,
  PairingCancelledError,
  PairingError,
  type PairingReview,
  type PairOptions,
  pairWithCandidate,
  rotateWithCandidate,
} from "../../../local-runtime/src/pair.js";
import { type EnrollArgs, EnrollResult } from "../shared/ipc";
import { normalizeServerUrl } from "../shared/urls";
import type { ConfigStore, DesktopPairing } from "./config-store";
import { readHealth } from "./preview-origin";

type FetchFn = typeof fetch;
type DesktopTransport = Pick<PairOptions, "now" | "fetchFn" | "sleep" | "signal"> & {
  onReview: (review: PairingReview) => void;
  onCommit?: () => void;
};
export class EnrollError extends Error {
  constructor(readonly reason: "denied" | "expired" | "cancelled" | "locked" | "refused") {
    super("Desktop pairing could not be completed.");
  }
}

/** Main-process only. The transport displays a short comparison code and never emits terminal output. */
export async function pairDesktop(store: ConfigStore, input: DesktopPairing, options: DesktopTransport) {
  let fingerprint: string | undefined;
  try {
    options.signal?.throwIfAborted();
    const candidate = await store.preparePairing(input);
    const expected = candidate.signer.fingerprint;
    fingerprint = expected;
    const { binding } = await pairWithCandidate({
      ...options,
      ...candidate,
      clientId: DESKTOP_CLIENT_ID,
      name: input.deviceName,
      intent: input.intent,
      serverUrl: input.apiUrl,
      webOrigin: input.webUrl,
      out: () => {},
      releaseExpired: async (saved) => {
        await store.releaseExpired(saved);
        fingerprint = undefined;
      },
      remember: (review) => {
        options.signal?.throwIfAborted();
        options.onCommit?.();
        return store.remember(expected, review);
      },
    });
    options.signal?.throwIfAborted();
    if (input.intent === "replace_lost_key") {
      const reopened = await store.preparePairing(input);
      await confirmDeviceKey({ ...options, serverUrl: input.apiUrl }, reopened, binding);
    }
    await store.promote(expected, binding);
  } catch (error) {
    // A lost reply may already have committed. Retain its encrypted key until a new read-only proof succeeds.
    if (fingerprint) await store.discardPending(fingerprint).catch(() => {});
    if (options.signal?.aborted || error instanceof PairingCancelledError) throw new EnrollError("cancelled");
    if (error instanceof PairingError) throw new EnrollError(error.reason);
    throw new EnrollError(store.identity().state === "locked" ? "locked" : "refused");
  }
}
type Ready = Extract<EnrollResult, { state: "ready" }>;

/** One owner observation per window. A duplicate click can only observe the existing request. */
export class DesktopEnrollment {
  private active?: { abort: AbortController; committing: boolean; view: EnrollResult };
  private finished = false;
  private failure?: Ready["failure"];
  private pending = Promise.resolve();

  constructor(
    private readonly store: ConfigStore,
    private readonly restart: () => Promise<void>,
    private readonly transport: Pick<DesktopTransport, "sleep" | "now" | "fetchFn"> = {},
  ) {}

  private view(): EnrollResult {
    if (this.active) return this.active.view;
    const local = this.store.identity();
    if (local.state === "locked") return { state: "locked" };
    if (this.finished && local.state === "signed") return { state: "complete" };
    const intent =
      local.state === "recovery"
        ? local.intent === "rotation"
          ? "reconnect"
          : local.intent
        : local.state === "signed"
          ? "reconnect"
          : local.state === "lost"
            ? "replace_lost_key"
            : local.state === "legacy"
              ? "upgrade"
              : "new";
    const parsed = EnrollResult.safeParse({
      state: "ready",
      intent,
      recovery: local.state === "recovery",
      ...(intent !== "new" ? { targetId: local.deviceId } : {}),
      ...(this.failure ? { failure: this.failure } : {}),
    });
    return parsed.success ? parsed.data : { state: "locked" };
  }

  /** Explicit main-process command. A renderer can only ask to reconnect
   * an already committed identity, never initiate a key change. */
  rotate(): Promise<void> {
    if (this.active) return this.pending;
    this.finished = false;
    this.failure = undefined;
    const task = {
      abort: new AbortController(),
      committing: true,
      view: { state: "working" } as EnrollResult,
    };
    this.active = task;
    this.pending = (async () => {
      try {
        await this.rotateProtected(false);
        await this.restart();
        this.finished = true;
      } catch (error) {
        this.failure = error instanceof EnrollError ? error.reason : "restart";
        throw error instanceof EnrollError ? error : new EnrollError("refused");
      } finally {
        if (this.active === task) this.active = undefined;
      }
    })();
    return this.pending;
  }

  private async rotateProtected(recoveryOnly: boolean) {
    let fingerprint: string | undefined;
    try {
      const serverUrl = this.store.config.apiUrl;
      if (!serverUrl) throw new Error();
      const candidate = await this.store.prepareRotation();
      if (!candidate.active) throw new Error();
      const expected = candidate.signer.fingerprint;
      fingerprint = expected;
      const options = { ...this.transport, serverUrl };
      const binding = await rotateWithCandidate({
        ...options,
        recoveryOnly,
        active: candidate.active,
        candidate,
        openCurrent: () => this.store.openRotationKey(expected),
        remember: (next) => this.store.remember(expected, next),
      });
      await confirmDeviceKey(options, await this.store.prepareRotation(), binding);
      await this.store.promote(expected, binding);
    } catch {
      if (fingerprint) await this.store.discardPending(fingerprint).catch(() => {});
      throw new EnrollError(this.store.identity().state === "locked" ? "locked" : "refused");
    }
  }

  handle(args: EnrollArgs): EnrollResult {
    if (args.action === "cancel") {
      if (this.active && !this.active.committing) {
        this.active.view = { state: "working" };
        this.active.abort.abort();
      }
      return this.view();
    }
    const view = this.view();
    if (args.action === "status" || view.state !== "ready" || view.intent !== args.intent) return view;
    const { apiUrl, webUrl } = this.store.config;
    if (!apiUrl || !webUrl) return { ...view, failure: "refused" };
    const { deviceName, intent } = args;
    const task = {
      abort: new AbortController(),
      committing: view.recovery || intent === "reconnect",
      view: { state: "working" } as EnrollResult,
    };
    this.active = task;
    this.failure = undefined;
    const { signal } = task.abort;
    this.pending = (async () => {
      try {
        if (intent === "reconnect" && view.recovery) await this.rotateProtected(true);
        else if (intent !== "reconnect") {
          await pairDesktop(
            this.store,
            { deviceName, intent, apiUrl, webUrl },
            {
              ...this.transport,
              signal,
              onReview: (review) => {
                signal.throwIfAborted();
                task.view = EnrollResult.parse({
                  state: "waiting",
                  deviceName,
                  intent,
                  ...(view.targetId ? { targetId: view.targetId } : {}),
                  ...review,
                });
              },
              onCommit: () => {
                task.committing = true;
                task.view = { state: "working" };
              },
            },
          );
        }
        signal.throwIfAborted();
        if (this.store.identity().state !== "signed") throw new EnrollError("locked");
        await this.restart();
        this.finished = true;
      } catch (error) {
        this.failure = error instanceof EnrollError ? error.reason : "restart";
      } finally {
        if (this.active === task) this.active = undefined;
      }
    })();
    return this.view();
  }

  /** The code on screen and the page where its owner reviews it, from this app's own request; null when none waits. */
  approval(): { userCode: string; url: string } | null {
    const view = this.view();
    const { webUrl } = this.store.config;
    if (view.state !== "waiting" || !webUrl) return null;
    const url = new URL("/settings/devices", webUrl);
    url.searchParams.set("pair", view.userCode);
    return { userCode: view.userCode, url: url.href };
  }

  settled() {
    return this.pending;
  }
  get busy() {
    return !!this.active;
  }
}

export interface ServerCheck {
  /** Valid external address. Installed windows never fetch it. */
  web: boolean;
  api: boolean;
  /** Short reason when something is unreachable. */
  message: string | null;
}

export async function checkServer(
  webUrl: string,
  apiUrl: string,
  fetchFn: FetchFn = fetch,
  timeoutMs = 5000,
): Promise<ServerCheck> {
  try {
    normalizeServerUrl(webUrl);
  } catch {
    return { web: false, api: false, message: "Check the workspace address." };
  }
  let origin: string;
  try {
    origin = normalizeServerUrl(apiUrl);
  } catch {
    return { web: true, api: false, message: "Check the API address." };
  }
  const target = `${origin}/health`;
  const unavailable = {
    web: true,
    api: false,
    message: `The API at ${origin} is not answering. Check the API address.`,
  };
  try {
    const response = await fetchFn(target, {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (
      response.status !== 200 ||
      response.redirected ||
      response.type === "opaqueredirect" ||
      (response.url && response.url !== target) ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
      Number(response.headers.get("content-length")) > 32768
    ) {
      await response.body?.cancel();
      return unavailable;
    }
    return z.object({ status: z.literal("ok") }).safeParse(await readHealth(response)).success
      ? { web: true, api: true, message: null }
      : unavailable;
  } catch {
    return unavailable;
  }
}
