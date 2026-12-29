import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EventTypes, type LiveStateFrame, WorkLiveClientFrame } from "@ocw/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveSocketUrl } from "@/components/browser/live-socket";
import { api, errorMessage } from "./api";
import { queryKeys } from "./queries";
import {
  createWorkLive,
  workCanTake,
  workCanViewChanges,
  workRefusalSentence,
  workShowsFrames,
  workUiStateOf,
} from "./use-work-live";
import { canSubmitSessionText } from "./work-session-rights";
import { currentCheckoutViewer, onWorkRightsFrame, wzKeys } from "./workzone-queries";

/**
 * The Work Zone live view's socket (07.13-16; D-15, PD-13): one socket per open Browser panel, on the API's
 * `/api/v1/live/work-browser/:sessionId`, authenticated like the bots' one (the JWT as a subprotocol, never in the URL),
 * its state kept in the bots' `LiveView` shape and its frames handed on, never kept past the latest one.
 */

const SID = "0199f1c2-7a4b-7c3d-9e8f-123456789abc";
const TARGET = { kind: "work_browser" as const, id: SID };

describe("private Work Session notices", () => {
  const me = { organization: { id: "org" }, user: { id: "reader" }, sessionId: "login" };
  const topic = "user:reader";
  const changed = {
    op: "eph",
    topic,
    type: EventTypes.workSessionAccessChanged,
    data: { sessionId: SID },
  } as const;
  const denial = (denialId: string) => ({
    op: "eph" as const,
    topic,
    type: EventTypes.permissionDenied,
    data: { sessionId: SID, denialId, action: "work_session.prompt", reason: "not_allowed" },
  });
  const explanation = "You don’t have permission to do that in this session.";
  function setup() {
    const qc = new QueryClient();
    qc.setQueryData(queryKeys.me, me);
    const reader = currentCheckoutViewer(qc);
    const announce = vi.fn();
    return {
      qc,
      announce,
      receive: (frame: Parameters<typeof onWorkRightsFrame>[2]) =>
        onWorkRightsFrame(qc, reader, frame, announce),
    };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("only the requester sees permission denied once", async () => {
    const { qc, receive, announce } = setup();
    const event = denial(crypto.randomUUID());
    await receive({ ...event, topic: "user:peer" });
    await receive({ ...event, topic: `ws:${SID}` });
    await receive({ ...event, data: { ...event.data, unexpected: true } });
    await receive({ ...event, op: "ev", seq: 1 });
    expect(announce).not.toHaveBeenCalled();
    await Promise.all([receive(event), receive(event)]);
    expect(announce.mock.calls).toEqual([[explanation]]);
    qc.setQueryData(queryKeys.me, { ...me, sessionId: "new-login" });
    await receive(denial(crypto.randomUUID()));
    expect(announce).toHaveBeenCalledTimes(1);
    qc.clear();
  });

  it.each(["frame first", "HTTP first"] as const)(
    "joins the exact HTTP refusal and private frame, %s",
    async (order) => {
      const { qc, receive, announce } = setup();
      const event = denial(crypto.randomUUID());
      const { promise, resolve } = Promise.withResolvers<Response>();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => promise),
      );
      const request = api
        .post(`/api/v1/work-sessions/${SID}/prompts`, { body: {} })
        .catch((error) => announce(errorMessage(error)));
      const delivery = order === "frame first" ? receive(event) : undefined;
      await Promise.resolve();
      expect(announce).not.toHaveBeenCalled();
      resolve(
        Response.json(
          { error: { code: "forbidden", message: "unused", denialId: event.data.denialId } },
          { status: 403 },
        ),
      );
      await request;
      await delivery;
      await receive(event);
      expect(announce.mock.calls).toEqual([[explanation]]);
      await receive(denial(crypto.randomUUID()));
      expect(announce).toHaveBeenCalledTimes(2);
      qc.clear();
    },
  );

  it("does not announce a delayed refusal to another login or after losing the session", async () => {
    for (const reset of ["account", "revoked"]) {
      const { qc, receive, announce } = setup();
      const { promise, resolve } = Promise.withResolvers<Response>();
      vi.stubGlobal(
        "fetch",
        vi.fn(() => promise),
      );
      const request = api.post(`/api/v1/work-sessions/${SID}/prompts`, { body: {} });
      const delivery = receive(denial(crypto.randomUUID()));
      if (reset === "account") qc.setQueryData(queryKeys.me, { ...me, user: { id: "peer" } });
      else await receive({ ...changed, type: EventTypes.workSessionRemoved, data: { id: SID } });
      resolve(Response.json({}));
      await request;
      await delivery;
      expect(announce).not.toHaveBeenCalled();
      qc.clear();
    }
  });

  it("aborts stale detail and dependent reads for active and background views before refreshing", async () => {
    const { qc, receive, announce } = setup();
    const keys = [
      wzKeys.session(SID),
      [...wzKeys.session(SID), "assign"],
      wzKeys.controls(SID),
      [...wzKeys.diff(SID), "org", "reader", "login"],
    ];
    const { promise, resolve } = Promise.withResolvers<string>();
    const signals: AbortSignal[] = [];
    let activeReads = 0;
    const active = new QueryObserver(qc, {
      queryKey: keys[0]!,
      staleTime: Infinity,
      queryFn: async () => "fresh",
    });
    for (const key of keys) qc.setQueryData(key, "old");
    qc.setQueryData(wzKeys.session("other"), "unchanged");
    const off = active.subscribe(() => {});
    try {
      const stale = keys.map((key) =>
        qc
          .fetchQuery({
            queryKey: key,
            queryFn: ({ signal }) => {
              if (key === keys[0] && ++activeReads === 2) return Promise.resolve("fresh");
              signals.push(signal);
              return promise;
            },
          })
          .catch(() => null),
      );
      expect(signals).toHaveLength(keys.length);
      const refresh = receive(changed);
      expect(signals.every((s) => s.aborted)).toBe(true);
      expect(keys.map((key) => qc.getQueryData(key))).toEqual(keys.map(() => undefined));
      resolve("late");
      await Promise.all([refresh, ...stale]);
      await vi.waitFor(() => expect(active.getCurrentResult().data).toBe("fresh"));
      expect(activeReads).toBe(2);
      for (const key of keys.slice(1)) expect(qc.getQueryData(key)).toBeUndefined();
      expect(qc.getQueryData(wzKeys.session("other"))).toBe("unchanged");
      expect(announce).not.toHaveBeenCalled();
    } finally {
      off();
      qc.clear();
    }
  });

  it("requires a current diff decision for every viewer", () => {
    expect(workCanViewChanges({})).toBe(false);
    expect(workCanViewChanges({ viewerCan: [] })).toBe(false);
    expect(workCanViewChanges({ viewerCan: ["work_session.diff_view"] })).toBe(true);
  });

  it.each(["empty", "missing"] as const)(
    "keeps the draft mounted with no actions while refreshing a session with the prompt list %s",
    async (prompts) => {
      const { qc, receive } = setup();
      const key = wzKeys.session(SID);
      const { promise, resolve } = Promise.withResolvers<unknown>();
      const active = new QueryObserver(qc, { queryKey: key, queryFn: () => promise, staleTime: Infinity });
      qc.setQueryData(key, {
        ...(prompts === "empty" ? { prompts: [] } : {}),
        session: { id: SID, viewerCan: ["work_session.prompt"] },
        viewerCan: ["work_session.prompt"],
        assign: {},
      });
      const off = active.subscribe(() => {});
      try {
        await receive(changed);
        expect(qc.getQueryData(key)).toMatchObject({ session: { id: SID, viewerCan: [] }, viewerCan: [] });
        expect(qc.getQueryData(key)).not.toHaveProperty("assign");
        expect(qc.getQueryData(key)).toMatchObject({ rightsPending: true, prompts: [], events: [] });
        resolve({ session: { id: SID, viewerCan: ["work_session.read"] }, viewerCan: ["work_session.read"] });
        await vi.waitFor(() =>
          expect(qc.getQueryData(key)).toMatchObject({ viewerCan: ["work_session.read"] }),
        );
      } finally {
        off();
        qc.clear();
      }
    },
  );

  it("blocks a plain Send or Enter without prompt permission and leaves slash actions independent", () => {
    expect(canSubmitSessionText(false, "example")).toBe(false);
    expect(canSubmitSessionText(false, "  /status")).toBe(true);
    expect(canSubmitSessionText(true, "example")).toBe(true);
    expect(canSubmitSessionText(true, "  ")).toBe(false);
  });
});

class FakeSocket {
  static all: FakeSocket[] = [];
  binaryType = "";
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closedWith: number | undefined | null = null;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.all.push(this);
  }
  sent: unknown[] = [];
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.closedWith = code;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  json(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function state(over: Partial<LiveStateFrame> = {}): LiveStateFrame {
  return {
    type: "state",
    state: "live",
    pausedFor: null,
    activity: null,
    host: "localhost:3000",
    secure: false,
    controller: null,
    ...over,
  } as LiveStateFrame;
}

function start(notify?: (text: string) => void) {
  const live = createWorkLive(
    SID,
    "Claude Code",
    {
      url: liveSocketUrl(TARGET, "https://api.example"),
      getToken: async () => "jwt",
      WebSocketCtor: FakeSocket as never,
    },
    { notify },
  );
  live.start();
  return live;
}

afterEach(() => {
  FakeSocket.all = [];
});

describe("liveSocketUrl of a session", () => {
  it("is the API's work-browser live route on ws(s)", () => {
    expect(liveSocketUrl(TARGET, "https://api.example")).toBe(
      `wss://api.example/api/v1/live/work-browser/${SID}`,
    );
    expect(liveSocketUrl(TARGET, "http://localhost:4000/")).toBe(
      `ws://localhost:4000/api/v1/live/work-browser/${SID}`,
    );
  });
});

describe("createWorkLive (D-15)", () => {
  it("connects to the session's live route with the token as a subprotocol, never in the URL", async () => {
    const live = start();
    await flush();
    const ws = FakeSocket.all[0] as FakeSocket;
    expect(ws.url).toBe(`wss://api.example/api/v1/live/work-browser/${SID}`);
    expect(ws.protocols).toEqual(["ocw.v1", "ocw.auth.jwt"]);
    expect(ws.url).not.toContain("jwt");
    live.stop();
  });

  it("keeps the state in the bots' LiveView shape: the session as the context, the runtime as the bot", async () => {
    const live = start();
    expect(live.getView()).toMatchObject({
      contextId: SID,
      bot: { id: SID, name: "Claude Code" },
      conn: "connecting",
      server: null,
      hasFrame: false,
    });
    live.stop();
  });

  it("a live state then a JPEG: the view is live with a frame, and the frame reaches the listeners", async () => {
    const live = start();
    const seen: Blob[] = [];
    live.frames.listeners.add((b) => seen.push(b));
    const changes = vi.fn();
    const off = live.subscribe(changes);
    await flush();
    const ws = FakeSocket.all[0] as FakeSocket;
    ws.open();
    ws.json({ type: "viewerCan", watch: true, control: false });
    ws.json(state());
    const jpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" });
    ws.onmessage?.({ data: jpeg });
    const v = live.getView();
    expect(v.server?.state).toBe("live");
    expect(v.viewerCan).toEqual({ watch: true, control: false });
    expect(v.hasFrame).toBe(true);
    expect(seen).toEqual([jpeg]);
    expect(changes).toHaveBeenCalled();
    off();
    live.stop();
  });

  it("stop() (the panel unmounting) closes the socket with 1000 and forgets the latest frame", async () => {
    const live = start();
    await flush();
    const ws = FakeSocket.all[0] as FakeSocket;
    ws.open();
    ws.json(state());
    ws.onmessage?.({ data: new Blob([new Uint8Array([1])]) });
    expect(live.frames.latest).not.toBeNull();
    live.stop();
    expect(ws.closedWith).toBe(1000);
    expect(live.frames.latest).toBeNull();
  });

  it("a private, ended or no-permission state drops the frame and lets no later frame through (T-07.13-16-03)", async () => {
    const live = start();
    const seen: Blob[] = [];
    live.frames.listeners.add((b) => seen.push(b));
    await flush();
    const ws = FakeSocket.all[0] as FakeSocket;
    ws.open();
    ws.json(state());
    ws.onmessage?.({ data: new Blob([new Uint8Array([1])]) });
    ws.json(state({ state: "private", privateReason: "member_session", memberName: "Ana", host: null }));
    expect(live.getView().hasFrame).toBe(false);
    expect(live.frames.latest).toBeNull();
    ws.onmessage?.({ data: new Blob([new Uint8Array([2])]) });
    expect(seen).toHaveLength(1);
    expect(live.getView().hasFrame).toBe(false);
    live.stop();
  });

  it("retry() opens a new socket from a fresh view", async () => {
    const live = start();
    await flush();
    const first = FakeSocket.all[0] as FakeSocket;
    first.open();
    first.json(state({ state: "ended", endReason: "idle", host: null }));
    live.retry();
    expect(first.closedWith).toBe(1000);
    expect(live.getView()).toMatchObject({ conn: "connecting", server: null, hasFrame: false });
    await flush();
    expect(FakeSocket.all).toHaveLength(2);
    live.stop();
  });
});

describe("workUiStateOf", () => {
  const base = { conn: "open" as const, server: state() };
  it("an open socket whose page does not exist yet reads idle (nothing opened yet)", () => {
    expect(workUiStateOf({ ...base, server: state({ state: "connecting", host: null }) })).toBe("idle");
    expect(workUiStateOf({ conn: "connecting", server: null })).toBe("connecting");
    expect(workUiStateOf(base)).toBe("live");
    expect(workUiStateOf({ ...base, server: state({ state: "ended", endReason: "access_lost" }) })).toBe(
      "no_permission",
    );
  });
  it("frames show only while the page is there to see", () => {
    expect(workShowsFrames("live")).toBe(true);
    expect(workShowsFrames("controlling")).toBe(true);
    expect(workShowsFrames("reconnecting")).toBe(true);
    for (const s of ["idle", "connecting", "private", "ended", "no_permission", "error"] as const) {
      expect(workShowsFrames(s)).toBe(false);
    }
  });
});

/** 07.13-21 (D-20, D-22): take control, keep it, type into the page and hand it back with or without saving. */
describe("takeover (D-20, D-22)", () => {
  async function controllable(notify?: (text: string) => void) {
    const live = start(notify);
    await flush();
    const ws = FakeSocket.all[0] as FakeSocket;
    ws.open();
    ws.json({ type: "viewerCan", watch: true, control: true });
    ws.json(state({ state: "paused", pausedFor: "signin" }));
    return { live, ws };
  }

  it("take() sends { type: take }, then a lease and the controlling state hold the countdown", async () => {
    const { live, ws } = await controllable();
    live.take();
    expect(ws.sent).toEqual([{ type: "take", resume: null }]);
    expect(live.getView().pending).toBe("take");
    ws.json({ type: "lease", expiresAt: "2026-11-25T10:10:00.000Z" });
    ws.json(state({ state: "controlling", controller: "self" }));
    const v = live.getView();
    expect(v.pending).toBeNull();
    expect(v.leaseDeadline).not.toBeNull();
    live.stop();
  });

  it("release(true) sends { release, save: true } and release(false) { release, save: false }; both parse", async () => {
    const { live, ws } = await controllable();
    live.take();
    ws.json(state({ state: "controlling", controller: "self" }));
    live.release(true);
    expect(ws.sent.at(-1)).toEqual({ type: "release", save: true });
    expect(live.getView().pending).toBe("release");
    ws.json(state({ state: "live" }));
    live.take();
    ws.json(state({ state: "controlling", controller: "self" }));
    live.release(false);
    expect(ws.sent.at(-1)).toEqual({ type: "release", save: false });
    for (const f of ws.sent) expect(WorkLiveClientFrame.safeParse(f).success).toBe(true);
    live.stop();
  });

  it("a confirmed hand back says the agent continues; the lease is forgotten", async () => {
    const notify = vi.fn();
    const { live, ws } = await controllable(notify);
    live.take();
    ws.json({ type: "lease", expiresAt: "2026-11-25T10:10:00.000Z" });
    ws.json(state({ state: "controlling", controller: "self" }));
    live.release(true);
    ws.json(state({ state: "live" }));
    expect(notify).toHaveBeenCalledWith("Claude Code continues.");
    expect(live.getView()).toMatchObject({ pending: null, leaseDeadline: null });
    live.stop();
  });

  it("keep() and input frames go out only while this person controls the page", async () => {
    const { live, ws } = await controllable();
    const key = { type: "key", event: "down", key: "a", code: "KeyA", modifiers: 0 } as const;
    live.input(key);
    live.keep();
    expect(ws.sent).toEqual([]);
    live.take();
    ws.json(state({ state: "controlling", controller: "self" }));
    live.input(key);
    live.input({ type: "text", text: "hunter2" });
    live.keep();
    expect(ws.sent).toEqual([
      { type: "take", resume: null },
      key,
      { type: "text", text: "hunter2" },
      { type: "keep" },
    ]);
    live.stop();
  });

  it("a refused take shows the fixed sentence and keeps watching", async () => {
    const { live, ws } = await controllable();
    live.take();
    ws.json({ type: "refused", op: "take", reason: "not_allowed" });
    expect(live.getView()).toMatchObject({ pending: null, wantControl: false, refused: "not_allowed" });
    expect(workRefusalSentence("not_allowed")).toBe("Only the person who asked can take control here.");
    expect(workRefusalSentence("someone_else")).toBe("Someone else is in control right now.");
    expect(workRefusalSentence("expired")).toBe("The page closed. The agent can open it again.");
    live.stop();
  });

  it("a take asked before the socket is ready (Open and sign in) goes out once the server allows it", async () => {
    const live = start();
    live.take();
    await flush();
    const ws = FakeSocket.all[0] as FakeSocket;
    ws.open();
    expect(ws.sent).toEqual([]);
    ws.json({ type: "viewerCan", watch: true, control: true });
    ws.json(state({ state: "paused", pausedFor: "signin" }));
    expect(ws.sent).toEqual([{ type: "take", resume: null }]);
    expect(live.getView()).toMatchObject({ wantControl: false, pending: "take" });
    live.stop();
  });

  it("a take asked by someone who may not control the page is refused client-side, nothing is sent", async () => {
    const live = start();
    live.take();
    await flush();
    const ws = FakeSocket.all[0] as FakeSocket;
    ws.open();
    ws.json({ type: "viewerCan", watch: true, control: false });
    ws.json(state({ state: "paused", pausedFor: "signin" }));
    expect(ws.sent).toEqual([]);
    expect(live.getView()).toMatchObject({ wantControl: false, refused: "not_allowed" });
    live.stop();
  });

  it("Take control is offered only with viewerCan.control on a page that is there (never idle or private)", () => {
    const can = { viewerCan: { watch: true, control: true }, server: null };
    expect(workCanTake(can, "live")).toBe(true);
    expect(workCanTake(can, "paused")).toBe(true);
    for (const s of ["idle", "connecting", "private", "controlling", "ended", "error"] as const) {
      expect(workCanTake(can, s)).toBe(false);
    }
    // ADR-0153: unless the page waits for this very person, whose connection dropped.
    const waiting = {
      ...can,
      server: state({ state: "private", privateReason: "takeover", resumable: true }),
    };
    expect(workCanTake(waiting, "private")).toBe(true);
    expect(workCanTake({ viewerCan: { watch: true, control: false }, server: null }, "live")).toBe(false);
  });
});

/** T-07.13-21-01: what a person types never reaches a log. */
describe("no logging in the input path (P-10)", () => {
  it("use-work-live.ts and the panel never call console", () => {
    for (const rel of ["./use-work-live.ts", "../components/work-zone/browser/work-live-panel.tsx"]) {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
      expect(src).not.toMatch(/\bconsole\s*\./);
    }
  });
});
