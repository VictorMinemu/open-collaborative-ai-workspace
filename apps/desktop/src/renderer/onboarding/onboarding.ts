// Onboarding page logic (bundled local renderer, talks to main only via window.ocwOnboarding).

import type {
  EnrollArgs,
  EnrollResult,
  OnboardingStatus,
  PairingCodeArgs,
  RuntimeInfo,
} from "../../shared/ipc";
import { onboardingRuntimeState } from "../../shared/runtime-state";
import { updatePanel } from "../../shared/update-panel";

interface Defaults {
  webUrl: string;
  apiUrl: string;
  deviceName: string;
  paired: boolean;
}
interface CheckResult {
  ok: boolean;
  webUrl?: string;
  apiUrl?: string;
  message: string | null;
}

interface OnboardingApi {
  defaults(): Promise<Defaults>;
  status(): Promise<OnboardingStatus>;
  checkServer(input: { webUrl: string; apiUrl?: string }): Promise<CheckResult>;
  enroll(input: EnrollArgs): Promise<EnrollResult>;
  /** Main copies the waiting code, or opens its review in the browser; false when no request is waiting. */
  pairingCode(action: PairingCodeArgs): Promise<boolean>;
  finish(skipPairing: boolean): Promise<unknown>;
  /** 07.13.1 (D-09): one of `UpdateActionArgs`; main checks it again. */
  updateAction(action: string): Promise<unknown>;
  retryRuntime(): Promise<unknown>;
  onStatus(cb: (s: OnboardingStatus) => void): void;
}

const api = (window as unknown as { ocwOnboarding: OnboardingApi }).ocwOnboarding;

type Step = "server" | "pair" | "done";

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el;
}
const input = (id: string) => $(id) as HTMLInputElement;
const button = (id: string) => $(id) as HTMLButtonElement;

/** Writes only a change: the pairing poll runs twice a second, and rewriting a text drops the person's selection. */
function setText(id: string, text: string): void {
  const el = $(id);
  if (el.textContent !== text) el.textContent = text;
}

let apiTouched = false;
let skipped = false;

function show(step: Step): void {
  const order: Step[] = ["server", "pair", "done"];
  for (const s of order) {
    const section = document.querySelector<HTMLElement>(`[data-step="${s}"]`);
    if (section) section.hidden = s !== step;
    const dot = document.querySelector<HTMLElement>(`[data-step-dot="${s}"]`);
    dot?.classList.toggle("active", s === step);
    dot?.classList.toggle("done", order.indexOf(s) < order.indexOf(step));
  }
  const focus: Record<Step, string> = { server: "web-url", pair: "device-name", done: "open-workspace" };
  requestAnimationFrame(() => $(focus[step]).focus());
}

function setError(id: string, message: string | null, field?: HTMLInputElement): void {
  const el = $(id);
  el.textContent = message ?? "";
  el.hidden = !message;
  if (field) field.setAttribute("aria-invalid", message ? "true" : "false");
}

function busy(btn: HTMLButtonElement, on: boolean): void {
  btn.disabled = on;
  btn.classList.toggle("busy", on);
}

/** Mirror of the main-process derivation, for the live hint only (main re-derives). */
function guessApi(web: string): string {
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(web) ? web : `http://${web}`);
    if (u.port === "3000") u.port = "4000";
    return u.origin;
  } catch {
    return "";
  }
}

/** 07.18.1 (D-12, D-13): the server's answer (through the daemon) decides, else the device's own login. */
function runtimeState(r: RuntimeInfo | undefined, s: OnboardingStatus): { tone: string; text: string } {
  return onboardingRuntimeState(
    r,
    r ? s.accountSources?.[r.id] : undefined,
    r ? s.missingRuntimes?.[r.id] : undefined,
  );
}

/** An update button's call is running: the button stays disabled until it returns. */
let updateActionRunning = false;
let lastStatus: OnboardingStatus | null = null;

/**
 * 07.13.1 (D-09): the app update as the tray shows it, in one slot under the header. The sentence (announced politely),
 * the release link (main checked the URL; the click opens it in the default browser through the window-open guard;
 * nothing is downloaded from here) and one button whose action main runs like the menu item. Nothing to say: hidden.
 * `updatePanel` (shared/update-panel.ts, unit-tested) picks the parts per kind:
 * - `link` → the link; `progress` and `error` → the sentence; `ready` → "Restart to update" (`restart`);
 * - `waiting` → the sentence and "Cancel the restart" (`cancelWait`);
 * - `move` → "Move OCW to Applications…" (`moveToApplications`), plus the link when an update is known.
 */
function renderUpdate(s: OnboardingStatus): void {
  const panel = updatePanel(s.appUpdate);
  const root = $("update-panel");
  const text = $("update-text");
  const link = $("update") as HTMLAnchorElement;
  const action = button("update-action");
  root.hidden = !panel;
  // An empty live region (collapsed by CSS) rather than a hidden one, so the next sentence is announced.
  const sentence = panel?.text ?? "";
  if (text.textContent !== sentence) text.textContent = sentence;
  if (panel?.tone) text.dataset.tone = panel.tone;
  else delete text.dataset.tone;
  if (panel?.link) {
    link.href = panel.link.url;
    $("update-label").textContent = panel.link.label;
  }
  link.hidden = !panel?.link;
  if (panel?.button) {
    if (action.textContent !== panel.button.label) action.textContent = panel.button.label;
    action.dataset.action = panel.button.action;
    action.classList.toggle("secondary", panel.button.tone === "secondary");
  } else delete action.dataset.action;
  action.hidden = !panel?.button;
  action.disabled = updateActionRunning;
}

async function onUpdateAction(): Promise<void> {
  const action = button("update-action").dataset.action;
  if (!action || updateActionRunning) return;
  updateActionRunning = true;
  button("update-action").disabled = true;
  try {
    await api.updateAction(action);
  } catch {
    // Refused or failed: main shows the outcome through the next status.
  } finally {
    updateActionRunning = false;
    button("update-action").disabled = false;
    if (lastStatus) renderUpdate(lastStatus);
  }
}

function renderStatus(s: OnboardingStatus): void {
  lastStatus = s;
  renderUpdate(s);
  const set = (key: string, tone: string, text: string) => {
    const li = document.querySelector<HTMLElement>(`[data-check="${key}"]`);
    if (!li) return;
    li.dataset.tone = tone;
    const state = li.querySelector(".state");
    if (state) state.textContent = text;
  };
  const runtimeTone =
    s.state === "online"
      ? "ok"
      : s.state === "connecting"
        ? "warn"
        : s.state === "needs_pairing"
          ? "warn"
          : "off";
  const runtimeText =
    s.state === "online"
      ? "Online"
      : s.daemon === "starting" && s.state === "connecting"
        ? "Starting…"
        : s.state === "connecting"
          ? "Running · connecting to server"
          : s.label;
  const problem = s.runtimeProblem;
  set("runtime", problem || s.pairAgain ? "warn" : runtimeTone, s.pairAgain ? "Needs pairing" : runtimeText);
  // An empty live region (collapsed by CSS) rather than a hidden one, so the reason is announced.
  const reason = $("runtime-problem-text");
  if (reason.textContent !== (problem ?? "")) reason.textContent = problem ?? "";
  $("runtime-problem").dataset.shown = String(!!problem);
  button("runtime-retry").hidden = !problem;
  const reported = s.runtimes.length > 0;
  for (const id of ["claude-code", "codex"]) {
    const r = s.runtimes.find((x) => x.id === id);
    // Without a runtime nothing checks the tools: "Checking…" would never end.
    const waiting = problem || s.daemon !== "running" ? "Not checked yet" : "Checking…";
    const st = reported ? runtimeState(r, s) : { tone: "off", text: waiting };
    set(id, st.tone, st.text);
  }
}

async function onServerSubmit(e: Event): Promise<void> {
  e.preventDefault();
  const btn = button("server-submit");
  busy(btn, true);
  setError("server-error", null, input("web-url"));
  try {
    const typedApi = input("api-url").value.trim();
    const res = await api.checkServer({
      webUrl: input("web-url").value,
      ...(typedApi ? { apiUrl: typedApi } : {}),
    });
    if (!res.ok || !res.webUrl || !res.apiUrl) {
      setError("server-error", res.message ?? "Could not reach that server.", input("web-url"));
      return;
    }
    show("pair");
    await updatePairing({ action: "status" });
  } catch {
    setError("server-error", "Could not check that server. Try again.");
  } finally {
    busy(btn, false);
  }
}

let pairing: EnrollResult | null = null;
let poll: number | undefined;
let revision = 0;

function stopPairingPoll() {
  clearTimeout(poll);
  revision++;
}

const errors = {
  denied: "The owner declined this request. Ask for a new code to try again.",
  expired: "This code expired. Request a new code.",
  cancelled: "Request cancelled. You can try again.",
  refused: "Pairing could not be verified. Check this workspace and try again.",
  locked: "Unlock secure storage, then try again.",
  restart: "The device is paired. Reconnect to start the local runtime.",
};

function displayPairing(view: EnrollResult) {
  const changed = pairing?.state !== view.state;
  pairing = view;
  const waiting = view.state === "waiting";
  const working = view.state === "working";
  const active = waiting || working;
  const ready = view.state === "ready";
  const removed = view.state === "removed";
  const recovering = ready && view.recovery;
  const reconnect = ready && view.intent === "reconnect";
  const replacement = "intent" in view && view.intent === "replace_lost_key";
  const upgrade = "intent" in view && view.intent === "upgrade";
  const target = "targetId" in view ? view.targetId : undefined;
  const editable = ready && !recovering && !reconnect;
  $("pair-review").hidden = !waiting;
  $("pair-name").hidden = !editable;
  $("pair-options").hidden = active;
  $("pair-target-row").hidden = !target;
  setText("pair-target", target ?? "");
  setText("pair-code", waiting ? view.userCode : "");
  setText("pair-machine", waiting ? view.deviceName : "");
  setText("pair-checksum", waiting ? view.fingerprint : "");
  if (changed) showCopied(false);
  button("pair-open").hidden = !waiting;
  button("pair-cancel").hidden = !waiting;
  button("pair-submit").hidden = waiting;
  busy(button("pair-submit"), working);
  $("pair-title").textContent = removed
    ? "Pair this computer again"
    : working
      ? "Checking pairing…"
      : recovering
        ? "Recover this pairing"
        : replacement
          ? "Replace a lost key"
          : upgrade
            ? "Upgrade this device"
            : reconnect
              ? "Reconnect this computer"
              : view.state === "locked"
                ? "Unlock secure storage"
                : "Pair this computer";
  $("pair-lead").textContent = removed
    ? "This workspace no longer recognizes this computer. It may have been removed in Settings › Devices. Pair it again to use Work Zone here."
    : waiting
      ? "Open your workspace in the browser, or enter this code in Settings › Devices › Add device. Compare the computer, organization and key checksum before approving."
      : recovering
        ? "Check the original request using the key saved on this computer."
        : replacement
          ? "The owner must approve a new key for this device in Settings. Approval immediately disconnects the old key."
          : upgrade
            ? "Ask the owner to link the existing device to a protected key. Your device ID and local folders stay the same."
            : reconnect
              ? "The saved device key is available. Reconnect to resume Work Zone."
              : view.state === "locked"
                ? "Unlock the protected system keyring. Pairing requires secure storage."
                : working
                  ? "Keep this window open while your workspace responds."
                  : "Give this computer a name you will recognize in Settings.";
  $("pair-action").textContent = removed
    ? "Pair again"
    : working
      ? "Working…"
      : recovering
        ? "Recover pairing"
        : replacement
          ? "Request key replacement"
          : upgrade
            ? "Request upgrade"
            : reconnect
              ? "Reconnect"
              : view.state === "locked"
                ? "Check again"
                : "Request pairing";
  setText(
    "pair-progress",
    waiting ? `Waiting for approval. Code expires at ${new Date(view.expiresAt).toLocaleTimeString()}.` : "",
  );
  setError(
    "pair-error",
    recovering && !reconnect && view.failure === "refused"
      ? "Keep this key. If pairing was interrupted, wait up to 10 minutes for the approval to expire, then try recovery again."
      : ready && view.failure
        ? errors[view.failure]
        : null,
  );
  if (changed && !working)
    requestAnimationFrame(() => $(waiting ? "pair-open" : editable ? "device-name" : "pair-submit").focus());
}

async function updatePairing(action: EnrollArgs) {
  stopPairingPoll();
  const current = revision;
  if (action.action !== "status") {
    displayPairing({ state: "working" });
  }
  try {
    const view = await api.enroll(action);
    if (current !== revision) return;
    if (view.state === "complete") {
      displayPairing(view);
      skipped = false;
      $("done-title").textContent = "This computer is paired";
      $("done-lead").textContent = "Work Zone can now use this computer. Check the runtime status below.";
      show("done");
      void api.status().then(renderStatus);
      return;
    }
    displayPairing(view);
    if (view.state === "working" || view.state === "waiting")
      poll = window.setTimeout(() => void updatePairing({ action: "status" }), 500);
  } catch {
    if (current !== revision) return;
    displayPairing({ state: "locked" });
    setError("pair-error", "Could not read pairing status. Try again.");
  }
}

let copiedTimer: number | undefined;

function showCopied(on: boolean): void {
  clearTimeout(copiedTimer);
  setText("pair-copy", on ? "Copied" : "Copy");
  setText("pair-copy-status", on ? "Code copied" : "");
  if (on) copiedTimer = window.setTimeout(() => showCopied(false), 2000);
}

async function onPairingCode(action: PairingCodeArgs): Promise<void> {
  const done = await api.pairingCode(action).catch(() => false);
  if (pairing?.state !== "waiting") return;
  if (done && action === "copy") showCopied(true);
  setError(
    "pair-error",
    done
      ? null
      : action === "copy"
        ? "Could not copy the code. Select it and copy it."
        : "Could not open the browser. Enter the code in Settings › Devices › Add device.",
  );
}

function cancelPairing() {
  if (pairing?.state === "waiting") void updatePairing({ action: "cancel" });
}

async function onPairSubmit(e: Event): Promise<void> {
  e.preventDefault();
  if (pairing?.state === "locked") return updatePairing({ action: "status" });
  if (pairing?.state === "removed") return updatePairing({ action: "again" });
  if (pairing?.state !== "ready") return;
  const deviceName = input("device-name").value.trim();
  if (!deviceName || /[\p{Cc}\p{Cf}\\/]/u.test(deviceName))
    return setError(
      "pair-error",
      "Use a computer name without slashes or control characters.",
      input("device-name"),
    );
  await updatePairing({ action: "start", intent: pairing.intent, deviceName });
}

async function init(): Promise<void> {
  const d = await api.defaults();
  input("web-url").value = d.webUrl;
  input("api-url").value = d.apiUrl;
  input("device-name").value = d.deviceName;

  input("web-url").addEventListener("input", () => {
    setError("server-error", null, input("web-url"));
    if (!apiTouched) input("api-url").value = guessApi(input("web-url").value.trim());
  });
  input("api-url").addEventListener("input", () => {
    apiTouched = true;
  });
  input("device-name").addEventListener("input", () => setError("pair-error", null, input("device-name")));
  $("server-form").addEventListener("submit", (e) => void onServerSubmit(e));
  $("pair-form").addEventListener("submit", (e) => void onPairSubmit(e));
  button("pair-copy").addEventListener("click", () => void onPairingCode("copy"));
  button("pair-open").addEventListener("click", () => void onPairingCode("open"));
  button("pair-cancel").addEventListener("click", cancelPairing);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !button("pair-cancel").hidden) {
      event.preventDefault();
      cancelPairing();
    }
  });
  button("pair-back").addEventListener("click", () => {
    stopPairingPoll();
    show("server");
  });
  button("pair-skip").addEventListener("click", () => {
    stopPairingPoll();
    skipped = true;
    $("done-title").textContent = "You can pair later";
    $("done-lead").textContent =
      "Chat and bots work right away. Pair this computer from the menu bar when you want to run Work Zone sessions here.";
    show("done");
    void api.status().then(renderStatus);
  });
  button("open-workspace").addEventListener("click", () => void api.finish(skipped));
  button("runtime-retry").addEventListener("click", () => {
    const retry = button("runtime-retry");
    retry.disabled = true;
    void api
      .retryRuntime()
      .catch(() => undefined)
      .then(() => api.status())
      .then(renderStatus)
      .catch(() => undefined)
      .finally(() => {
        retry.disabled = false;
      });
  });
  button("update-action").addEventListener("click", () => void onUpdateAction());
  api.onStatus(renderStatus);
  // Main pushes the status only on a change: ask once, so an update that is already ready shows when the window opens.
  void api.status().then((s) => {
    if (!lastStatus) renderStatus(s);
  });

  if (d.paired) {
    // The main process determines whether this device can reconnect or requires owner approval.
    $("done-title").textContent = `${d.deviceName} is paired`;
  }
  show("server");
}

void init();
