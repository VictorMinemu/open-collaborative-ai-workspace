// The session's `ocw_session` tools on the device (07.13.1.1 D-07, D-08, PD-08 … PD-11; ADR-0047). One relay per
// daemon, fed at the same call sites as the browser manager: each start's and prompt's `sessionTools` grant, the turn
// events, the session's end and the `session.rename.result` / `session.settle.result` frames.
//
// What is offered (07.13.1.1.2 D-06): nothing without a grant; `rename` with one; `settle` too while the newest grant
// says `settle: true` (`tools()`). `onChange` fires whenever that set or a description changes.
//
// A rename is refused on the device, before any frame and in this order: not offered (`not_available`), no turn in
// flight (`no_turn`), the turn's grant says a person typed the title (`title_locked`), the turn already renamed
// (`already_renamed`), a body that is not `SessionRenameInput`, a title longer than the shape allows or that normalizes
// to nothing, that `sanitizeString` would change (a host path or a secret), or that fails `SessionTitle`
// (`invalid_title`). Refused, never fixed (Pitfall 11). The API decides the rest (`session.rename`, answered by
// `session.rename.result` with the same `requestId`, or nothing within 5 s: then `not_available`).
//
// A settle (07.13.1.1.2 D-06, D-08) is refused on the device in this order: not offered or a body other than `{}`
// (`not_available`), no turn in flight (`no_turn`), the turn's grant missing or without `settle` (`not_available`; a
// Codex list fixed at app-server start may still show it). Then `session.settle`, answered by `session.settle.result`
// with the same `requestId` within the same budget. Once the API accepted one, later calls in that turn answer the
// settled sentence with no frame, and calls made while it waits share its answer (review WR-03: no Device Link frame
// and no session lock per call of a looping agent); a refused or unanswered settle may be tried again.
//
// ADR-0158: `start_child`, `children`, `message_child` and `stop_child` while the newest grant names agents
// (`children`), and `settle_child` while it also says `children.settle` (ADR-0204); the turn's own grant decides a call. Each is one `session.child` frame, its texts through
// `sanitizeString` first, answered by `session.child.result` within 12 s. No answer to a call that changes something is
// `unknown`, never `not_available`: the API may have done it.
//
// A title, a task, a rule or the call's arguments are never logged: log lines carry the session id and the refusal code only.
// The Codex shim reaches the relay through the control socket with the session's 0600 token (`shimList`, `shimCall`).
//
// 07.27 (D-24, D-57 answer (b)): while the Codex adapter says the session's app-server lists skills (`useSkills`, set
// before each spawn), the shim's list also has the daemon-local `skill_read`, answered here from the extracted bundle
// with no frame and no API round trip (the API decided the bundle). It needs no grant and no turn.

import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  normalizeSessionTitle,
  SESSION_CHILD_TIMEOUT_MS,
  SESSION_RENAME_TIMEOUT_MS,
  SESSION_TITLE_MAX_CHARS,
  SESSION_TITLE_MAX_WORDS,
  SessionChildCall,
  type SessionChildFrame,
  type SessionChildRefusal,
  type SessionChildResultFrame,
  type SessionRenameFrame,
  SessionRenameInput,
  type SessionRenameRefusal,
  type SessionRenameResultFrame,
  type SessionSettleFrame,
  SessionSettleInput,
  type SessionSettleRefusal,
  type SessionSettleResultFrame,
  SessionTitle,
  type SessionToolsGrant,
  titleWords,
  WorkSessionTool,
} from "@ocw/contracts";
import { ensureShimToken, verifyShimToken } from "../browser/shim-token.js";
import type { Logger } from "../logger.js";
import type { SessionSkillsDelivery, SessionToolResult, SessionToolsHandle } from "../runtime.js";
import { sanitizeString } from "../sanitize.js";
import {
  childRefusalResult,
  childResult,
  childToolDescription,
  childToolsOf,
  isChildTool,
  notAvailableResult,
  refusalResult,
  renameDescription,
  renameResult,
  type SessionChildTool,
  SKILL_READ_TOOL,
  type SkillReadTool,
  settleDescription,
  settleRefusalResult,
  settleResult,
  skillReadDescription,
  skillReadRefusal,
  skillReadResult,
} from "./tools.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How long the device waits for the API's answer to a rename (PD-09); the API decides within less (IN-03). */
export { SESSION_RENAME_TIMEOUT_MS };

/** Prompts handed over and not yet started, kept per session at most (an API that never starts them). */
const MAX_PENDING = 64;

export interface SessionToolRelayOptions {
  /** The Device Link's send: false when the frame could not go out now (offline), so the call ends at once. */
  send: (frame: RequestFrame) => boolean;
  /** The session's roots for `sanitizeString` (project, worktree and their realpaths). */
  rootsFor: (sessionId: string) => readonly string[];
  /** The daemon's OCW home: shim tokens live under `<ocwHome>/run/sessions/<sessionId>/`. */
  ocwHome: string;
  /** How long a call waits for the API (default `SESSION_RENAME_TIMEOUT_MS`; a child's `SESSION_CHILD_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** `contain()`'s home (tests); default the OS user's. */
  home?: string;
  log?: Logger;
}

/** The API's answers this relay waits for. */
type ResultFrame = SessionRenameResultFrame | SessionSettleResultFrame | SessionChildResultFrame;
type RequestFrame = SessionRenameFrame | SessionSettleFrame | SessionChildFrame;

interface Turn {
  promptId: string;
  grant: SessionToolsGrant | undefined;
  /** A rename of this turn was accepted, or one is on its way (a second call is `already_renamed`). */
  renamed: boolean;
  /** 07.13.1.1.2 (review WR-03): the API accepted a settle of this turn; later calls answer it with no frame. */
  settled: boolean;
  /** The turn's settle on its way to the API; calls made meanwhile wait for its answer instead of sending another. */
  settling: Promise<SessionSettleResultFrame["result"] | null> | null;
}

interface SessionState {
  id: string;
  /** The newest grant (start or prompt); decides `offered` and the description. */
  latestGrant: SessionToolsGrant | undefined;
  /** Grants of prompts handed over and not yet started, by prompt id. */
  pending: Map<string, { grant: SessionToolsGrant | undefined; steer: boolean }>;
  turn: Turn | null;
  unavailable: "shadowed" | "runtime" | null;
  handle: SessionToolsHandle;
  listeners: Set<() => void>;
  /** `offered`, the tool set and the descriptions as the listeners last saw them. */
  lastSeen: string;
  /** 07.27 (D-57 answer (b)): the skills the session's Codex app-server lists now; null = none (no `skill_read`). */
  skills: SessionSkillsDelivery | null;
}

interface PendingCall {
  sessionId: string;
  /** The only answer type that settles this request (a rename's id answered as a settle is dropped). */
  answer: ResultFrame["type"];
  resolve: (frame: ResultFrame | null) => void;
}

export class SessionToolRelay {
  private readonly sessions = new Map<string, SessionState>();
  private readonly waiting = new Map<string, PendingCall>();

  constructor(private readonly opts: SessionToolRelayOptions) {}

  /** The session's handle (one object per session, created on first use). */
  forSession(sessionId: string): SessionToolsHandle {
    return this.state(sessionId).handle;
  }

  /**
   * A grant arrived with `session.start` (`promptId` null) or a `prompt`: the turn that prompt starts uses it, the
   * newest decides `offered` and the description. `steer` = the prompt joins the running turn (never a new one).
   */
  onPrompt(
    sessionId: string,
    promptId: string | null,
    grant: SessionToolsGrant | undefined,
    opts: { steer?: boolean } = {},
  ): void {
    const s = this.state(sessionId);
    s.latestGrant = grant;
    if (promptId !== null) {
      s.pending.delete(promptId);
      s.pending.set(promptId, { grant, steer: opts.steer === true });
      while (s.pending.size > MAX_PENDING) {
        const first = s.pending.keys().next().value;
        if (first === undefined) break;
        s.pending.delete(first);
      }
    }
    this.notify(s);
  }

  /** `prompt.started`: a new turn with that prompt's grant; a steer keeps the running turn (and its rename) as it is. */
  onTurnStarted(sessionId: string, promptId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const pending = s.pending.get(promptId);
    s.pending.delete(promptId);
    if (pending?.steer && s.turn) return;
    s.turn = { promptId, grant: pending?.grant, renamed: false, settled: false, settling: null };
  }

  /** `prompt.completed`: calls outside a turn are refused `no_turn`. */
  onTurnEnded(sessionId: string, promptId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s || s.turn?.promptId !== promptId) return;
    s.turn = null;
  }

  /** The session left the device: its waiting calls end `not_available` and its run dir (shim token) goes. */
  async endSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) {
      this.sessions.delete(sessionId);
      s.turn = null;
      for (const p of [...this.waiting.values()]) if (p.sessionId === sessionId) p.resolve(null);
      this.notify(s);
    }
    if (UUID.test(sessionId)) {
      await rm(this.runDir(sessionId), { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Removes the run dirs of sessions not in `alive` (default: this relay's sessions), e.g. after a crash. */
  async sweep(alive: ReadonlySet<string> = new Set(this.sessions.keys())): Promise<void> {
    const dir = join(this.opts.ocwHome, "run", "sessions");
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (alive.has(name) || this.sessions.has(name)) continue;
      await rm(join(dir, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  /**
   * `session.rename.result` / `session.settle.result` / `session.child.result`: the answer to one of this device's calls (by request id and of
   * the call's own kind); any other is dropped.
   */
  onServerFrame(frame: ResultFrame): boolean {
    const p = this.waiting.get(frame.requestId);
    if (!p || p.answer !== frame.type) return false;
    p.resolve(frame);
    return true;
  }

  /** Daemon stop: every waiting call ends `not_available`, every session's run dir goes. */
  async stop(): Promise<void> {
    for (const p of [...this.waiting.values()]) p.resolve(null);
    await Promise.all([...this.sessions.keys()].map((id) => this.endSession(id)));
  }

  /**
   * The Codex shim's tool list over the control socket (plan 05): only with the session's own token, read from its
   * 0600 file now. Throws `not allowed` otherwise; the token is never logged.
   */
  async shimList(
    req: {
      session: string;
      token: string;
    },
    signal?: AbortSignal,
  ): Promise<Array<{ name: WorkSessionTool | SkillReadTool; description: string }>> {
    const s = await this.shimSession(req.session, req.token, signal);
    if (!s) throw new Error("not allowed");
    const list: Array<{ name: WorkSessionTool | SkillReadTool; description: string }> = s.handle
      .tools()
      .map((name) => ({ name, description: s.handle.description(name) }));
    // 07.27 (D-57 answer (b)): `skill_read` while the session's app-server lists skills.
    if (s.skills && s.skills.names.length > 0) {
      list.push({ name: SKILL_READ_TOOL, description: skillReadDescription() });
    }
    return list;
  }

  /** The Codex shim's call (plan 05): the session's own token and a known tool, else an error result, no frame. */
  async shimCall(
    req: {
      session: string;
      token: string;
      tool: string;
      args: unknown;
    },
    signal?: AbortSignal,
  ): Promise<SessionToolResult> {
    const s = await this.shimSession(req.session, req.token, signal);
    // 07.27 (D-57 answer (b)): answered on the device from the bundle; no frame, no grant, no turn needed.
    if (req.tool === SKILL_READ_TOOL) {
      return s ? skillReadResult(s.skills, req.args) : skillReadRefusal("not_available");
    }
    const tool = WorkSessionTool.safeParse(req.tool);
    if (!tool.success) return refusalResult("not_available");
    if (!s) return notAvailableResult(tool.data);
    return s.handle.call(tool.data, req.args, signal);
  }

  // ------------------------------------------------------------------ internals

  /** `<ocwHome>/run/sessions/<sessionId>` (the shim token's home). */
  private runDir(sessionId: string): string {
    if (!UUID.test(sessionId)) throw new Error("the session id is not a uuid");
    return join(this.opts.ocwHome, "run", "sessions", sessionId);
  }

  private async shimSession(
    sessionId: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<SessionState | null> {
    const s = this.sessions.get(sessionId);
    if (!s || signal?.aborted || !UUID.test(sessionId) || typeof token !== "string") return null;
    const { turn, skills, latestGrant } = s;
    if (!(await verifyShimToken(this.runDir(sessionId), token))) return null;
    return !signal?.aborted &&
      this.sessions.get(sessionId) === s &&
      s.turn === turn &&
      s.skills === skills &&
      s.latestGrant === latestGrant
      ? s
      : null;
  }

  private state(sessionId: string): SessionState {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const relay = this;
    const s: SessionState = {
      id: sessionId,
      latestGrant: undefined,
      pending: new Map(),
      turn: null,
      unavailable: null,
      listeners: new Set(),
      lastSeen: "",
      skills: null,
      handle: undefined as unknown as SessionToolsHandle,
    };
    s.handle = {
      get offered() {
        return relay.offered(s);
      },
      tools: () => relay.tools(s),
      description: (tool) =>
        isChildTool(tool)
          ? childToolDescription(tool, s.latestGrant?.children)
          : tool === "settle"
            ? settleDescription()
            : renameDescription(s.latestGrant?.namingRules ?? null),
      call: (tool, args, signal) => this.call(s, tool, args, signal),
      markUnavailable: (reason) => {
        s.unavailable = reason;
        this.notify(s);
      },
      onChange: (cb) => {
        s.listeners.add(cb);
        return () => s.listeners.delete(cb);
      },
      shimTokenFile: () => ensureShimToken(this.runDir(s.id)),
      useSkills: (skills) => {
        s.skills = skills && skills.names.length > 0 ? skills : null;
      },
    };
    s.lastSeen = this.seen(s);
    this.sessions.set(sessionId, s);
    return s;
  }

  private offered(s: SessionState): boolean {
    return (
      this.sessions.get(s.id) === s &&
      UUID.test(s.id) &&
      s.unavailable === null &&
      s.latestGrant !== undefined
    );
  }

  /**
   * 07.13.1.1.2 (D-06): none while not offered, else `rename`, plus `settle` and the child tools while the newest grant
   * says so.
   */
  private tools(s: SessionState): readonly WorkSessionTool[] {
    if (!this.offered(s)) return [];
    return [
      "rename",
      ...(s.latestGrant?.settle === true ? (["settle"] as const) : []),
      ...childToolsOf(s.latestGrant?.children),
    ];
  }

  private seen(s: SessionState): string {
    if (!s.handle) return "";
    const tools = this.tools(s);
    return [String(this.offered(s)), ...tools.flatMap((t) => [t, s.handle.description(t)])].join("\u0000");
  }

  /** Tells the adapter when `offered`, the tool set or a description changed (never for an unchanged grant). */
  private notify(s: SessionState): void {
    const now = this.seen(s);
    if (now === s.lastSeen) return;
    s.lastSeen = now;
    for (const cb of s.listeners) {
      try {
        cb();
      } catch {
        // An adapter's callback never breaks the relay.
      }
    }
  }

  private refuse(s: SessionState, reason: SessionRenameRefusal): SessionToolResult {
    this.opts.log?.debug("session rename refused on the device", { sessionId: s.id, reason });
    return refusalResult(reason);
  }

  private refuseSettle(s: SessionState, reason: SessionSettleRefusal): SessionToolResult {
    this.opts.log?.debug("session settle refused on the device", { sessionId: s.id, reason });
    return settleRefusalResult(reason);
  }

  /** The title to send, or null when it must be refused (`invalid_title`): checked, never fixed. */
  private titleOf(s: SessionState, args: unknown): string | null {
    const body = SessionRenameInput.safeParse(args);
    if (!body.success) return null;
    const raw = body.data.title;
    const trimmed = raw.trim();
    // Normalizing would cut a longer title on a word boundary: the agent's title is refused instead.
    if (trimmed.length > SESSION_TITLE_MAX_CHARS || titleWords(trimmed).length > SESSION_TITLE_MAX_WORDS) {
      return null;
    }
    const title = normalizeSessionTitle(raw);
    if (!title) return null;
    // D-20, Pitfall 11: no host path and no secret, in the raw text or the normalized one.
    const roots = this.opts.rootsFor(s.id);
    const clean = (text: string) => sanitizeString(text, roots, this.opts.home) === text;
    if (!clean(raw) || !clean(title)) return null;
    return SessionTitle.safeParse(title).success ? title : null;
  }

  private async call(
    s: SessionState,
    tool: WorkSessionTool,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<SessionToolResult> {
    if (isChildTool(tool)) return this.child(s, tool, args, signal);
    return tool === "settle" ? this.settle(s, args, signal) : this.rename(s, args, signal);
  }

  private refuseChild(s: SessionState, reason: SessionChildRefusal, message?: string): SessionToolResult {
    this.opts.log?.debug("child session call refused on the device", { sessionId: s.id, reason });
    return childRefusalResult(reason, message);
  }

  /** ADR-0158: one child-session call. */
  private async child(
    s: SessionState,
    tool: SessionChildTool,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<SessionToolResult> {
    if (!this.offered(s)) return this.refuseChild(s, "not_available");
    const turn = s.turn;
    if (!turn) return this.refuseChild(s, "no_turn");
    const grant = turn.grant?.children;
    // A Codex list fixed at app-server start may still show a tool this turn's API does not have.
    if (!childToolsOf(grant).includes(tool)) return this.refuseChild(s, "not_available");
    const roots = this.opts.rootsFor(s.id);
    // Only relative paths and no secret cross the wire, whatever the agent wrote.
    const clean =
      args && typeof args === "object"
        ? Object.fromEntries(
            Object.entries(args).map(([key, value]) => [
              key,
              typeof value === "string" ? sanitizeString(value, roots, this.opts.home) : value,
            ]),
          )
        : args;
    const call = SessionChildCall.safeParse({ tool, input: clean });
    if (!call.success) return this.refuseChild(s, "refused", "The arguments do not fit the tool's input.");
    let sent = false;
    const reply = await this.request(
      s.id,
      turn.promptId,
      "session.child.result",
      (requestId) => ({
        type: "session.child",
        requestId,
        sessionId: s.id,
        promptId: turn.promptId,
        call: call.data,
        ...(grant?.settle ? { settled: true as const } : {}),
      }),
      signal,
      {
        timeoutMs: SESSION_CHILD_TIMEOUT_MS,
        onSent: () => {
          sent = true;
        },
      },
    );
    if (reply?.type !== "session.child.result")
      return this.refuseChild(s, sent && tool !== "children" ? "unknown" : "not_available");
    return childResult(tool, reply.result);
  }

  private async rename(s: SessionState, args: unknown, signal?: AbortSignal): Promise<SessionToolResult> {
    if (!this.offered(s)) return this.refuse(s, "not_available");
    const turn = s.turn;
    if (!turn) return this.refuse(s, "no_turn");
    if (!turn.grant) return this.refuse(s, "not_available");
    if (!turn.grant.rename) return this.refuse(s, "title_locked");
    if (turn.renamed) return this.refuse(s, "already_renamed");
    const title = this.titleOf(s, args);
    if (title === null) return this.refuse(s, "invalid_title");
    turn.renamed = true;
    const reply = await this.request(
      s.id,
      turn.promptId,
      "session.rename.result",
      (requestId) => ({ type: "session.rename", requestId, sessionId: s.id, promptId: turn.promptId, title }),
      signal,
    );
    const result = reply?.type === "session.rename.result" ? reply.result : null;
    // Only an accepted rename, or the API saying the turn already renamed, uses up the turn's rename.
    turn.renamed = result !== null && (result.ok || result.reason === "already_renamed");
    if (!result) return this.refuse(s, "not_available");
    if (!result.ok)
      this.opts.log?.debug("session rename refused by the API", { sessionId: s.id, reason: result.reason });
    return renameResult(result);
  }

  /** 07.13.1.1.2 (D-06, D-08, review WR-03): the settle path; one accepted settle per turn reaches the API. */
  private async settle(s: SessionState, args: unknown, signal?: AbortSignal): Promise<SessionToolResult> {
    if (!this.offered(s) || !SessionSettleInput.safeParse(args).success) {
      return this.refuseSettle(s, "not_available");
    }
    const turn = s.turn;
    if (!turn) return this.refuseSettle(s, "no_turn");
    // The turn's own grant decides (a Codex list fixed at app-server start may still show the tool).
    if (turn.grant?.settle !== true) return this.refuseSettle(s, "not_available");
    if (turn.settled) return settleResult({ ok: true });
    turn.settling ??= this.request(
      s.id,
      turn.promptId,
      "session.settle.result",
      (requestId) => ({ type: "session.settle", requestId, sessionId: s.id, promptId: turn.promptId }),
      signal,
    ).then((reply) => (reply?.type === "session.settle.result" ? reply.result : null));
    const settling = turn.settling;
    const result = await settling;
    if (turn.settling === settling) turn.settling = null;
    if (result?.ok) turn.settled = true;
    if (!result) return this.refuseSettle(s, "not_available");
    if (!result.ok)
      this.opts.log?.debug("session settle refused by the API", { sessionId: s.id, reason: result.reason });
    return settleResult(result);
  }

  /**
   * Sends one request frame and waits for the answer of type `answer` with its request id; null on timeout, abort,
   * offline or session end.
   */
  private request(
    sessionId: string,
    promptId: string,
    answer: ResultFrame["type"],
    frame: (requestId: string) => RequestFrame,
    signal?: AbortSignal,
    { timeoutMs = SESSION_RENAME_TIMEOUT_MS, onSent }: { timeoutMs?: number; onSent?: () => void } = {},
  ): Promise<ResultFrame | null> {
    if (!UUID.test(sessionId) || promptId.length < 1 || promptId.length > 128) return Promise.resolve(null);
    const requestId = randomUUID();
    return new Promise<ResultFrame | null>((resolve) => {
      const timer = setTimeout(() => finish(null), this.opts.timeoutMs ?? timeoutMs);
      timer.unref?.();
      const onAbort = () => finish(null);
      const finish = (reply: ResultFrame | null) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (!this.waiting.delete(requestId)) return;
        resolve(reply);
      };
      this.waiting.set(requestId, { sessionId, answer, resolve: finish });
      if (signal?.aborted) return finish(null);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (this.opts.send(frame(requestId))) onSent?.();
      else finish(null);
    });
  }
}
