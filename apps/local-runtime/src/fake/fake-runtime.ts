import { OcwMcpCall } from "@ocw/contracts";
import { workspaceToolState } from "../ocw-mcp/tools.js";
import type { WorkspaceMcpHandle } from "../runtime.js";
// FakeRuntime: a deterministic AgentRuntime for end-to-end tests and offline demos. Enabled only with
// OCW_RUNTIME_FAKE=1. It never talks to a model: it streams canned text, reads a file, asks for approval
// before writing one (unless the session is in plan mode, or acceptEdits/auto), and honours interrupt.
// Settings (03.2): a fixed catalog per runtime id, `configure()` applied between turns, and every turn says
// which model and mode it "ran" on (`Model: <id>`, `Mode: <mode>`) so end-to-end tests can see a change land.
// Full access (ADR-0012): offered only while the daemon's `allowFullAccess()` gate is open; a fullAccess turn
// approves everything itself (no approval.requested), like the real runtimes' bypass modes.
// OCW_RUNTIME_FAKE_ECHO=1 (renderer e2e only): the answer repeats the whole prompt, so a test can stream
// arbitrary Markdown (fenced code, tables) through the real Work Zone pipeline.
// OCW_RUNTIME_FAKE_HOLD_FILE=<path> (e2e only): a turn that would ask for approval stays "running" just before asking
// until <path> exists (or the turn is interrupted), so a spec can see "Working" without racing the clock and then
// release it by creating the file. Turns that start after the file exists are not held.
// Images (06.1, P-10): it takes images (`supportsImages: true`) and, when a prompt carries some, its footer gains
// `Images: <n> (<mediaType>, …)` after the `Mode:` line, so end-to-end tests can see they arrived. It never looks at
// the bytes and never writes them anywhere.
// Runtime updates (07.11): with OCW_RUNTIME_FAKE_CLI=1, `detect()` and `catalog()` report the version printed by the
// `claude` / `codex` found on PATH (a fake CLI in end-to-end tests), so tests see versions move; any failure keeps
// `fake`. `retireIdle()` marks idle sessions dormant and `wakeUps` counts how many woke again.
// Pool accounts (07.18, D-08 test seam): it runs token, slot and (07.18.1) proxy accounts (`supportsAccounts`), never
// reads a token or a proxy credential, and its footer gains `(account: <label>)` while the session runs on one;
// `useAccount()` switches the label between turns.
// OCW_RUNTIME_FAKE_LIMIT_PREFIX=<prefix> (e2e only): every turn of an account whose label starts with <prefix> reports a
// `five_hour` limit resetting 15 minutes ahead, then fails with "You've hit your session limit", as a Claude
// subscription does, so the browser journey sees the platform switch accounts on the real daemon. Never for a proxy
// account: the proxy owns limits there (07.18.1 D-09).
// OCW_RUNTIME_FAKE_NO_PROXY=1 (e2e only): the fake runs token and slot accounts only, so its daemon does not announce
// the model proxy and the device stays on the 07.18 path (07.18.1 D-02 regression journeys).
// Work Zone browser (07.13 PD-28, D-31): each prompt line `browser <tool> <json>` (e.g. `browser open {"url":"…"}`,
// `browser snapshot {"expect":"Fixture app"}`) runs that tool through the session's `SessionBrowserTools`, in order,
// after the behaviours above, with `tool.started` / `tool.completed` carrying the summary only (no `output`). The
// answer lists each summary, `Signed in: yes|no` when the result says, and for a snapshot with `expect` only
// `Contains "<expect>": yes|no`, never page text. The fake's models accept images (`setImageInput(true)`).
// Session tools (07.13.1.1 D-07, the PD-28 precedent; 07.13.1.1.2 D-06): each prompt line `session <tool> <json>`
// (`session rename {"title":"Fix login redirect"}`, `session settle {}`; the JSON defaults to `{}`) runs that
// `ocw_session` tool through the session's `SessionToolsHandle`, after the browser lines, with `tool.started` /
// `tool.completed` named `ocw_session_<tool>`, the started summary per tool and the result's first line as completed
// summary only (never the arguments). No handle = the tool's `not_available` sentence.
// Steer (07.13.1.1.4, D-03, ADR-0051): `supportsSteer: true`. While a turn runs and before its answer is written (e.g.
// held by OCW_RUNTIME_FAKE_HOLD_FILE), `steer()` emits `prompt.steered { promptId, intoPromptId }` at once (never
// `prompt.started`); the turn's answer gains one line `Steered: <first line of the steer>` per steer after the footer's
// other lines, and each steer ends right after the main `prompt.completed` with zero usage and the same `isError` /
// `interrupted`. No turn running, its answer already written, or a cap below the turn's mode (P-07) = the next turn.
// Timeline (07.13.1.1.6, D-03): every turn emits one `assistant.thinking` (`FAKE_THINKING_TEXT`) after its intro and
// before its Read. OCW_RUNTIME_FAKE_STEER_AT_STEP=1 (e2e only): a steer sent while a turn is held (by
// OCW_RUNTIME_FAKE_HOLD_FILE) waits and joins (`prompt.steered`) only when the hold releases, as Claude Code reads steers
// between tool steps; interrupted first, it ends cancelled (`prompt.completed`, zero usage, `interrupted`) without
// joining. A steer sent while the turn is not held joins at once, as without the variable.

import { execFile } from "node:child_process";
import { access, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ApprovalDecision,
  ApprovalOutcome,
  PermissionMode,
  PromptPayload,
  RuntimeId,
  RuntimeInfo,
  SessionEvent,
} from "@ocw/contracts";
import {
  canonicalBrowserTool,
  minMode,
  originOf,
  PERMISSION_MODE_RANK,
  parseRuntimeVersion,
  promptFilesNotePaths,
  type RuntimeCatalog,
  type RuntimeModel,
  SESSION_TITLE_MAX_CHARS,
  SESSION_TITLE_MAX_WORDS,
  type SessionSettingsPatch,
  WorkBrowserTool,
  WorkSessionTool,
} from "@ocw/contracts";
import type { SessionBrowserTools } from "../browser/manager.js";
import {
  browserToolSummary,
  pageContentOf,
  refusedResult,
  resultSignedIn,
  type WorkBrowserToolResult,
} from "../browser/tools.js";
import { findExecutable } from "../exec-path.js";
import {
  type AccountSignal,
  type AgentRuntime,
  type EventSink,
  type FullAccessGateOptions,
  type RuntimeAccount,
  type RuntimeCapabilities,
  RuntimeError,
  type SessionToolsHandle,
  type StartSessionOptions,
  type TitleRequest,
} from "../runtime.js";
import {
  canonicalSessionTool,
  childCompletedSummary,
  notAvailableResult,
  sessionToolStartedSummary,
} from "../session-tools/tools.js";

interface FakeSettings {
  model: string;
  effort: string | null;
  contextWindow: number | null;
  fastMode: boolean;
}

interface FakeSession {
  id: string;
  cwd: string;
  mode: PermissionMode;
  settings: FakeSettings;
  /** A change received while a turn ran (D-14): applied before the next turn. */
  pending: SessionSettingsPatch | null;
  sink: EventSink;
  queue: PromptPayload[];
  running: PromptPayload | null;
  /** 07.13.1.1.4: the running turn's mode (P-07: a steer capped below it waits for its own turn). */
  turnMode: PermissionMode | null;
  /** 07.13.1.1.4: the running turn takes steers until its answer is written. */
  steerOpen: boolean;
  /** 07.13.1.1.4: the prompts steered into the running turn, in order. */
  steered: PromptPayload[];
  /** 07.13.1.1.6: the turn waits in `holdUntilReleased` (OCW_RUNTIME_FAKE_HOLD_FILE). */
  held: boolean;
  /** 07.13.1.1.6: steers sent while held with OCW_RUNTIME_FAKE_STEER_AT_STEP=1; they join when the hold releases. */
  waitingSteers: PromptPayload[];
  aborted: boolean;
  approvals: Map<string, (outcome: ApprovalOutcome, comment?: string) => void>;
  allowAll: boolean;
  turns: number;
  /** Its "process" was retired while idle (07.11 D-03a); the next prompt or settings change wakes it. */
  dormant: boolean;
  /** 07.18: the label of the pool account the session runs on (null = the device's own login). */
  accountLabel: string | null;
  /** 07.18.1: the kind of that account (null = the device's own login); a proxy account never reports a limit. */
  accountKind: RuntimeAccount["kind"] | null;
  onAccountSignal: (signal: AccountSignal) => void;
  /** 07.13 (PD-28): the session's browser, when the daemon handed one. */
  browser: SessionBrowserTools | null;
  /** 07.13.1.1: the session's `ocw_session` tools, when the daemon handed them. */
  sessionTools: SessionToolsHandle | null;
  workspaceMcp: WorkspaceMcpHandle | null;
}

/** 07.13.1.1.6 (D-03): the fake's one thought per turn (the web's latest-thought line). */
export const FAKE_THINKING_TEXT =
  "The README should say how this project is laid out, so I'll read it before changing anything.";

/** 07.18: how far ahead a fake limit resets. */
const FAKE_LIMIT_RESET_MS = 15 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The CLI whose version the fake reports with OCW_RUNTIME_FAKE_CLI=1. */
const CLI_NAME: Record<RuntimeId, string> = { "claude-code": "claude", codex: "codex" };
const CLI_VERSION_TIMEOUT_MS = 10_000;

export interface FakeRuntimeOptions extends FullAccessGateOptions {
  /** Where to look for the fake CLI (tests). Default: PATH plus the usual user install dirs. */
  findExecutable?: (name: string) => string | null;
}

/** A turn in flight: running, waiting on an approval, with prompts queued or steers not yet ended. */
const busy = (s: FakeSession) =>
  s.running !== null ||
  s.queue.length > 0 ||
  s.approvals.size > 0 ||
  s.steered.length > 0 ||
  s.waitingSteers.length > 0;

const EFFORTS = (levels: string[]) => levels.map((value) => ({ value, description: null }));
const fakeModel = (id: string, displayName: string, extra: Partial<RuntimeModel> = {}): RuntimeModel => ({
  id,
  displayName,
  description: null,
  legacy: false,
  isDefault: false,
  badge: null,
  efforts: EFFORTS(["low", "medium", "high", "xhigh", "max"]),
  defaultEffort: "medium",
  contextWindows: [],
  defaultContextWindow: 1_000_000,
  fastMode: { supported: false, reason: "model_not_allowed" },
  supportsAutoMode: true,
  ...extra,
});

/**
 * THE FAKE RUNTIME'S OWN CATALOG (tests and demos only). Real adapters report what the installed runtime says
 * (Claude `supportedModels()`, Codex `model/list`); nothing outside this fake hard-codes a model list.
 */
const FAKE_MODELS: Record<RuntimeId, RuntimeModel[]> = {
  "claude-code": [
    fakeModel("opus", "Claude Opus 5.5", { isDefault: true, fastMode: { supported: true, reason: null } }),
    fakeModel("sonnet", "Claude Sonnet 5.5"),
    fakeModel("fable", "Claude Fable 5.1", { efforts: EFFORTS(["low", "medium", "high"]) }),
    fakeModel("haiku", "Claude Haiku 4.5", {
      efforts: [],
      defaultEffort: null,
      defaultContextWindow: 200_000,
      supportsAutoMode: false,
    }),
    fakeModel("claude-opus-4-6", "Claude Opus 4.6", {
      legacy: true,
      efforts: EFFORTS(["low", "medium", "high", "max"]),
      defaultEffort: "high",
      contextWindows: [200_000, 1_000_000],
      defaultContextWindow: 200_000,
    }),
  ],
  codex: [
    fakeModel("gpt-6.1-sol", "GPT-6.1 Sol", {
      isDefault: true,
      defaultEffort: "low",
      fastMode: { supported: true, reason: null },
      defaultContextWindow: null,
    }),
    // The small model the codex title call uses (D-18).
    fakeModel("gpt-6-luna", "GPT-6-Luna", {
      fastMode: { supported: true, reason: null },
      defaultContextWindow: null,
    }),
    fakeModel("gpt-5.5", "GPT-5.5", {
      legacy: true,
      efforts: EFFORTS(["low", "medium", "high", "xhigh"]),
      defaultContextWindow: null,
    }),
  ],
};

const POLITE_LEAD = /^(?:please|can you|could you|would you|por favor|puedes|podrías)\b[\s,]*/iu;
const STOP_WORDS = new Set(
  (
    "a an the to on in of for when with and or my our this that is are " +
    "el la los las un una de del en y o que con por para mi al"
  ).split(" "),
);

/**
 * The fake's deterministic "small model" (tests and demos only): the first line without a polite lead-in and
 * English / Spanish stop words, at most 5 words and 32 characters cut on a word boundary (D-20), first letter
 * upper. Returned quoted and with a period, like a chatty model, so the daemon's normalizer is exercised.
 */
export function fakeTitle(prompt: string): string {
  const line = (prompt.split("\n").find((l) => l.trim()) ?? "").trim().replace(POLITE_LEAD, "");
  const words = line
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((w) => w && !STOP_WORDS.has(w.toLowerCase()))
    .slice(0, SESSION_TITLE_MAX_WORDS);
  while (words.length > 1 && words.join(" ").length > SESSION_TITLE_MAX_CHARS) words.pop();
  const text = words.join(" ");
  return `"${text.charAt(0).toUpperCase()}${text.slice(1)}."`;
}

/** D-11: what fast mode costs, in each runtime's terms. */
const FAST_MODE_COST: Record<RuntimeId, string> = {
  "claude-code": "Fast mode uses paid usage credits, not your Claude subscription limits",
  codex: "Fast mode uses your ChatGPT subscription limits at about 2.5x the standard rate",
};

export class FakeRuntime implements AgentRuntime {
  private readonly sessions = new Map<string, FakeSession>();
  private readonly allowFullAccess: () => boolean;
  private readonly echoPrompt = process.env.OCW_RUNTIME_FAKE_ECHO === "1";
  private readonly holdFile = process.env.OCW_RUNTIME_FAKE_HOLD_FILE || null;
  private readonly replayDir = process.env.OCW_RUNTIME_FAKE_REPLAY_DIR || null;
  /** 07.13.1.1.6 (e2e only): a steer sent while the turn is held joins when the hold releases. */
  private readonly steerAtStep = process.env.OCW_RUNTIME_FAKE_STEER_AT_STEP === "1";
  private readonly limitPrefix = process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX || null;
  private readonly legacyWorkspace = process.env.OCW_RUNTIME_FAKE_LEGACY_WORKSPACE === "1";
  private readonly noProxy = process.env.OCW_RUNTIME_FAKE_NO_PROXY === "1";
  /** How many retired sessions were woken by a prompt or settings change (07.11 D-03a; tests read it). */
  wakeUps = 0;

  constructor(
    readonly id: RuntimeId,
    private readonly delayMs = Number(process.env.OCW_RUNTIME_FAKE_DELAY_MS ?? 120),
    opts: FakeRuntimeOptions = {},
  ) {
    this.allowFullAccess = opts.allowFullAccess ?? (() => false);
    this.findCli = opts.findExecutable ?? ((name) => findExecutable(name));
  }

  private readonly findCli: (name: string) => string | null;

  /** `fake`, or with OCW_RUNTIME_FAKE_CLI=1 the version the fake CLI on PATH prints (no shell, 10 s). */
  private async version(): Promise<string> {
    if (process.env.OCW_RUNTIME_FAKE_CLI !== "1") return "fake";
    const path = this.findCli(CLI_NAME[this.id]);
    if (!path) return "fake";
    const stdout = await new Promise<string | null>((resolve) => {
      execFile(path, ["--version"], { timeout: CLI_VERSION_TIMEOUT_MS, windowsHide: true }, (err, out) =>
        resolve(err ? null : String(out)),
      );
    });
    return (stdout && parseRuntimeVersion(stdout)) ?? "fake";
  }

  get capabilities(): RuntimeCapabilities {
    return {
      workspaceMcp: () => !this.legacyWorkspace,
      supportsSteer: true,
      supportsResume: true,
      supportsPermissionModes: [
        "default",
        "acceptEdits",
        "plan",
        "auto",
        ...(this.allowFullAccess() ? (["fullAccess"] as const) : []),
      ],
      supportsImages: true,
      supportsAccounts: this.noProxy ? ["token", "device_slot"] : ["token", "device_slot", "proxy"],
    };
  }

  async detect(): Promise<RuntimeInfo> {
    return { id: this.id, installed: true, version: await this.version(), loggedIn: true };
  }

  async catalog(): Promise<RuntimeCatalog> {
    return {
      runtime: this.id,
      runtimeVersion: await this.version(),
      models: FAKE_MODELS[this.id],
      permissionModes: [...this.capabilities.supportsPermissionModes],
      fastModeCost: FAST_MODE_COST[this.id],
      collectedAt: new Date().toISOString(),
    };
  }

  /** A title "call": waits like a small-model turn (abortable), never touches a session (D-18). */
  async generateTitle(req: TitleRequest): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      if (req.signal.aborted) return reject(new Error("title call aborted"));
      const timer = setTimeout(resolve, this.delayMs * 4);
      req.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new Error("title call aborted"));
        },
        { once: true },
      );
    });
    return fakeTitle(req.prompt);
  }

  /** Sessions with a turn running, waiting on an approval or prompts queued (07.11 D-03). */
  activeTurns(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (busy(s)) n++;
    return n;
  }

  /** Marks every idle session dormant, as the real adapters close their idle CLI processes (07.11 D-03a). */
  async retireIdle(): Promise<number> {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (s.dormant || busy(s)) continue;
      s.dormant = true;
      n++;
    }
    return n;
  }

  async configure(sessionId: string, patch: SessionSettingsPatch): Promise<void> {
    const s = this.get(sessionId);
    if (patch.permissionMode && !this.capabilities.supportsPermissionModes.includes(patch.permissionMode)) {
      throw new RuntimeError(`permission mode ${patch.permissionMode} is not supported`, "settings_rejected");
    }
    if (patch.model && !FAKE_MODELS[this.id].some((m) => m.id === patch.model)) {
      throw new RuntimeError(`unknown model ${patch.model}`, "settings_rejected");
    }
    if (s.running) {
      s.pending = { ...(s.pending ?? {}), ...patch };
      return;
    }
    this.wake(s);
    this.apply(s, patch);
  }

  async start(o: StartSessionOptions, sink: EventSink): Promise<void> {
    if (this.sessions.has(o.sessionId)) throw new RuntimeError("session exists", "session_exists");
    if (!this.capabilities.supportsPermissionModes.includes(o.permissionMode)) {
      throw new RuntimeError(`permission mode not allowed: ${o.permissionMode}`, "permission_mode_rejected");
    }
    const s: FakeSession = {
      id: o.sessionId,
      cwd: o.cwd,
      mode: o.permissionMode,
      settings: {
        model: o.model ?? this.defaultModel(),
        effort: o.effort ?? null,
        contextWindow: o.contextWindow ?? null,
        fastMode: o.fastMode ?? false,
      },
      pending: null,
      sink,
      queue: [],
      running: null,
      turnMode: null,
      steerOpen: false,
      steered: [],
      held: false,
      waitingSteers: [],
      aborted: false,
      approvals: new Map(),
      allowAll: false,
      turns: 0,
      dormant: false,
      accountLabel: o.account?.label ?? null,
      accountKind: o.account?.kind ?? null,
      onAccountSignal: o.onAccountSignal ?? (() => undefined),
      browser: o.browser ?? null,
      sessionTools: o.sessionTools ?? null,
      workspaceMcp: o.workspaceMcp ?? null,
    };
    // The fake's models accept images (PD-23).
    o.browser?.setImageInput(true);
    this.sessions.set(s.id, s);
    sink({
      type: "session.started",
      runtime: this.id,
      runtimeSessionId: o.resumeRuntimeSessionId ?? `fake-${o.sessionId}`,
      runtimeVersion: "fake",
      ...(o.model ? { model: o.model } : {}),
      permissionMode: o.permissionMode,
    });
    this.reportSettings(s);
    sink({ type: "session.state", status: "idle" });
  }

  async prompt(sessionId: string, prompt: PromptPayload): Promise<void> {
    const s = this.get(sessionId);
    if (s.running) {
      s.queue.push(prompt);
      return;
    }
    this.wake(s);
    void this.run(s, prompt);
  }

  /** 07.13.1.1.4 (D-03): joins the running turn until its answer is written; otherwise the next turn (`prompt()`). */
  async steer(sessionId: string, prompt: PromptPayload): Promise<void> {
    const s = this.get(sessionId);
    const running = s.running;
    const cap = minMode(s.mode, prompt.permissionMode ?? s.mode);
    if (
      !running ||
      !s.steerOpen ||
      !s.turnMode ||
      PERMISSION_MODE_RANK[cap] < PERMISSION_MODE_RANK[s.turnMode]
    ) {
      return this.prompt(sessionId, prompt);
    }
    // 07.13.1.1.6 (OCW_RUNTIME_FAKE_STEER_AT_STEP): the held step reads it when it ends, as Claude Code does.
    if (this.steerAtStep && s.held) {
      s.waitingSteers.push(prompt);
      return;
    }
    s.steered.push(prompt);
    this.emit(s, { type: "prompt.steered", promptId: prompt.promptId, intoPromptId: running.promptId });
  }

  /** 07.18: the next turns run on `account` (the label in the footer changes); a running turn keeps its own. */
  async useAccount(sessionId: string, account: RuntimeAccount | null): Promise<void> {
    const s = this.get(sessionId);
    s.accountLabel = account?.label ?? null;
    s.accountKind = account?.kind ?? null;
  }

  async interrupt(sessionId: string): Promise<void> {
    const s = this.get(sessionId);
    if (!s.running) return;
    s.aborted = true;
    for (const settle of [...s.approvals.values()]) settle("deny", "Interrupted");
  }

  resolveApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
    comment?: string,
  ): boolean {
    const settle = this.sessions.get(sessionId)?.approvals.get(approvalId);
    if (!settle) return false;
    settle(decision, comment);
    return true;
  }

  async stop(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.queue.length = 0;
    if (s.running) await this.interrupt(sessionId);
    this.sessions.delete(sessionId);
    s.sink({ type: "session.state", status: "completed" });
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.stop(id)));
  }

  // ------------------------------------------------------------------

  private get(id: string): FakeSession {
    const s = this.sessions.get(id);
    if (!s) throw new RuntimeError(`unknown session ${id}`, "unknown_session");
    return s;
  }

  private emit(s: FakeSession, e: SessionEvent) {
    s.sink(e);
  }

  private wake(s: FakeSession): void {
    if (!s.dormant) return;
    s.dormant = false;
    this.wakeUps++;
  }

  private defaultModel(): string {
    return FAKE_MODELS[this.id].find((m) => m.isDefault)?.id ?? FAKE_MODELS[this.id][0]!.id;
  }

  private apply(s: FakeSession, patch: SessionSettingsPatch) {
    if (patch.model !== undefined) s.settings.model = patch.model ?? this.defaultModel();
    if (patch.effort !== undefined) s.settings.effort = patch.effort;
    if (patch.contextWindow !== undefined) s.settings.contextWindow = patch.contextWindow;
    if (patch.fastMode !== undefined) s.settings.fastMode = patch.fastMode;
    if (patch.permissionMode !== undefined) s.mode = patch.permissionMode;
    this.reportSettings(s);
  }

  private reportSettings(s: FakeSession) {
    this.emit(s, {
      type: "session.settings",
      model: s.settings.model,
      permissionMode: s.mode,
      effort: s.settings.effort,
      contextWindow: s.settings.contextWindow,
      fastMode: s.settings.fastMode,
      fastModeState: s.settings.fastMode ? "on" : "off",
    });
  }

  private async stream(s: FakeSession, messageId: string, text: string) {
    const words = text.split(/(?<= )/);
    let acc = "";
    for (let i = 0; i < words.length; i += 3) {
      if (s.aborted) return;
      const chunk = words.slice(i, i + 3).join("");
      acc += chunk;
      this.emit(s, { type: "assistant.delta", messageId, text: chunk });
      await sleep(this.delayMs / 3);
    }
    this.emit(s, { type: "assistant.message", messageId, text: acc });
  }

  /** OCW_RUNTIME_FAKE_HOLD_FILE: wait (still "running") until the file exists or the turn is interrupted. */
  private async holdUntilReleased(s: FakeSession, file = this.holdFile) {
    if (!file) return;
    s.held = true;
    try {
      while (!s.aborted) {
        if (
          await access(file).then(
            () => true,
            () => false,
          )
        )
          return;
        await sleep(50);
      }
    } finally {
      s.held = false;
    }
  }

  // Only the isolated test host supplies the directory and barrier files. The prompt
  // cannot select a file or alter how many events the optional long window produces.
  private async replayAnswer(s: FakeSession, dir: string, messageId: string) {
    const turn = s.turns;
    const prefix = "Café 🪷";
    const suffix = " is ready.";
    if (s.aborted) return;
    this.emit(s, { type: "assistant.delta", messageId, text: prefix });
    await this.holdUntilReleased(s, join(dir, `advance-${turn}`));
    if (s.aborted) return;
    const longWindow = await access(join(dir, `window-${turn}`)).then(
      () => true,
      () => false,
    );
    if (longWindow) {
      // Advance past the 1,500-event detail window on the ordinary signed link.
      // Empty diagnostics avoid creating a settings change and a list refresh per event.
      for (let i = 0; i < 1501; i++) {
        if (s.aborted) return;
        this.emit(s, { type: "runtime.raw", rawType: "fixture.tick", data: {} });
        if (i % 25 === 24) await sleep(1);
      }
    }
    if (s.aborted) return;
    this.emit(s, { type: "assistant.delta", messageId, text: suffix });
    await this.holdUntilReleased(s, join(dir, `complete-${turn}`));
    if (!s.aborted) this.emit(s, { type: "assistant.message", messageId, text: prefix + suffix });
  }

  private async askApproval(
    s: FakeSession,
    mode: PermissionMode,
    tool: string,
    summary: string,
    paths: string[],
  ) {
    // `auto` behaves like acceptEdits in the fake (no classifier); fullAccess never asks (bypass).
    if (s.allowAll || mode === "acceptEdits" || mode === "auto" || mode === "fullAccess")
      return { outcome: "once" as ApprovalOutcome };
    const approvalId = crypto.randomUUID();
    const result = new Promise<{ outcome: ApprovalOutcome; comment?: string }>((resolve) => {
      s.approvals.set(approvalId, (outcome, comment) => {
        s.approvals.delete(approvalId);
        resolve(comment === undefined ? { outcome } : { outcome, comment });
      });
    });
    this.emit(s, { type: "approval.requested", approvalId, tool, summary, paths });
    this.emit(s, { type: "session.state", status: "waiting_approval" });
    const r = await result;
    this.emit(s, { type: "approval.resolved", approvalId, decision: r.outcome });
    if (!s.aborted) this.emit(s, { type: "session.state", status: "running" });
    if (r.outcome === "session") s.allowAll = true;
    return r;
  }

  /**
   * 07.13 (PD-28): the prompt's `browser <tool> <json>` lines, in order, through the session's browser. The answer says
   * what each did (its summary), whether a sign-in is loaded, and for a snapshot's `expect` only yes or no.
   */
  private async runBrowserLines(s: FakeSession, prompt: PromptPayload): Promise<void> {
    const lines = prompt.text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^browser\s+/.test(l));
    if (lines.length === 0) return;
    const out: string[] = [];
    for (const [i, line] of lines.entries()) {
      if (s.aborted) return;
      const m = line.match(/^browser\s+([a-z]+)(?:\s+(.*))?$/);
      const tool = WorkBrowserTool.safeParse(m?.[1]);
      if (!tool.success) {
        out.push("- Unknown browser tool");
        continue;
      }
      let args: unknown = {};
      const raw = m?.[2]?.trim();
      if (raw) {
        try {
          args = JSON.parse(raw);
        } catch {
          args = null;
        }
      }
      let expected: string | null = null;
      if (tool.data === "snapshot" && args && typeof args === "object" && !Array.isArray(args)) {
        const { expect: e, ...rest } = args as Record<string, unknown>;
        if (typeof e === "string") expected = e;
        args = rest;
      }
      const url = (args as { url?: unknown } | null)?.url;
      const target = tool.data === "open" && typeof url === "string" ? originOf(url) : null;
      const toolUseId = `${prompt.promptId}-browser-${i + 1}`;
      this.emit(s, {
        type: "tool.started",
        toolUseId,
        name: canonicalBrowserTool(tool.data),
        summary: browserToolSummary(tool.data, args, { origin: target }),
      });
      const result: WorkBrowserToolResult = s.browser
        ? await s.browser.call(tool.data, args)
        : refusedResult(tool.data, "not_allowed", null);
      this.emit(s, { type: "tool.completed", toolUseId, ok: !result.isError, summary: result.summary });
      out.push(`- ${result.summary}`);
      const signedIn = resultSignedIn(result);
      if (signedIn !== null) out.push(`  Signed in: ${signedIn ? "yes" : "no"}`);
      if (expected !== null) {
        const text = pageContentOf(result);
        out.push(`  Contains "${expected}": ${text?.includes(expected) ? "yes" : "no"}`);
      }
    }
    if (!s.aborted) await this.stream(s, `${prompt.promptId}-browser`, `Browser:\n\n${out.join("\n")}\n`);
  }

  /**
   * 07.13.1.1 (D-07), 07.13.1.1.2 (D-06): the prompt's `session <tool> <json>` lines, in order, through the
   * session's `ocw_session` tools. The timeline and the answer carry the result's first line only, never the arguments.
   */
  private async runSessionLines(s: FakeSession, prompt: PromptPayload): Promise<void> {
    const directive =
      /^session\s+(rename|settle|start_child|children|message_child|settle_child|stop_child)(?:\s|$)/;
    const lines = prompt.text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => directive.test(l));
    if (lines.length === 0) return;
    const out: string[] = [];
    for (const [i, line] of lines.entries()) {
      if (s.aborted) return;
      const tool = WorkSessionTool.parse(directive.exec(line)?.[1]);
      const raw = line.replace(directive, "").trim();
      let args: unknown = {};
      if (raw) {
        try {
          args = JSON.parse(raw);
        } catch {
          args = null;
        }
      }
      const toolUseId = `${prompt.promptId}-session-${i + 1}`;
      this.emit(s, {
        type: "tool.started",
        toolUseId,
        name: canonicalSessionTool(tool),
        summary: sessionToolStartedSummary(tool),
      });
      const result = s.sessionTools ? await s.sessionTools.call(tool, args) : notAvailableResult(tool);
      const first = (result.content[0]?.text ?? "").split("\n", 1)[0] ?? "";
      const summary = childCompletedSummary(canonicalSessionTool(tool), !result.isError, first) ?? first;
      this.emit(s, { type: "tool.completed", toolUseId, ok: !result.isError, summary });
      out.push(`- ${summary}`);
    }
    if (!s.aborted) await this.stream(s, `${prompt.promptId}-session`, `Session:\n\n${out.join("\n")}\n`);
  }

  /** A synthetic turn uses the production relay and emits operation and state only. */
  private async runWorkspaceLines(s: FakeSession, prompt: PromptPayload) {
    for (const [i, line] of prompt.text.split("\n").entries()) {
      if (s.aborted) return;
      if (!line.startsWith("workspace ")) continue;
      let value: unknown;
      try {
        value = JSON.parse(line.slice(10));
      } catch {
        continue;
      }
      const parsed = OcwMcpCall.safeParse(value);
      if (!parsed.success) continue;
      const toolUseId = `${prompt.promptId}-workspace-${i}`;
      this.emit(s, {
        type: "tool.started",
        toolUseId,
        name: `mcp__ocw__${parsed.data.name}`,
        summary: "Workspace",
      });
      const result = await s.workspaceMcp?.snapshot()?.invoke(parsed.data);
      const ok = result?.status === "ok";
      this.emit(s, { type: "tool.completed", toolUseId, ok, summary: workspaceToolState(ok, result) });
    }
  }

  /**
   * ADR-0045: the footer's `Files: <path> (<n> bytes), …` for the note the daemon appended, each size read from the
   * working tree (`missing` when the file is not there), so end-to-end tests see the files landed before the turn.
   */
  private async filesLine(s: FakeSession, text: string): Promise<string> {
    const paths = promptFilesNotePaths(text);
    if (paths.length === 0) return "";
    const sizes = await Promise.all(
      paths.map(async (p) => {
        const st = await lstat(join(s.cwd, p)).catch(() => null);
        return st?.isFile() ? `${p} (${st.size} bytes)` : `${p} (missing)`;
      }),
    );
    return `\nFiles: ${sizes.join(", ")}`;
  }

  private async run(s: FakeSession, prompt: PromptPayload): Promise<void> {
    s.running = prompt;
    s.aborted = false;
    s.turns++;
    const turn = s.turns;
    const pid = prompt.promptId;
    // D-14: a change held during the previous turn is applied (and reported) before this one starts.
    if (s.pending) {
      const pending = s.pending;
      s.pending = null;
      this.apply(s, pending);
    }
    // P-07: the turn runs at most at the mode the server authorized for it.
    const mode = prompt.permissionMode ? minMode(s.mode, prompt.permissionMode) : s.mode;
    s.turnMode = mode;
    s.steerOpen = true;
    const echo = this.echoPrompt ? `\n\n${prompt.text}` : "";
    const images = prompt.images?.length
      ? `\nImages: ${prompt.images.length} (${prompt.images.map((i) => i.mediaType).join(", ")})`
      : "";
    const label = s.accountLabel;
    const accountKind = s.accountKind;
    const accountLine = label !== null ? `\n(account: ${label})` : "";
    const model = s.settings.model;
    this.emit(s, { type: "prompt.started", promptId: pid });
    this.emit(s, { type: "session.state", status: "running" });
    // After the turn started, so its events keep their order; the daemon landed the files before the prompt came.
    const files = await this.filesLine(s, prompt.text);
    // 07.13.1.1.4: built when the answer is written, so steers that joined until then are listed (and no later one).
    const footer = () => {
      s.steerOpen = false;
      const steered = s.steered.map((p) => `\nSteered: ${p.text.split("\n")[0]}`).join("");
      return `${echo}\n\nModel: ${model}\nMode: ${mode}${images}${files}${accountLine}${steered}`;
    };
    let isError = false;
    try {
      // 07.18: a limited fake account reports the limit before the turn ends, as the Claude adapter does (PD-05).
      if (
        label !== null &&
        accountKind !== "proxy" &&
        this.limitPrefix &&
        label.startsWith(this.limitPrefix)
      ) {
        await sleep(this.delayMs);
        s.onAccountSignal({
          kind: "limited",
          promptId: pid,
          reason: "five_hour",
          resetsAt: new Date(Date.now() + FAKE_LIMIT_RESET_MS).toISOString(),
        });
        throw new Error("You've hit your session limit");
      }
      // ADR-0012: a fullAccess turn needs the device gate open at the moment it starts (opt-out wins at once).
      if (mode === "fullAccess" && !this.allowFullAccess()) {
        throw new RuntimeError("Full access is not enabled on this device", "permission_mode_rejected");
      }
      if (this.replayDir) {
        s.steerOpen = false;
        await this.replayAnswer(s, this.replayDir, `${pid}-replay`);
      } else {
        await this.stream(s, `${pid}-intro`, "I'll start by reading the project README to get oriented. ");
        // 07.13.1.1.6 (D-03): one finished thought per turn, before its first tool.
        if (!s.aborted) this.emit(s, { type: "assistant.thinking", promptId: pid, text: FAKE_THINKING_TEXT });
        await sleep(this.delayMs);
        if (!s.aborted) {
          const readId = `${pid}-read`;
          this.emit(s, { type: "tool.started", toolUseId: readId, name: "Read", summary: "README.md" });
          await sleep(this.delayMs);
          const readme = await readFile(join(s.cwd, "README.md"), "utf8").catch(() => "(no README.md)");
          this.emit(s, {
            type: "tool.completed",
            toolUseId: readId,
            ok: true,
            summary: "README.md",
            output: readme.split("\n").slice(0, 12).join("\n"),
          });
        }
        const target = `notes/ocw-change-${turn}.md`;
        // A synthetic workspace command may wait on the same fixture barrier
        // before touching the relay, including in a no-write plan turn.
        if (!s.aborted && (mode !== "plan" || /^workspace /mu.test(prompt.text)))
          await this.holdUntilReleased(s);
        // 07.13.1.1.6: the held step ended; the steers that waited for it join now, in order (interrupted: they end below).
        if (!s.aborted) {
          for (const waiting of s.waitingSteers.splice(0)) {
            s.steered.push(waiting);
            this.emit(s, { type: "prompt.steered", promptId: waiting.promptId, intoPromptId: pid });
          }
        }
        if (!s.aborted && mode !== "plan") {
          const { outcome, comment } = await this.askApproval(s, mode, "Write", `Create ${target}`, [target]);
          if (s.aborted) {
            // fallthrough to the interrupted completion below
          } else if (outcome === "once" || outcome === "session") {
            const writeId = `${pid}-write`;
            this.emit(s, { type: "tool.started", toolUseId: writeId, name: "Write", summary: target });
            await mkdir(join(s.cwd, "notes"), { recursive: true });
            await writeFile(join(s.cwd, target), `# Change ${turn}\n\n${prompt.text}\n`);
            await sleep(this.delayMs);
            this.emit(s, {
              type: "tool.completed",
              toolUseId: writeId,
              ok: true,
              summary: `Wrote ${target}`,
            });
            await this.stream(
              s,
              `${pid}-done`,
              `Done. I created \`${target}\` with your request:\n\n> ${prompt.text.split("\n")[0]}\n\n- Read \`README.md\` for context\n- Wrote **1 file**${footer()}\n`,
            );
          } else {
            await this.stream(
              s,
              `${pid}-done`,
              `Understood, I won't write \`${target}\`.${comment ? ` Your note: _${comment}_` : ""}${footer()}`,
            );
          }
        } else if (!s.aborted) {
          await this.stream(
            s,
            `${pid}-plan`,
            `Here is my plan (plan mode, no changes made):\n\n1. Read the README\n2. Make the change: _${prompt.text.split("\n")[0]}_\n3. Run the tests${footer()}\n`,
          );
        }
        if (!s.aborted) await this.runBrowserLines(s, prompt);
        if (!s.aborted) await this.runSessionLines(s, prompt);
        if (!s.aborted) await this.runWorkspaceLines(s, prompt);
      }
    } catch (err) {
      isError = true;
      this.emit(s, { type: "session.error", message: err instanceof Error ? err.message : String(err) });
    }
    const interrupted = s.aborted;
    this.emit(s, {
      type: "prompt.completed",
      promptId: pid,
      usage: { inputTokens: 1200 + turn, outputTokens: 240 },
      costUsd: 0,
      ...(isError ? { isError: true } : {}),
      ...(interrupted ? { interrupted: true } : {}),
    });
    // 07.13.1.1.4 (D-03): the steers end with the turn, zero usage and its flags.
    for (const steered of s.steered.splice(0)) {
      this.emit(s, {
        type: "prompt.completed",
        promptId: steered.promptId,
        usage: { inputTokens: 0, outputTokens: 0 },
        ...(isError ? { isError: true } : {}),
        ...(interrupted ? { interrupted: true } : {}),
      });
    }
    // 07.13.1.1.6: a steer still waiting for the held step never joined: it ends cancelled, zero usage.
    for (const waiting of s.waitingSteers.splice(0)) {
      this.emit(s, {
        type: "prompt.completed",
        promptId: waiting.promptId,
        usage: { inputTokens: 0, outputTokens: 0 },
        interrupted: true,
      });
    }
    s.running = null;
    s.turnMode = null;
    s.steerOpen = false;
    s.aborted = false;
    const next = s.queue.shift();
    if (next && this.sessions.has(s.id)) void this.run(s, next);
    else this.emit(s, { type: "session.state", status: "idle" });
  }
}
