import { afterEach, describe, expect, it, vi } from "vitest";
import { Channels } from "./channels";
import {
  AddProjectArgs,
  AppUpdateHoldAnswer,
  ChatgptLoopbackAwaitArgs,
  ChatgptLoopbackCancelArgs,
  CheckServerArgs,
  DaemonStatusPayload,
  EnrollArgs,
  EnrollResult,
  FinishArgs,
  NoArgs,
  OpenChatWindowArgs,
  OpenFileWindowArgs,
  PairingCodeArgs,
  parseArgs,
  QuickChatOpenInAppArgs,
  QuickChatSizeArgs,
  SetBadgeCountArgs,
  TitleBarUpdateActionArgs,
  toPublicProject,
  UpdateActionArgs,
} from "./ipc";
import { deriveStatus } from "./status";

describe("IPC argument validation", () => {
  it("addProject accepts nothing or a bounded name, and nothing else", () => {
    expect(parseArgs(AddProjectArgs, undefined)).toBeUndefined();
    expect(parseArgs(AddProjectArgs, { name: " demo " })).toEqual({ name: "demo" });
    expect(() => parseArgs(AddProjectArgs, { path: "/etc" })).toThrow("invalid arguments");
    expect(() => parseArgs(AddProjectArgs, { name: "x".repeat(81) })).toThrow();
    expect(() => parseArgs(AddProjectArgs, "/Users/me/repo")).toThrow();
  });

  it("no-arg channels reject payloads", () => {
    expect(parseArgs(NoArgs, undefined)).toBeUndefined();
    expect(() => parseArgs(NoArgs, { cmd: "removeProject" })).toThrow();
  });

  it("accepts only local pairing actions and refuses caller-selected identity or workspace", () => {
    const start = { action: "start", intent: "upgrade", deviceName: "Laptop" };
    expect(parseArgs(EnrollArgs, start)).toEqual(start);
    expect(parseArgs(EnrollArgs, { action: "cancel" })).toEqual({ action: "cancel" });
    expect(parseArgs(EnrollArgs, { action: "status" })).toEqual({ action: "status" });
    expect(parseArgs(EnrollArgs, { action: "again" })).toEqual({ action: "again" });
    expect(EnrollArgs.safeParse({ action: "again", deviceId: "foreign" }).success).toBe(false);
    expect(EnrollResult.safeParse({ state: "removed" }).success).toBe(true);
    expect(EnrollResult.safeParse({ state: "removed", deviceId: "private" }).success).toBe(false);
    for (const key of [
      "token",
      "code",
      "deviceId",
      "apiUrl",
      "webUrl",
      "fingerprint",
      "organizationId",
      "generation",
      "userId",
    ]) {
      expect(EnrollArgs.safeParse({ ...start, [key]: "foreign" }).success).toBe(false);
      expect(EnrollArgs.safeParse({ action: "status", [key]: "foreign" }).success).toBe(false);
    }
    expect(EnrollArgs.safeParse({ ...start, deviceName: "" }).success).toBe(false);
    expect(EnrollArgs.safeParse({ ...start, intent: "rotate" }).success).toBe(false);
  });

  it("the pairing code's buttons are a closed list: the page never sends a code or an address", () => {
    for (const action of ["copy", "open"]) expect(parseArgs(PairingCodeArgs, action)).toBe(action);
    for (const bad of ["ABCD-EFGH", "https://evil.example", "", undefined, { action: "copy" }])
      expect(() => parseArgs(PairingCodeArgs, bad)).toThrow();
  });

  it("permits bounded comparison details and rejects leaked private results and missing targets", () => {
    const view = {
      state: "waiting",
      intent: "upgrade",
      deviceName: "Laptop",
      targetId: "ca47fc0e-11dc-48ed-a213-ec0935e4fec9",
      fingerprint: "1".repeat(64),
      userCode: "ABCD-EFGH",
      expiresAt: 123456789,
    };
    expect(EnrollResult.safeParse(view).success).toBe(true);
    for (const key of [
      "token",
      "code",
      "publicKey",
      "privateKey",
      "proof",
      "key",
      "device_code",
      "access_token",
      "message",
      "organizationId",
      "ownerUserId",
    ])
      expect(EnrollResult.safeParse({ ...view, [key]: "private" }).success).toBe(false);
    expect(EnrollResult.safeParse({ ...view, targetId: undefined }).success).toBe(false);
    expect(EnrollResult.safeParse({ ...view, intent: "new" }).success).toBe(false);
    expect(EnrollResult.safeParse({ ...view, userCode: "../" }).success).toBe(false);
    expect(EnrollResult.safeParse({ ...view, fingerprint: "x" }).success).toBe(false);
  });

  it("keeps pairing behind the bundled preload and rejects unexpected main replies", async () => {
    let exposed: Record<string, unknown> | undefined;
    const invoke = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ state: "locked" }));
    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld: (name: string, api: Record<string, unknown>) => {
          if (name === "ocwOnboarding") exposed = api;
        },
      },
      ipcRenderer: { invoke, on: vi.fn() },
    }));
    vi.resetModules();
    try {
      await import("../preload/onboarding");
      const enroll = (exposed as { enroll: (input: unknown) => Promise<unknown> }).enroll;
      await expect(enroll({ action: "status" })).resolves.toEqual({ state: "locked" });
      expect(invoke).toHaveBeenLastCalledWith(Channels.onboardingEnroll, { action: "status" });
      await expect(enroll({ action: "cancel", token: "private" })).rejects.toThrow();
      expect(invoke).toHaveBeenCalledTimes(1);
      invoke.mockResolvedValueOnce({ state: "locked", privateKey: "private" });
      await expect(enroll({ action: "cancel" })).rejects.toThrow();
    } finally {
      vi.doUnmock("electron");
      vi.resetModules();
    }
  });

  it("exposes a keyboard cancellation path, readable local checksum and reduced-motion styling", async () => {
    const { readFileSync } = await import("node:fs");
    const page = (name: string) =>
      readFileSync(new URL(`../renderer/onboarding/${name}`, import.meta.url), "utf8");
    const html = page("index.html"),
      script = page("onboarding.ts"),
      css = page("styles.css");
    for (const id of [
      "pair-submit",
      "pair-cancel",
      "pair-checksum",
      "pair-code",
      "pair-target",
      "device-name",
      "pair-skip",
      "pair-back",
      "runtime-problem-text",
      "runtime-retry",
    ])
      expect(html.includes(`id="${id}"`)).toBe(true);
    expect(html.includes('id="code"')).toBe(false);
    expect(script.includes('"Escape"')).toBe(true);
    expect(script.includes("innerHTML")).toBe(false);
    expect(css.includes("prefers-reduced-motion: reduce")).toBe(true);
    expect(css.includes("overflow-wrap: anywhere")).toBe(true);
    // `.field` and `.btn` set a display, which beats the hidden attribute without `!important`.
    expect(css).toMatch(/^\[hidden\] \{\s*display: none !important;/m);
  });

  it("check-server and finish are strict", () => {
    expect(parseArgs(CheckServerArgs, { webUrl: "localhost:3000" })).toEqual({ webUrl: "localhost:3000" });
    expect(() => parseArgs(CheckServerArgs, { webUrl: 42 })).toThrow();
    expect(parseArgs(FinishArgs, { skipPairing: true })).toEqual({ skipPairing: true });
    expect(() => parseArgs(FinishArgs, {})).toThrow();
  });
});

describe("openChatWindow (07.23 D-18, T-07.23-04-01)", () => {
  const id = "0b6f2a4e-6a1d-4c7e-9a2b-3f1e5d7c9a10";

  it("accepts a conversation id in either letter case", () => {
    expect(parseArgs(OpenChatWindowArgs, id)).toBe(id);
    expect(parseArgs(OpenChatWindowArgs, id.toUpperCase())).toBe(id.toUpperCase());
  });

  it("refuses paths, URLs, a UUID with a query string and anything that is not a string", () => {
    for (const bad of [
      "",
      "../x",
      "https://evil.example/agent/c/1",
      `${id}?window=0`,
      `/agent/c/${id}`,
      ` ${id}`,
      42,
      { conversationId: id },
      [id],
      null,
      undefined,
    ]) {
      expect(() => parseArgs(OpenChatWindowArgs, bad)).toThrow();
    }
  });

  it("errors never echo the payload", () => {
    try {
      parseArgs(OpenChatWindowArgs, "https://evil.example/secret-token-123");
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain("secret");
    }
  });
});

describe("openFileWindow (07.25 D-24, D-48, T-0725-13-T)", () => {
  const agentId = "0b6f2a4e-6a1d-4c7e-9a2b-3f1e5d7c9a10";
  const scopeId = "7d3c1b2a-0e9f-4a8b-8c7d-6e5f4a3b2c1d";
  const fileId = "3e1f5d7c-9a10-4b6f-8a4e-6a1d4c7e9a2b";

  it("takes an agent id, a root and a root-relative ref and nothing else", () => {
    for (const ok of [
      { agentId, root: "memory", ref: `${scopeId}/notes/plan.md` },
      { agentId, root: "sandbox", ref: "reports/q3.html" },
      { agentId, root: "sandbox", ref: "reports/q 3 (final).html" },
      { agentId, root: "uploads", ref: fileId },
      { agentId, root: "saved", ref: fileId },
      { agentId, root: "attachment", ref: fileId },
      { agentId: agentId.toUpperCase(), root: "sandbox", ref: "a" },
      { agentId, root: "sandbox", ref: "x".repeat(1024) },
    ]) {
      expect(parseArgs(OpenFileWindowArgs, ok)).toEqual(ok);
    }
  });

  it("refuses extra or missing keys, a non-uuid agent and an unknown root", () => {
    const ok = { agentId, root: "sandbox", ref: "reports/q3.html" };
    for (const bad of [
      { ...ok, url: "https://evil.example" },
      { agentId, root: "sandbox" },
      { agentId, ref: "a" },
      { root: "sandbox", ref: "a" },
      { ...ok, agentId: "not-a-uuid" },
      { ...ok, agentId: `${agentId}/../x` },
      { ...ok, root: "workspace" },
      { ...ok, root: "Memory" },
      { ...ok, root: "" },
    ]) {
      expect(() => parseArgs(OpenFileWindowArgs, bad)).toThrow();
    }
  });

  it("refuses a ref that is empty, too long, climbs, is absolute or carries a separator, query, fragment or control character", () => {
    for (const ref of [
      "",
      "x".repeat(1025),
      "../x",
      "a/../b",
      "a/..",
      "..",
      "./a",
      "a/./b",
      ".",
      "/abs",
      "a//b",
      "a/",
      "a\\b",
      "a?b",
      "a#b",
      "a\u0000b",
      "a\nb",
      "a\rb",
      "a\tb",
      "a\u007fb",
    ]) {
      expect(() => parseArgs(OpenFileWindowArgs, { agentId, root: "sandbox", ref })).toThrow();
    }
  });

  it("refuses anything that is not a plain object, a full URL string included", () => {
    for (const bad of [
      "https://ocw.example.com/agent/x/files/sandbox/a?window=1",
      `/agent/${agentId}/files/sandbox/a`,
      42,
      [agentId, "sandbox", "a"],
      null,
      undefined,
    ]) {
      expect(() => parseArgs(OpenFileWindowArgs, bad)).toThrow();
    }
  });

  it("errors never echo the payload", () => {
    for (const bad of [
      { agentId, root: "sandbox", ref: "../secret-token-123" },
      { agentId: "secret-token-123", root: "sandbox", ref: "a" },
      "https://evil.example/secret-token-123",
    ]) {
      try {
        parseArgs(OpenFileWindowArgs, bad);
        expect.unreachable();
      } catch (err) {
        expect((err as Error).message).not.toContain("secret");
      }
    }
  });

  it("has its own channel", () => {
    expect(Channels.openFileWindow).toBe("ocw:open-file-window");
  });
});

describe("setBadgeCount (CHAT-10, T-04-11-01)", () => {
  it("accepts an integer from 0 to 9999 and nothing else", () => {
    for (const n of [0, 7, 9999]) expect(parseArgs(SetBadgeCountArgs, n)).toBe(n);
    for (const bad of [-1, 10000, 1.5, "3", { count: 3 }, null, undefined, Number.NaN]) {
      expect(() => parseArgs(SetBadgeCountArgs, bad)).toThrow();
    }
  });

  it("errors never echo the payload", () => {
    const secret = "/Users/someone/secret-token-123";
    try {
      parseArgs(SetBadgeCountArgs, secret);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe("invalid arguments");
      expect((err as Error).message).not.toContain("secret");
    }
  });
});

describe("toPublicProject", () => {
  it("drops the absolute path and redacts remote credentials", () => {
    const p = toPublicProject({
      localId: "lp_1",
      path: "/Users/victor/code/repo",
      name: "repo",
      gitRemote: "https://victor:ghp_x@github.com/o/repo.git",
      defaultBranch: "main",
      addedAt: "2026-10-02T00:00:00.000Z",
    });
    expect(p).not.toHaveProperty("path");
    expect(JSON.stringify(p)).not.toContain("/Users/");
    expect(p.gitRemote).toBe("https://github.com/o/repo.git");
  });
});

describe("deriveStatus", () => {
  const report = {
    paired: true,
    connected: true,
    deviceName: "Mac",
    projects: 2,
    runtimes: [],
    sessions: [{}],
  };
  it("maps inputs to the tray states", () => {
    expect(deriveStatus({ paused: true, paired: true, daemon: "stopped", report: null }).state).toBe(
      "paused",
    );
    expect(deriveStatus({ paused: false, paired: false, daemon: "running", report: null }).state).toBe(
      "needs_pairing",
    );
    expect(deriveStatus({ paused: false, paired: true, daemon: "running", report }).state).toBe("online");
    expect(
      deriveStatus({
        paused: false,
        paired: true,
        daemon: "running",
        report: { ...report, connected: false },
      }).state,
    ).toBe("connecting");
    expect(deriveStatus({ paused: false, paired: true, daemon: "restarting", report: null }).state).toBe(
      "offline",
    );
  });
  it("cannot trust a separate service's pairing or stale session report", () => {
    const s = deriveStatus({ paused: false, paired: false, daemon: "external", report });
    expect(s.state).toBe("offline");
    expect(s.paired).toBe(false);
    expect(s.projects).toBe(0);
    expect(s.activeSessions).toBe(0);
  });
});

describe("Full access opt-in is read-only outside the main process (ADR-0012, P-12)", () => {
  const report = {
    paired: true,
    connected: true,
    deviceName: "Mac",
    projects: 0,
    runtimes: [],
    sessions: [],
  };

  it("DaemonStatusPayload accepts the daemon's opt-in and its source", () => {
    expect(
      DaemonStatusPayload.parse({ ...report, fullAccessOptIn: true, fullAccessSource: "env" }),
    ).toMatchObject({ fullAccessOptIn: true, fullAccessSource: "env" });
    expect(DaemonStatusPayload.parse(report).fullAccessOptIn).toBeUndefined();
  });

  it("deriveStatus passes it into DesktopStatus (false when absent)", () => {
    const base = { paused: false, paired: true, daemon: "running" as const };
    expect(deriveStatus({ ...base, report: { ...report, fullAccessOptIn: true } }).fullAccessOptIn).toBe(
      true,
    );
    expect(deriveStatus({ ...base, report }).fullAccessOptIn).toBe(false);
    expect(deriveStatus({ ...base, report: null }).fullAccessOptIn).toBe(false);
    // The daemon is down: what the main process last read from runtime.json.
    expect(deriveStatus({ ...base, report: null, localFullAccess: true }).fullAccessOptIn).toBe(true);
  });

  it("the web origin's preload API has no Full access setter: only the badge count (04-11), the ChatGPT loopback (05-07), the agent chat window (07.23) the file window (07.25) and linking this computer after a native question (ADR-0185) were added", async () => {
    let exposed: Record<string, unknown> | null = null;
    const invoke = vi.fn(async () => undefined);
    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld: (_name: string, api: Record<string, unknown>) => {
          exposed = api;
        },
      },
      ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
    }));
    vi.resetModules();
    vi.stubGlobal("process", Object.assign(Object.create(process), { isMainFrame: true }));
    try {
      await import("../preload/main");
    } finally {
      vi.unstubAllGlobals();
      vi.doUnmock("electron");
    }
    expect(Object.keys(exposed ?? {}).sort()).toEqual([
      "addProject",
      "chatgptLoopbackAwait",
      "chatgptLoopbackCancel",
      "chatgptLoopbackPrepare",
      "chooseProjectFolder",
      "isDesktop",
      "listProjects",
      "onStatus",
      "openChatWindow",
      "openFileWindow",
      "pairComputer",
      "platform",
      "setBadgeCount",
      "status",
    ]);
    // setBadgeCount forwards only a whole number on its own channel; anything else never reaches IPC.
    const setBadgeCount = (exposed as unknown as { setBadgeCount(n: unknown): Promise<unknown> })
      .setBadgeCount;
    await setBadgeCount(3);
    expect(invoke).toHaveBeenLastCalledWith("ocw:set-badge-count", 3);
    invoke.mockClear();
    await setBadgeCount("3");
    await setBadgeCount(1.5);
    await setBadgeCount({ n: 1 });
    expect(invoke).not.toHaveBeenCalled();
    // openChatWindow (07.23 D-18) forwards only a string on its own channel; anything else is refused before IPC.
    const openChatWindow = (exposed as unknown as { openChatWindow(id: unknown): Promise<unknown> })
      .openChatWindow;
    const id = "0b6f2a4e-6a1d-4c7e-9a2b-3f1e5d7c9a10";
    await openChatWindow(id);
    expect(invoke).toHaveBeenLastCalledWith("ocw:open-chat-window", id);
    invoke.mockClear();
    for (const bad of [42, { url: "https://evil.example" }, [id], null, undefined]) {
      await expect(openChatWindow(bad)).rejects.toThrow(TypeError);
    }
    expect(invoke).not.toHaveBeenCalled();
    // openFileWindow (07.25 D-48) forwards only a plain object on its own channel; the main process checks its keys.
    const openFileWindow = (exposed as unknown as { openFileWindow(args: unknown): Promise<unknown> })
      .openFileWindow;
    const args = { agentId: id, root: "sandbox", ref: "reports/q3.html" };
    await openFileWindow(args);
    expect(invoke).toHaveBeenLastCalledWith("ocw:open-file-window", args);
    invoke.mockClear();
    for (const bad of [
      "https://evil.example/agent/x/files/sandbox/a",
      [id, "sandbox", "a"],
      null,
      undefined,
      42,
    ]) {
      await expect(openFileWindow(bad)).rejects.toThrow(TypeError);
    }
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("ChatGPT loopback sign-in channels (05-07, T-05-07-04)", () => {
  const token = `${"a".repeat(20)}B-_${"9".repeat(20)}`;

  it("three channels exist under ocw:chatgpt-loopback-*", () => {
    expect(Channels.chatgptLoopbackPrepare).toBe("ocw:chatgpt-loopback-prepare");
    expect(Channels.chatgptLoopbackAwait).toBe("ocw:chatgpt-loopback-await");
    expect(Channels.chatgptLoopbackCancel).toBe("ocw:chatgpt-loopback-cancel");
  });

  it("prepare takes no arguments", () => {
    expect(parseArgs(NoArgs, undefined)).toBeUndefined();
    expect(() => parseArgs(NoArgs, { port: 80 })).toThrow();
  });

  it("await takes a flow token and an authorize URL of at most 2048 characters, nothing else", () => {
    const ok = { flowToken: token, authorizeUrl: "https://auth.openai.com/oauth/authorize?x=1" };
    expect(parseArgs(ChatgptLoopbackAwaitArgs, ok)).toEqual(ok);
    expect(() => parseArgs(ChatgptLoopbackAwaitArgs, { ...ok, extra: 1 })).toThrow("invalid arguments");
    expect(() => parseArgs(ChatgptLoopbackAwaitArgs, { ...ok, flowToken: "short" })).toThrow();
    expect(() => parseArgs(ChatgptLoopbackAwaitArgs, { ...ok, flowToken: `${token}!` })).toThrow();
    expect(() => parseArgs(ChatgptLoopbackAwaitArgs, { ...ok, flowToken: "../".repeat(15) })).toThrow();
    expect(() =>
      parseArgs(ChatgptLoopbackAwaitArgs, { ...ok, authorizeUrl: `https://a.b/${"x".repeat(2048)}` }),
    ).toThrow();
    expect(() => parseArgs(ChatgptLoopbackAwaitArgs, { ...ok, authorizeUrl: "" })).toThrow();
    expect(() => parseArgs(ChatgptLoopbackAwaitArgs, ok.authorizeUrl)).toThrow();
  });

  it("cancel takes a flow token only", () => {
    expect(parseArgs(ChatgptLoopbackCancelArgs, { flowToken: token })).toEqual({ flowToken: token });
    expect(() => parseArgs(ChatgptLoopbackCancelArgs, { flowToken: token, port: 1455 })).toThrow();
    expect(() => parseArgs(ChatgptLoopbackCancelArgs, token)).toThrow();
    expect(() => parseArgs(ChatgptLoopbackCancelArgs, undefined)).toThrow();
  });

  it("the preload forwards only well-typed values on the three channels", async () => {
    let exposed: Record<string, (...a: unknown[]) => Promise<unknown>> | null = null;
    const invoke = vi.fn(async () => undefined);
    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld: (_name: string, api: Record<string, (...a: unknown[]) => Promise<unknown>>) => {
          exposed = api;
        },
      },
      ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
    }));
    vi.resetModules();
    vi.stubGlobal("process", Object.assign(Object.create(process), { isMainFrame: true }));
    try {
      await import("../preload/main");
    } finally {
      vi.unstubAllGlobals();
      vi.doUnmock("electron");
    }
    const api = exposed as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    await api.chatgptLoopbackPrepare?.();
    expect(invoke).toHaveBeenLastCalledWith("ocw:chatgpt-loopback-prepare");
    await api.chatgptLoopbackAwait?.(token, "https://auth.openai.com/x");
    expect(invoke).toHaveBeenLastCalledWith("ocw:chatgpt-loopback-await", {
      flowToken: token,
      authorizeUrl: "https://auth.openai.com/x",
    });
    await api.chatgptLoopbackCancel?.(token);
    expect(invoke).toHaveBeenLastCalledWith("ocw:chatgpt-loopback-cancel", { flowToken: token });
    invoke.mockClear();
    await expect(api.chatgptLoopbackAwait?.({ flowToken: token }, 1)).rejects.toThrow();
    await api.chatgptLoopbackCancel?.(42);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("DaemonStatusPayload.runtimeUpdates (07.11, D-09)", () => {
  const base = { paired: true, connected: true };
  // The daemon's own status().runtimeUpdates, as 07.11-07 sends it (every status field, not only the menu's subset).
  const fromDaemon = {
    localLevel: "notify",
    localLevelSource: "config",
    effectiveLevel: "notify",
    orgLevelReceived: true,
    runtimes: [
      {
        runtime: "claude-code",
        installedVersion: "2.1.307",
        method: "native",
        location: "~/.local/bin",
        canUpdate: true,
        reason: null,
        updateCommand: "claude update",
        channel: "latest",
        latestVersion: "2.1.312",
        advisory: "behind",
        installedCompatibility: "supported",
        candidateCompatibility: "supported",
        state: "pending",
        pendingSince: "2026-10-28T10:00:00.000Z",
        stale: false,
        lastRun: { outcome: "failed", trigger: "automatic", fromVersion: "2.1.300", toVersion: null },
        checkedAt: "2026-10-28T10:00:00.000Z",
      },
    ],
  };

  it("parses the daemon's block, keeping the subset the menu uses", () => {
    const parsed = DaemonStatusPayload.parse({ ...base, runtimeUpdates: fromDaemon });
    expect(parsed.runtimeUpdates).toMatchObject({
      localLevel: "notify",
      localLevelSource: "config",
      effectiveLevel: "notify",
      orgLevelReceived: true,
    });
    expect(parsed.runtimeUpdates?.runtimes?.[0]).toEqual({
      runtime: "claude-code",
      installedVersion: "2.1.307",
      latestVersion: "2.1.312",
      advisory: "behind",
      state: "pending",
      lastRun: { outcome: "failed" },
      reason: null,
    });
  });

  it("an older daemon without it still parses; a block this app cannot read never breaks the status", () => {
    expect(DaemonStatusPayload.parse(base).runtimeUpdates).toBeUndefined();
    for (const odd of ["weird", { localLevel: "sometimes" }, { runtimes: [{ installedVersion: 3 }] }]) {
      const parsed = DaemonStatusPayload.safeParse({ ...base, runtimeUpdates: odd });
      expect(parsed.success).toBe(true);
      expect(parsed.data?.runtimeUpdates).toBeUndefined();
    }
  });

  it("stays in the main process: DesktopStatus (what web content sees) has no runtime updates", () => {
    const report = DaemonStatusPayload.parse({ ...base, runtimeUpdates: fromDaemon });
    const s = deriveStatus({ paused: false, paired: true, daemon: "running", report });
    expect(Object.keys(s)).not.toContain("runtimeUpdates");
  });
});

describe("the desktop app update's daemon shapes and actions (07.13.1, D-07, D-09)", () => {
  const base = { paired: true, connected: true };

  it("status().appUpdate parses the daemon's block and drops one it cannot read", () => {
    expect(
      DaemonStatusPayload.parse({ ...base, appUpdate: { state: "draining", running: 2 } }).appUpdate,
    ).toEqual({
      state: "draining",
      running: 2,
    });
    expect(
      DaemonStatusPayload.parse({ ...base, appUpdate: { state: "idle", running: 0, lastEnd: "timed_out" } })
        .appUpdate,
    ).toEqual({ state: "idle", running: 0, lastEnd: "timed_out" });
    expect(DaemonStatusPayload.parse(base).appUpdate).toBeUndefined();
    // Review CR-01: the hold that is on is named, so a status can be tied to the request that started it.
    const holdId = "0b0d1c2e-3f40-4a51-8b62-7c83d94ea5f6";
    expect(
      DaemonStatusPayload.parse({ ...base, appUpdate: { state: "held", running: 0, holdId } }).appUpdate,
    ).toEqual({ state: "held", running: 0, holdId });
    expect(
      DaemonStatusPayload.parse({ ...base, appUpdate: { state: "held", running: 0, holdId: 7 } }).appUpdate,
    ).toEqual({ state: "held", running: 0 });
    for (const odd of [
      "held",
      { state: "paused", running: 0 },
      { state: "idle", running: -1 },
      { running: 1 },
    ]) {
      const parsed = DaemonStatusPayload.safeParse({ ...base, appUpdate: odd });
      expect(parsed.success).toBe(true);
      expect(parsed.data?.appUpdate).toBeUndefined();
    }
  });

  it("the hold answer is states and counts only, and refuses an unknown state", () => {
    expect(AppUpdateHoldAnswer.parse({ held: true, state: "held", running: 0 })).toEqual({
      held: true,
      state: "held",
      running: 0,
    });
    expect(
      AppUpdateHoldAnswer.parse({ held: false, state: "idle", running: 1, blocked: "runtime_update" })
        .blocked,
    ).toBe("runtime_update");
    const holdId = "0b0d1c2e-3f40-4a51-8b62-7c83d94ea5f6";
    expect(AppUpdateHoldAnswer.parse({ held: true, state: "held", running: 0, holdId }).holdId).toBe(holdId);
    expect(
      AppUpdateHoldAnswer.parse({ held: true, state: "held", running: 0, holdId: 7 }).holdId,
    ).toBeUndefined();
    expect(AppUpdateHoldAnswer.safeParse({ held: false, state: "waiting", running: 1 }).success).toBe(false);
    expect(AppUpdateHoldAnswer.safeParse({ held: true, state: "held" }).success).toBe(false);
    expect(
      AppUpdateHoldAnswer.safeParse({ held: false, state: "idle", running: 0, blocked: "cli" }).success,
    ).toBe(false);
  });

  it("update actions from the onboarding window are a closed list", () => {
    for (const action of ["check", "restart", "cancelWait", "moveToApplications"]) {
      expect(parseArgs(UpdateActionArgs, action)).toBe(action);
    }
    for (const bad of ["openRelease", "install", "", undefined, { action: "restart" }, 1]) {
      expect(() => parseArgs(UpdateActionArgs, bad)).toThrow();
    }
  });
});

it("the quick window can request exactly a chat id and a named size", () => {
  const id = "10000000-bbbb-4ccc-a000-440000000000";
  expect(parseArgs(QuickChatOpenInAppArgs, id)).toBe(id);
  for (const value of [null, {}, "", `${id}/path`, "/agent", "file:///tmp"]) {
    expect(() => parseArgs(QuickChatOpenInAppArgs, value)).toThrow();
    expect(() => parseArgs(QuickChatSizeArgs, value)).toThrow();
  }
  expect(parseArgs(QuickChatSizeArgs, "compact")).toBe("compact");
  expect(parseArgs(QuickChatSizeArgs, "expanded")).toBe("expanded");
});
it("the quick preload has just three frozen calls and rejects bad arguments locally", async () => {
  const invoke = vi.fn().mockResolvedValue(undefined);
  const expose = vi.fn();
  vi.doMock("electron", () => ({ contextBridge: { exposeInMainWorld: expose }, ipcRenderer: { invoke } }));
  try {
    vi.resetModules();
    vi.stubGlobal("process", Object.assign(Object.create(process), { isMainFrame: true }));
    await import("../preload/quick");
    expect(expose.mock.calls.map(([name]) => name)).toEqual(["ocwWorkspace", "ocwQuick"]);
    const [name, bridge] = expose.mock.calls[1] as [
      string,
      {
        openInApp: (id: string) => Promise<void>;
        hide: () => Promise<void>;
        setSize: (s: string) => Promise<void>;
      },
    ];
    expect(name).toBe("ocwQuick");
    expect(Object.isFrozen(bridge)).toBe(true);
    expect(Object.keys(bridge).sort()).toEqual(["hide", "openInApp", "setSize"]);
    await expect(bridge.openInApp("/bad")).rejects.toThrow();
    await expect(bridge.setSize("2000px")).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    await bridge.setSize("expanded");
    await bridge.hide();
    expect(invoke.mock.calls).toEqual([[Channels.quickChatSize, "expanded"], [Channels.quickChatHide]]);
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("electron");
  }
});

it("the main window's workspace bridge forwards connector loopback commands and answers null on refusal", async () => {
  const invoke = vi.fn();
  const expose = vi.fn();
  vi.doMock("electron", () => ({
    contextBridge: { exposeInMainWorld: expose },
    ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
  }));
  try {
    for (const argv of [[], ["--ocw-main-window"]]) {
      expose.mockClear();
      vi.resetModules();
      vi.stubGlobal(
        "process",
        Object.assign(Object.create(process), { isMainFrame: true, argv: [...process.argv, ...argv] }),
      );
      vi.stubGlobal("location", { href: "ocw-app://workspace/login" });
      await import("../preload/workspace");
      const bridge = expose.mock.calls.find(([name]) => name === "ocwWorkspace")?.[1] as {
        connectorLoopback?: (c: unknown) => Promise<unknown>;
      };
      if (!argv.length) {
        expect(bridge.connectorLoopback).toBeUndefined();
        continue;
      }
      invoke.mockResolvedValueOnce({ port: 50000, flowToken: "t".repeat(43) });
      await expect(bridge.connectorLoopback?.({ op: "prepare" })).resolves.toEqual({
        port: 50000,
        flowToken: "t".repeat(43),
      });
      expect(invoke).toHaveBeenLastCalledWith("workspace:connector-loopback", { op: "prepare" });
      invoke.mockRejectedValueOnce(new Error("No handler registered"));
      await expect(bridge.connectorLoopback?.({ op: "prepare" })).resolves.toBeNull();
      const calls = invoke.mock.calls.length;
      await expect(bridge.connectorLoopback?.({ op: "x".repeat(300) })).resolves.toBeNull();
      expect(invoke.mock.calls.length).toBe(calls);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("electron");
  }
});

describe("the title bar bridge (ADR-0162)", () => {
  type Bridge = Record<string, ((...args: unknown[]) => unknown) | undefined>;
  const update = ["appUpdate", "appUpdateAction", "onAppUpdate"];
  const menu = ["setTitleBarTheme", "showAppMenu"];

  async function preload(platform: string, argv: string[], isMainFrame = true) {
    const invoke = vi.fn(async (..._args: unknown[]) => null);
    const on = vi.fn();
    const removeListener = vi.fn();
    const expose = vi.fn();
    vi.doMock("electron", () => ({
      contextBridge: { exposeInMainWorld: expose },
      ipcRenderer: { invoke, on, removeListener },
    }));
    vi.stubGlobal(
      "process",
      Object.create(process, {
        isMainFrame: { value: isMainFrame },
        argv: { value: argv },
        platform: { value: platform },
      }),
    );
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    vi.resetModules();
    await import("../preload/main");
    const api = (expose.mock.calls.find(([name]) => name === "ocwDesktop")?.[1] ?? {}) as Bridge;
    const names = Object.keys(api).filter((key) => [...update, ...menu].includes(key));
    return { api, names: names.sort(), invoke, on, removeListener };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("electron");
  });

  it("only the main window gets it: the update everywhere, the menu on Windows and Linux", async () => {
    const main = ["--ocw-main-window"];
    expect((await preload("darwin", main)).names).toEqual(update);
    for (const platform of ["win32", "linux"])
      expect((await preload(platform, main)).names).toEqual([...update, ...menu].sort());
    expect((await preload("darwin", [])).names).toEqual([]);
    expect((await preload("win32", [...main, "--ocw-detached-window"])).names).toEqual([]);
    expect((await preload("win32", main, false)).names).toEqual([]);
  });

  it("asks, listens and sends one word; main checks the word against its closed list", async () => {
    const m = await preload("darwin", ["--ocw-main-window"]);
    await m.api.appUpdate?.();
    expect(m.invoke).toHaveBeenLastCalledWith(Channels.appUpdate);
    await m.api.appUpdateAction?.("restart");
    expect(m.invoke).toHaveBeenLastCalledWith(Channels.appUpdateAction, "restart");
    await expect(m.api.appUpdateAction?.({ url: "https://evil.test" })).rejects.toThrow(TypeError);
    expect(m.invoke).toHaveBeenCalledTimes(2);

    const seen = vi.fn();
    const stop = m.api.onAppUpdate?.(seen) as () => void;
    const [channel, listener] = m.on.mock.calls.at(-1) as [string, (event: unknown, v: unknown) => void];
    expect(channel).toBe(Channels.appUpdateChanged);
    listener({ sender: "private" }, null);
    expect(seen).toHaveBeenCalledExactlyOnceWith(null);
    stop();
    expect(m.removeListener).toHaveBeenCalledWith(channel, listener);

    for (const action of ["check", "restart", "cancelWait", "postpone", "openRelease", "moveToApplications"])
      expect(parseArgs(TitleBarUpdateActionArgs, action)).toBe(action);
    for (const bad of ["install", "", undefined, { action: "restart" }, "https://evil.test"])
      expect(() => parseArgs(TitleBarUpdateActionArgs, bad)).toThrow();
  });
});

describe("scoped folder APIs (ADR-0072)", () => {
  it("issues only the two typed consent requests in the main top frame and rejects paths in either direction", async () => {
    const { folderBridge } = await import("../preload/folders");
    const result = {
      kind: "saved",
      folderId: "0190d5e2-7c3a-7cc2-9d2e-6a1b2c3d4e5f",
      revision: 1,
      pendingSync: false,
    };
    const invoke = vi.fn(async (..._args: unknown[]): Promise<unknown> => result);
    expect(folderBridge(false, ["--ocw-main-window"], invoke)).toEqual({});
    expect(folderBridge(true, [], invoke)).toEqual({});
    const api = folderBridge(true, ["--ocw-main-window"], invoke);
    if (!("chooseLocalFolder" in api) || !api.chooseLocalFolder || !api.manageLocalFolder)
      throw Error("missing methods");
    await expect(api.chooseLocalFolder({ kind: "choose", alias: "Project files" })).resolves.toEqual(result);
    expect(invoke).toHaveBeenCalledWith(Channels.chooseLocalFolder, {
      kind: "choose",
      alias: "Project files",
    });
    await expect(api.chooseLocalFolder({ kind: "choose", alias: "/private" })).resolves.toMatchObject({
      kind: "refused",
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockResolvedValueOnce({ ...result, path: "/synthetic" });
    await expect(
      api.manageLocalFolder({
        kind: "manage",
        folderId: result.folderId,
        agentId: result.folderId,
        revision: 1,
        grant: null,
      }),
    ).resolves.toMatchObject({ kind: "refused" });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(api).not.toHaveProperty("invoke");
  });
});

it("keeps workspace and native calls out of child frames for every preload", async () => {
  const expose = vi.fn();
  vi.doMock("electron", () => ({
    contextBridge: { exposeInMainWorld: expose },
    ipcRenderer: { invoke: vi.fn() },
  }));
  vi.stubGlobal("process", Object.assign(Object.create(process), { isMainFrame: false }));
  try {
    vi.resetModules();
    await import("../preload/quick");
    await import("../preload/main");
    await import("../preload/workspace");
    expect(expose).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.doUnmock("electron");
  }
});

describe("primary session editor preload", () => {
  const unavailable = { status: "unavailable" };
  const primary = "--ocw-main-window";
  const detached = "--ocw-detached-window";
  const check = {
    actionId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    checkoutGeneration: crypto.randomUUID(),
    editor: "cursor",
    kind: "editorAvailability",
    handle: "h".repeat(168),
  };
  const open = { ...check, kind: "editorOpen" };
  const login = "ocw-app://workspace/login";
  const route = { version: 1, viewer: crypto.randomUUID(), href: `/work-zone/${check.sessionId}` };

  async function preload(argv = [primary]) {
    let api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    let listen: ((event: unknown) => void) | undefined;
    const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ status: "available" }));
    const history = { state: { ...route } };
    const location = { href: login };
    const userActivation = { isActive: false };
    class Button {
      isConnected = true;
      disabled = false;
      dataset = {
        ocwSessionEditor: check.editor,
        ocwSessionId: check.sessionId,
        ocwCheckoutGeneration: check.checkoutGeneration,
        ocwEditorAction: check.actionId,
      };
      closest(selector: string) {
        return selector === "button[data-ocw-editor-action]" ? this : null;
      }
    }
    const click = (changes: Record<string, unknown> = {}) => {
      const event = { isTrusted: true, button: 0, eventPhase: 1, target: new Button(), ...changes };
      listen?.(event);
      return event;
    };
    vi.doMock("electron", () => ({
      contextBridge: {
        exposeInMainWorld(name: string, value: typeof api) {
          if (name === "ocwDesktop") api = value;
        },
      },
      ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() },
    }));
    vi.stubGlobal("process", Object.assign(Object.create(process), { isMainFrame: true, argv }));
    vi.stubGlobal("Element", Button);
    vi.stubGlobal("HTMLButtonElement", Button);
    vi.stubGlobal("navigator", { userActivation });
    vi.stubGlobal("window", {
      history,
      location,
      addEventListener(name: string, callback: typeof listen, capture: boolean) {
        if (name === "click" && capture) listen = callback;
      },
    });
    vi.resetModules();
    await import("../preload/main");
    const call = (...args: unknown[]) => api.sessionEditor?.(...args);
    return { api, invoke, click, call, history, location, userActivation, Button };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("electron");
  });

  it("adds one editor method only to the protected primary top frame", async () => {
    const m = await preload();
    expect(Object.isFrozen(m.api)).toBe(true);
    expect(m.api).toHaveProperty("sessionEditor", expect.any(Function));
    expect(Object.keys(m.api).filter((key) => /editor|invoke|send|launch/i.test(key))).toEqual([
      "sessionEditor",
    ]);
    for (const argv of [[], [detached], [primary, detached]]) {
      const secondary = await preload(argv);
      expect(secondary.api).not.toHaveProperty("sessionEditor");
      secondary.click();
      expect(secondary.invoke).not.toHaveBeenCalled();
    }
  });

  it("separates eligibility from a trusted matching button click and consumes that click once", async () => {
    const m = await preload();
    expect(await m.call(check)).toEqual({ status: "available" });
    expect(m.invoke).toHaveBeenCalledWith(Channels.sessionEditor, {
      input: check,
      route: { viewer: route.viewer, sessionId: check.sessionId },
    });
    expect(await m.call(open)).toEqual(unavailable);
    m.userActivation.isActive = true;
    expect(await m.call(open)).toEqual(unavailable);
    m.click();
    m.invoke.mockResolvedValueOnce({ status: "opened" });
    const reply = m.call(open);
    expect(await m.call(open)).toEqual(unavailable);
    expect(await reply).toEqual({ status: "opened" });
    expect(m.invoke).toHaveBeenLastCalledWith(Channels.sessionEditor, {
      input: open,
      route: { viewer: route.viewer, sessionId: check.sessionId },
    });
    expect(m.invoke).toHaveBeenCalledTimes(2);
  });

  it("ignores synthetic, unrelated, expired, disabled, detached and substituted clicks", async () => {
    const m = await preload();
    m.click();
    expect(await m.call(open)).toEqual(unavailable);
    m.userActivation.isActive = true;
    const disabled = new m.Button();
    disabled.disabled = true;
    const removed = new m.Button();
    removed.isConnected = false;
    for (const extra of [
      { isTrusted: false },
      { button: 2 },
      { target: null },
      { eventPhase: 0 },
      { target: disabled },
      { target: removed },
    ]) {
      m.click();
      m.click(extra);
      expect(await m.call(open)).toEqual(unavailable);
    }
    for (const extra of [
      { editor: "vscode" },
      { checkoutGeneration: crypto.randomUUID() },
      { actionId: crypto.randomUUID() },
      { sessionId: crypto.randomUUID() },
    ]) {
      m.click();
      expect(await m.call({ ...open, ...extra })).toEqual(unavailable);
      expect(await m.call(open)).toEqual(unavailable);
    }
    const other = new m.Button();
    other.dataset.ocwSessionEditor = "vscode";
    m.click({ target: other });
    other.dataset.ocwSessionEditor = "cursor";
    expect(await m.call(open)).toEqual(unavailable);
    expect(m.invoke).not.toHaveBeenCalled();
  });

  it("refuses malformed inputs, alternate origins, non-session routes and changes during an await", async () => {
    const m = await preload();
    for (const extra of [
      { handle: "file:///tmp/invalid" },
      { editor: "other" },
      { actionId: "bad" },
      { kind: "open" },
      { path: "doc" },
      { args: [] },
      { activation: true },
      { proof: {} },
      { route },
      { viewer: route.viewer },
    ])
      expect(await m.call({ ...check, ...extra })).toEqual(unavailable);
    expect(await m.call(check, {})).toEqual(unavailable);
    m.location.href = "https://workspace.example.test/login";
    expect(await m.call(check)).toEqual(unavailable);
    m.location.href = login;
    for (const href of [
      "/work-zone",
      "/projects",
      `/work-zone/${crypto.randomUUID()}`,
      `${route.href}/file`,
      `${route.href}#target`,
    ]) {
      m.history.state.href = href;
      expect(await m.call(check)).toEqual(unavailable);
    }
    expect(m.invoke).not.toHaveBeenCalled();
    m.history.state = { ...route };
    const pending = Promise.withResolvers<unknown>();
    m.invoke.mockReturnValueOnce(pending.promise);
    const reply = m.call(check);
    expect(m.invoke).toHaveBeenCalledOnce();
    m.history.state.viewer = crypto.randomUUID();
    pending.resolve({ status: "available" });
    expect(await reply).toEqual(unavailable);
  });

  it("returns fixed statuses for malformed, private, wrong-purpose and rejected responses", async () => {
    const m = await preload();
    for (const data of [{ status: "opened" }, { status: "available", path: "private" }, {}, null]) {
      m.invoke.mockResolvedValueOnce(data);
      expect(await m.call(check)).toEqual(unavailable);
    }
    m.invoke.mockRejectedValueOnce(new Error("synthetic"));
    expect(await m.call(check)).toEqual(unavailable);
    m.userActivation.isActive = true;
    m.click();
    expect(await m.call(open)).toEqual(unavailable);
    expect(m.invoke).toHaveBeenCalledTimes(6);
  });
});
