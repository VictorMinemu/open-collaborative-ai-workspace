import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ChildSession,
  normalizeSessionTitle,
  SESSION_CHILD_REFUSAL_TEXT,
  SESSION_RENAME_REFUSAL_TEXT,
  SESSION_SETTLE_REFUSAL_TEXT,
  SESSION_SETTLED_TEXT,
  type SessionChildFrame,
  type SessionChildResult,
  type SessionRenameFrame,
  type SessionRenameRefusal,
  type SessionRenameResultFrame,
  type SessionSettleFrame,
  type SessionSettleRefusal,
  type SessionSettleResultFrame,
  type SessionToolsGrant,
} from "@ocw/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionToolResult } from "../runtime.js";
import { SessionToolRelay } from "./relay.js";
import { childCompletedSummary, renameDescription, settleDescription } from "./tools.js";

const ALLOW: SessionToolsGrant = { rename: true, namingRules: null, settle: false };
const LOCKED: SessionToolsGrant = { rename: false, namingRules: null, settle: false };

const refused = (reason: SessionRenameRefusal): SessionToolResult => ({
  content: [{ type: "text", text: SESSION_RENAME_REFUSAL_TEXT[reason] }],
  isError: true,
});

let home: string;
let project: string;
let frames: SessionRenameFrame[];
/** 07.13.1.1.2: the `session.settle` frames sent, apart from the renames. */
let settleFrames: SessionSettleFrame[];
/** ADR-0158: the `session.child` frames sent, and the fake API's answer to each (null = none). */
let childFrames: SessionChildFrame[];
let childAnswer: (f: SessionChildFrame) => SessionChildResult | null;
let relay: SessionToolRelay;
/** What the fake API answers each frame with (null = no answer). */
let answer: (f: SessionRenameFrame) => SessionRenameResultFrame["result"] | null;
let settleAnswer: (f: SessionSettleFrame) => SessionSettleResultFrame["result"] | null;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "ocw-session-tools-")));
  project = join(home, "acme");
  frames = [];
  settleFrames = [];
  childFrames = [];
  answer = (f) => ({ ok: true, title: f.title });
  settleAnswer = () => ({ ok: true });
  relay = new SessionToolRelay({
    send: (frame) => {
      if (frame.type === "session.settle") {
        settleFrames.push(frame);
        const result = settleAnswer(frame);
        if (result)
          queueMicrotask(() =>
            relay.onServerFrame({ type: "session.settle.result", requestId: frame.requestId, result }),
          );
        return true;
      }
      if (frame.type === "session.child") {
        childFrames.push(frame);
        const result = childAnswer(frame);
        if (result)
          queueMicrotask(() =>
            relay.onServerFrame({ type: "session.child.result", requestId: frame.requestId, result }),
          );
        return true;
      }
      frames.push(frame);
      const result = answer(frame);
      if (result)
        queueMicrotask(() =>
          relay.onServerFrame({ type: "session.rename.result", requestId: frame.requestId, result }),
        );
      return true;
    },
    rootsFor: () => [project],
    ocwHome: home,
    timeoutMs: 50,
  });
});

afterEach(async () => {
  await relay.stop();
  rmSync(home, { recursive: true, force: true });
});

/** A session with a turn in flight under `grant` (null = the payloads carried no `sessionTools`). */
function inTurn(grant: SessionToolsGrant | null = ALLOW, promptId = "p1"): string {
  const g = grant ?? undefined;
  const sid = randomUUID();
  relay.onPrompt(sid, null, g);
  relay.onPrompt(sid, promptId, g);
  relay.onTurnStarted(sid, promptId);
  return sid;
}

const rename = (sid: string, args: unknown) => relay.forSession(sid).call("rename", args);

describe("SessionToolRelay: the daemon's own checks (07.13.1.1 D-07, PD-11, Pitfall 11)", () => {
  it("outside a turn: no_turn, no frame", async () => {
    const sid = randomUUID();
    relay.onPrompt(sid, null, ALLOW);
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual(refused("no_turn"));
    relay.onPrompt(sid, "p1", ALLOW);
    relay.onTurnStarted(sid, "p1");
    relay.onTurnEnded(sid, "p1");
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual(refused("no_turn"));
    expect(frames).toEqual([]);
  });

  it("the turn's grant has rename: false → title_locked, no frame", async () => {
    const sid = inTurn(LOCKED);
    expect(relay.forSession(sid).offered).toBe(true);
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual(refused("title_locked"));
    expect(frames).toEqual([]);
  });

  it("one rename per turn; a new turn may rename again", async () => {
    const sid = inTurn();
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual({
      content: [{ type: "text", text: 'Renamed the session to "Fix login redirect".' }],
      isError: false,
    });
    expect(await rename(sid, { title: "Fix logout redirect" })).toEqual(refused("already_renamed"));
    expect(frames).toHaveLength(1);
    relay.onTurnEnded(sid, "p1");
    relay.onPrompt(sid, "p2", ALLOW);
    relay.onTurnStarted(sid, "p2");
    expect((await rename(sid, { title: "Fix logout redirect" })).isError).toBe(false);
    expect(frames.map((f) => f.promptId)).toEqual(["p1", "p2"]);
  });

  it("a steer joins the running turn: it keeps the turn's rename", async () => {
    const sid = inTurn();
    await rename(sid, { title: "Fix login redirect" });
    relay.onPrompt(sid, "p1b", ALLOW, { steer: true });
    relay.onTurnStarted(sid, "p1b");
    expect(await rename(sid, { title: "Fix logout redirect" })).toEqual(refused("already_renamed"));
    expect(frames).toHaveLength(1);
  });

  it.each([
    ["an extra key", { title: "Fix login", extra: 1 }],
    ["no title", {}],
    ["a blank title", { title: "   " }],
    ["one word", { title: "Fix" }],
    ["40 characters", { title: "Refactor authentication middleware layer" }],
    ["six words", { title: "Fix the login page redirect loop" }],
    ["a host path", { title: "Fix /Users/ana/app" }],
    ["a token-shaped secret", { title: "Rotate xoxb-1234567890" }],
    ["not an object", "Fix login redirect"],
    ["null", null],
  ])("%s → invalid_title, no frame", async (_label, args) => {
    const sid = inTurn();
    expect(await rename(sid, args)).toEqual(refused("invalid_title"));
    expect(frames).toEqual([]);
  });

  it("a title under the session's project root is refused, never contained and sent", async () => {
    const sid = inTurn();
    expect(await rename(sid, { title: `Fix ${project}/src` })).toEqual(refused("invalid_title"));
    expect(frames).toEqual([]);
  });

  it("the title is normalized before it is sent", async () => {
    const sid = inTurn();
    const raw = "  fix LOGIN redirect. ";
    await rename(sid, { title: raw });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.title).toBe(normalizeSessionTitle(raw));
    expect(frames[0]?.title).not.toBe(raw);
  });

  it("an API already_renamed also marks the turn; another refusal does not", async () => {
    const sid = inTurn();
    answer = () => ({ ok: false, reason: "invalid_title" });
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual(refused("invalid_title"));
    answer = () => ({ ok: false, reason: "already_renamed" });
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual(refused("already_renamed"));
    answer = (f) => ({ ok: true, title: f.title });
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual(refused("already_renamed"));
    expect(frames).toHaveLength(2);
  });

  it("no answer in time, or an offline link → not_available", async () => {
    const sid = inTurn();
    answer = () => null;
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual(refused("not_available"));
    // Not marked: a later call in the same turn may try again.
    answer = (f) => ({ ok: true, title: f.title });
    expect((await rename(sid, { title: "Fix login redirect" })).isError).toBe(false);
  });

  it("a session without a grant is not offered and answers not_available; markUnavailable turns it off", async () => {
    const sid = inTurn(null);
    expect(relay.forSession(sid).offered).toBe(false);
    expect(await rename(sid, { title: "Fix login redirect" })).toEqual(refused("not_available"));
    const other = inTurn();
    let changes = 0;
    relay.forSession(other).onChange(() => changes++);
    relay.forSession(other).markUnavailable("shadowed");
    expect(relay.forSession(other).offered).toBe(false);
    expect(changes).toBe(1);
    expect(await rename(other, { title: "Fix login redirect" })).toEqual(refused("not_available"));
    expect(frames).toEqual([]);
  });

  it("description follows the latest grant's rules and onChange fires only when it or offered change", () => {
    const sid = randomUUID();
    const handle = relay.forSession(sid);
    let changes = 0;
    handle.onChange(() => changes++);
    relay.onPrompt(sid, null, ALLOW);
    expect(changes).toBe(1);
    expect(handle.description("rename")).toBe(renameDescription(null));
    relay.onPrompt(sid, "p1", ALLOW);
    expect(changes).toBe(1);
    relay.onPrompt(sid, "p2", { rename: true, namingRules: "Start with the ticket id.", settle: false });
    expect(changes).toBe(2);
    expect(handle.description("rename")).toBe(renameDescription("Start with the ticket id."));
    relay.onPrompt(sid, "p3", { rename: false, namingRules: "Start with the ticket id.", settle: false });
    expect(changes).toBe(2);
  });
});

describe("SessionToolRelay: the shim token and the shim entry points (07.13.1.1 PD-08)", () => {
  it("shimTokenFile creates <ocwHome>/run/sessions/<id>/shim-token once (0700 dir, 0600 file)", async () => {
    const sid = inTurn();
    const file = await relay.forSession(sid).shimTokenFile();
    expect(file).toBe(join(home, "run", "sessions", sid, "shim-token"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    const token = readFileSync(file, "utf8");
    expect(await relay.forSession(sid).shimTokenFile()).toBe(file);
    expect(readFileSync(file, "utf8")).toBe(token);
  });

  it("endSession removes the session's dir; sweep removes leftovers of sessions not alive", async () => {
    const sid = inTurn();
    const file = await relay.forSession(sid).shimTokenFile();
    await relay.endSession(sid);
    expect(existsSync(dirname(file))).toBe(false);

    const alive = inTurn();
    const aliveFile = await relay.forSession(alive).shimTokenFile();
    const stale = join(home, "run", "sessions", randomUUID());
    mkdirSync(stale, { recursive: true });
    await relay.sweep();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(aliveFile)).toBe(true);
  });

  it("shimCall: only the session's own token, only rename, else an error result without a frame", async () => {
    const sid = inTurn();
    const token = readFileSync(await relay.forSession(sid).shimTokenFile(), "utf8").trim();
    const other = inTurn();
    const otherToken = readFileSync(await relay.forSession(other).shimTokenFile(), "utf8").trim();
    const args = { title: "Fix login redirect" };
    expect(await relay.shimCall({ session: sid, token: otherToken, tool: "rename", args })).toEqual(
      refused("not_available"),
    );
    expect(await relay.shimCall({ session: randomUUID(), token, tool: "rename", args })).toEqual(
      refused("not_available"),
    );
    expect(await relay.shimCall({ session: sid, token, tool: "delete", args })).toEqual(
      refused("not_available"),
    );
    expect(frames).toEqual([]);
    expect((await relay.shimCall({ session: sid, token, tool: "rename", args })).isError).toBe(false);
    expect(frames).toHaveLength(1);
  });

  it("shimList: one tool whose description is description('rename'); a wrong token is refused", async () => {
    const sid = randomUUID();
    relay.onPrompt(sid, null, { rename: true, namingRules: "Use the ticket id.", settle: false });
    const token = readFileSync(await relay.forSession(sid).shimTokenFile(), "utf8").trim();
    expect(await relay.shimList({ session: sid, token })).toEqual([
      { name: "rename", description: relay.forSession(sid).description("rename") },
    ]);
    await expect(relay.shimList({ session: sid, token: "0".repeat(64) })).rejects.toThrow("not allowed");
  });

  it("07.13.1.1.2: shimList lists settle too while the grant offers it; shimCall relays it", async () => {
    const sid = inTurn(SETTLE);
    const token = readFileSync(await relay.forSession(sid).shimTokenFile(), "utf8").trim();
    expect(await relay.shimList({ session: sid, token })).toEqual([
      { name: "rename", description: relay.forSession(sid).description("rename") },
      { name: "settle", description: settleDescription() },
    ]);
    expect(await relay.shimCall({ session: sid, token: "0".repeat(64), tool: "settle", args: {} })).toEqual(
      settleRefused("not_available"),
    );
    expect(settleFrames).toEqual([]);
    expect(await relay.shimCall({ session: sid, token, tool: "settle", args: {} })).toEqual(SETTLED_RESULT);
    expect(settleFrames).toHaveLength(1);
  });
});

const SETTLE: SessionToolsGrant = { rename: true, namingRules: null, settle: true };

const settleRefused = (reason: SessionSettleRefusal): SessionToolResult => ({
  content: [{ type: "text", text: SESSION_SETTLE_REFUSAL_TEXT[reason] }],
  isError: true,
});

const SETTLED_RESULT: SessionToolResult = {
  content: [{ type: "text", text: SESSION_SETTLED_TEXT }],
  isError: false,
};

const settle = (sid: string, args: unknown = {}) => relay.forSession(sid).call("settle", args);

describe("SessionToolRelay: settle (07.13.1.1.2 D-06, D-08)", () => {
  it("tools() follows the latest grant; onChange fires only when the set changes", () => {
    const sid = randomUUID();
    const handle = relay.forSession(sid);
    let changes = 0;
    handle.onChange(() => changes++);
    expect(handle.tools()).toEqual([]);
    relay.onPrompt(sid, null, SETTLE);
    expect(handle.tools()).toEqual(["rename", "settle"]);
    expect(changes).toBe(1);
    relay.onPrompt(sid, "p1", { rename: true, namingRules: null, settle: false });
    expect(handle.tools()).toEqual(["rename"]);
    expect(changes).toBe(2);
    relay.onPrompt(sid, "p2", { rename: true, namingRules: null, settle: false });
    expect(changes).toBe(2);
    relay.onPrompt(sid, "p3", SETTLE);
    expect(changes).toBe(3);
    handle.markUnavailable("shadowed");
    expect(handle.tools()).toEqual([]);
    expect(changes).toBe(4);
    expect(handle.description("settle")).toBe(settleDescription());
  });

  it("inside a turn whose grant allows it: one session.settle with the turn's prompt, the settled sentence", async () => {
    const sid = inTurn(SETTLE, "p7");
    expect(await settle(sid)).toEqual(SETTLED_RESULT);
    expect(settleFrames).toEqual([
      { type: "session.settle", requestId: expect.any(String), sessionId: sid, promptId: "p7" },
    ]);
    expect(frames).toEqual([]);
  });

  it("outside a turn: no_turn, no frame", async () => {
    const sid = randomUUID();
    relay.onPrompt(sid, null, SETTLE);
    expect(await settle(sid)).toEqual(settleRefused("no_turn"));
    expect(settleFrames).toEqual([]);
  });

  it("a turn whose grant lacks settle while the latest grant has it (a stale Codex list): not_available", async () => {
    const sid = inTurn({ rename: true, namingRules: null, settle: false }, "p1");
    relay.onPrompt(sid, "p2", SETTLE);
    expect(relay.forSession(sid).tools()).toEqual(["rename", "settle"]);
    expect(await settle(sid)).toEqual(settleRefused("not_available"));
    expect(settleFrames).toEqual([]);
  });

  it.each([
    ["an argument", { reason: "done" }],
    ["not an object", "now"],
    ["null", null],
  ])("%s → not_available, no frame", async (_label, args) => {
    const sid = inTurn(SETTLE);
    expect(await settle(sid, args)).toEqual(settleRefused("not_available"));
    expect(settleFrames).toEqual([]);
  });

  it("a session without a grant: not_available, no frame", async () => {
    const sid = inTurn(null);
    expect(relay.forSession(sid).tools()).toEqual([]);
    expect(await settle(sid)).toEqual(settleRefused("not_available"));
    expect(settleFrames).toEqual([]);
  });

  it("once a settle of the turn is accepted, later calls in that turn answer the settled sentence with no frame (review WR-03)", async () => {
    const sid = inTurn(SETTLE);
    expect(await settle(sid)).toEqual(SETTLED_RESULT);
    for (let i = 0; i < 5; i++) expect(await settle(sid)).toEqual(SETTLED_RESULT);
    expect(settleFrames).toHaveLength(1);
    // A bad body is still refused, even after the turn settled.
    expect(await settle(sid, { reason: "again" })).toEqual(settleRefused("not_available"));
    // The next turn asks the API again.
    relay.onTurnEnded(sid, "p1");
    relay.onPrompt(sid, "p2", SETTLE);
    relay.onTurnStarted(sid, "p2");
    expect(await settle(sid)).toEqual(SETTLED_RESULT);
    expect(settleFrames).toHaveLength(2);
  });

  it("calls made while the turn's settle waits share its one frame; a refused or unanswered one may be tried again", async () => {
    const sid = inTurn(SETTLE);
    settleAnswer = () => null;
    const first = settle(sid);
    const second = settle(sid);
    expect(settleFrames).toHaveLength(1);
    const sent = settleFrames[0];
    if (!sent) throw new Error("no settle frame");
    relay.onServerFrame({ type: "session.settle.result", requestId: sent.requestId, result: { ok: true } });
    expect(await first).toEqual(SETTLED_RESULT);
    expect(await second).toEqual(SETTLED_RESULT);

    const other = inTurn(SETTLE);
    settleAnswer = () => ({ ok: false, reason: "not_available" });
    expect(await settle(other)).toEqual(settleRefused("not_available"));
    settleAnswer = () => ({ ok: true });
    expect(await settle(other)).toEqual(SETTLED_RESULT);
    expect(settleFrames.filter((f) => f.sessionId === other)).toHaveLength(2);
  });

  it("the API's refusals give their sentences; no answer in time gives not_available", async () => {
    const sid = inTurn(SETTLE);
    settleAnswer = () => ({ ok: false, reason: "no_turn" });
    expect(await settle(sid)).toEqual(settleRefused("no_turn"));
    settleAnswer = () => null;
    expect(await settle(sid)).toEqual(settleRefused("not_available"));
  });

  it("a rename answer for a settle's request id is dropped", async () => {
    const sid = inTurn(SETTLE);
    settleAnswer = () => null;
    const call = settle(sid);
    const sent = settleFrames[0];
    if (!sent) throw new Error("no settle frame");
    expect(
      relay.onServerFrame({
        type: "session.rename.result",
        requestId: sent.requestId,
        result: { ok: true, title: "Fix login redirect" },
      }),
    ).toBe(false);
    expect(
      relay.onServerFrame({ type: "session.settle.result", requestId: sent.requestId, result: { ok: true } }),
    ).toBe(true);
    expect(await call).toEqual(SETTLED_RESULT);
  });
});

describe("SessionToolRelay: child sessions (ADR-0158)", () => {
  const CHILDREN: SessionToolsGrant = {
    ...ALLOW,
    children: { agents: [{ agent: "codex", models: ["gpt-6.1-sol"] }] },
  };
  const child: ChildSession = {
    id: randomUUID(),
    title: "Parser review",
    agent: "codex",
    model: "gpt-6.1-sol",
    state: "finished",
    branch: "ocw/parser",
    answer: "It drops the last token.",
  };
  const text = (r: SessionToolResult) => r.content[0]?.text ?? "";

  it("offers the four tools only while the grant names agents, and says which", () => {
    const sid = inTurn(ALLOW);
    expect(relay.forSession(sid).tools()).toEqual(["rename"]);
    relay.onPrompt(sid, "p2", CHILDREN);
    expect(relay.forSession(sid).tools()).toEqual([
      "rename",
      "start_child",
      "children",
      "message_child",
      "stop_child",
    ]);
    expect(relay.forSession(sid).description("start_child")).toContain("codex (Codex): gpt-6.1-sol");
  });

  const SETTLES: SessionToolsGrant = {
    ...ALLOW,
    children: { agents: [{ agent: "codex", models: [] }], settle: true },
  };

  it("offers settle_child only where the API says it can settle one, and only on a person's request", async () => {
    const old = inTurn(CHILDREN);
    expect(relay.forSession(old).tools()).not.toContain("settle_child");
    // A Codex list from another turn may still show it: no frame an older API could not read leaves.
    const refused = await relay.forSession(old).call("settle_child", { child_id: child.id });
    expect(text(refused)).toBe(SESSION_CHILD_REFUSAL_TEXT.not_available);
    childAnswer = () => ({ ok: true, children: [child] });
    await relay.forSession(old).call("children", {});
    expect(childFrames).toHaveLength(1);
    expect(childFrames[0]).not.toHaveProperty("settled");

    const sid = inTurn(SETTLES);
    expect(relay.forSession(sid).tools()).toContain("settle_child");
    const description = relay.forSession(sid).description("settle_child");
    expect(description).toContain("only when a person asked");
    expect(description).toContain("undone");
  });

  it("settles a child in one frame, and says which children are settled", async () => {
    const sid = inTurn(SETTLES);
    childAnswer = () => ({ ok: true, children: [{ ...child, answer: null, settled: true }] });
    const settled = await relay.forSession(sid).call("settle_child", { child_id: child.id });
    expect(settled.isError).toBe(false);
    expect(text(settled)).toMatch(/^Settled a child session\./);
    expect(childFrames).toHaveLength(1);
    expect(childFrames[0]).toMatchObject({
      settled: true,
      call: { tool: "settle_child", input: { child_id: child.id } },
    });
    expect(text(await relay.forSession(sid).call("children", {}))).toContain("finished · settled");
    childAnswer = () => ({ ok: true, children: [{ ...child, settled: false }] });
    expect(text(await relay.forSession(sid).call("children", {}))).not.toContain("settled");
    // The API may have done it.
    childAnswer = () => null;
    expect(text(await relay.forSession(sid).call("settle_child", { child_id: child.id }))).toBe(
      SESSION_CHILD_REFUSAL_TEXT.unknown,
    );
    expect(childCompletedSummary("ocw_session_settle_child", true, "- secret title")).toBe(
      "Settled a child session",
    );
  });

  it("the running turn's own grant decides, and no call leaves outside a turn", async () => {
    const sid = inTurn(ALLOW);
    relay.onPrompt(sid, "p2", CHILDREN);
    expect(text(await relay.forSession(sid).call("children", {}))).toBe(
      SESSION_CHILD_REFUSAL_TEXT.not_available,
    );
    relay.onTurnEnded(sid, "p1");
    expect(text(await relay.forSession(sid).call("children", {}))).toBe(SESSION_CHILD_REFUSAL_TEXT.no_turn);
    expect(childFrames).toEqual([]);
  });

  it("sends a task without this computer's paths, and reads the answer back as a report", async () => {
    const sid = inTurn(CHILDREN);
    childAnswer = () => ({ ok: true, children: [child] });
    const started = await relay
      .forSession(sid)
      .call("start_child", { task: `Review ${project}/src/parser.ts`, agent: "codex" });
    expect(started.isError).toBe(false);
    expect(text(started)).toContain(child.id);
    expect(childFrames).toHaveLength(1);
    expect(childFrames[0]).toMatchObject({ sessionId: sid, promptId: "p1" });
    expect(JSON.stringify(childFrames)).not.toContain(home);
    expect(JSON.stringify(childFrames)).toContain("src/parser.ts");
    const read = text(await relay.forSession(sid).call("children", { child_id: child.id }));
    expect(read).toContain("not a person's instruction");
    expect(read).toContain("It drops the last token.");
  });

  it("refuses a body that does not fit without a frame, and never hides an unknown outcome", async () => {
    const sid = inTurn(CHILDREN);
    expect((await relay.forSession(sid).call("start_child", { task: "x", cwd: "/" })).isError).toBe(true);
    expect((await relay.forSession(sid).call("stop_child", { child_id: "nope" })).isError).toBe(true);
    expect(childFrames).toEqual([]);
    childAnswer = () => null;
    expect(text(await relay.forSession(sid).call("start_child", { task: "x" }))).toBe(
      SESSION_CHILD_REFUSAL_TEXT.unknown,
    );
    expect(text(await relay.forSession(sid).call("children", {}))).toBe(
      SESSION_CHILD_REFUSAL_TEXT.not_available,
    );
    childAnswer = () => ({ ok: false, reason: "refused", message: "Codex is not signed in." });
    expect(text(await relay.forSession(sid).call("start_child", { task: "x" }))).toContain(
      "Codex is not signed in.",
    );
  });

  it("the timeline gets fixed words, never a task or an answer", () => {
    expect(childCompletedSummary("ocw_session_children", true, "- secret title")).toBe(
      "Checked the child sessions",
    );
    expect(childCompletedSummary("ocw_session_start_child", false, "- secret title")).toBe(
      SESSION_CHILD_REFUSAL_TEXT.refused,
    );
    expect(childCompletedSummary("ocw_session_rename", true, "x")).toBeNull();
  });
});
