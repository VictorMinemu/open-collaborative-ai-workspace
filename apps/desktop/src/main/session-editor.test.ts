import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { INSTALLED_WORKSPACE_ORIGIN, workspaceViewerKey } from "@ocw/contracts";
import type { IpcMainInvokeEvent, Session, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createSessionEditor } from "./session-editor";
import type {
  createWorkspaceTransport,
  WorkspaceAttachment,
  WorkspaceEditorSource,
} from "./workspace-transport";

vi.mock("electron", () => ({ session: {}, shell: {}, systemPreferences: {} }));

const unavailable = { status: "unavailable" } as const;
const login = `${INSTALLED_WORKSPACE_ORIGIN}/login`;

function fixture(editor: "vscode" | "cursor" = "vscode") {
  const frame = { parent: null, url: login };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: vi.fn(() => false),
    isFocused: vi.fn(() => true),
    getURL: () => frame.url,
  });
  const contents = sender as unknown as WebContents;
  const event = { sender: contents, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const viewer = { organizationId: randomUUID(), userId: randomUUID(), sessionId: randomUUID() };
  const authority = {
    contents,
    source: { control: () => null, instanceId: randomUUID() },
    socketPath: "synthetic.sock",
    owner: {
      organizationId: viewer.organizationId,
      ownerUserId: viewer.userId,
      deviceId: randomUUID(),
      generation: 1,
    },
    current: vi.fn(() => true),
  };
  const source = vi.fn<WorkspaceEditorSource>(() => authority);
  const valid = vi.fn(() => true);
  const scope: WorkspaceAttachment = {
    api: "https://workspace.example.test/api/v1",
    server: "https://workspace.example.test",
    session: {} as Session,
    pending: new Set(),
    viewer,
    valid,
  };
  const attach = vi.fn<() => WorkspaceAttachment | null>(() => scope);
  const selection = {
    sessionId: randomUUID(),
    checkoutGeneration: randomUUID(),
    editor,
    handle: "h".repeat(168),
  };
  const actionId = randomUUID();
  const route = { sessionId: selection.sessionId, viewer: workspaceViewerKey(viewer) };
  const check = { input: { ...selection, actionId, kind: "editorAvailability" }, route };
  const open = { input: { ...selection, actionId, kind: "editorOpen" }, route };
  const active = vi.fn(() => true);
  const launch = vi.fn();
  const claim = vi.fn(async () => "matched");
  const sessionEditor = vi.fn<ReturnType<typeof createWorkspaceTransport>["sessionEditor"]>(
    async (caller, input, owner, signal) => {
      const bound = owner(scope.api, viewer);
      if (!bound?.current() || signal.aborted || caller !== event) return unavailable;
      if (input && typeof input === "object" && "kind" in input && input.kind === "editorAvailability") {
        return { status: "available" };
      }
      expect(input).toEqual({ ...selection, kind: "editorOpen" });
      const receipt = await claim();
      if (signal.aborted || !bound.current() || receipt !== "matched") return unavailable;
      launch(selection);
      return { status: "opened" };
    },
  );
  const handler = createSessionEditor({ win: { webContents: contents }, attach, sessionEditor }, source);
  const invoke = (raw: unknown, caller = event) => handler.run(raw, caller, active);
  const available = async () => {
    expect(await invoke(check)).toEqual({ status: "available" });
    expect(launch).not.toHaveBeenCalled();
  };
  return {
    invoke,
    available,
    check,
    open,
    selection,
    handler,
    launch,
    claim,
    active,
    valid,
    sender,
    frame,
    source,
    authority,
    attach,
    viewer,
    sessionEditor,
    event,
  };
}

describe("primary session editor", () => {
  it.each(["vscode", "cursor"] as const)(
    "validates %s separately, consumes once and never forwards the route or gesture",
    async (editor) => {
      const m = fixture(editor);
      expect(await m.invoke(m.open)).toEqual(unavailable);
      await m.available();
      expect(m.sessionEditor.mock.calls[0]?.[1]).toEqual({ ...m.selection, kind: "editorAvailability" });
      expect(await m.invoke(m.open)).toEqual({ status: "opened" });
      expect(await m.invoke(m.open)).toEqual(unavailable);
      expect(m.launch.mock.calls).toEqual([[m.selection]]);
      expect(m.sessionEditor).toHaveBeenCalledTimes(2);
    },
  );

  it("requires the actual primary, its installed top frame and matching live account and route", async () => {
    const m = fixture();
    const secondary = fixture();
    for (const caller of [
      secondary.event,
      { ...m.event, senderFrame: { url: login, parent: m.frame } },
      { ...m.event, senderFrame: null },
    ])
      expect(await m.invoke(m.check, caller as IpcMainInvokeEvent)).toEqual(unavailable);
    for (const route of [
      undefined,
      { ...m.check.route, viewer: randomUUID() },
      { ...m.check.route, sessionId: randomUUID() },
      { ...m.check.route, url: login },
    ])
      expect(await m.invoke({ ...m.check, route })).toEqual(unavailable);
    m.frame.url = "https://workspace.example.test/login";
    expect(await m.invoke(m.check)).toEqual(unavailable);
    m.frame.url = login;
    m.attach.mockReturnValueOnce(null);
    expect(await m.invoke(m.check)).toEqual(unavailable);
    m.active.mockReturnValueOnce(false);
    expect(await m.invoke(m.check)).toEqual(unavailable);
    m.source.mockReturnValueOnce(null);
    expect(await m.invoke(m.check)).toEqual(unavailable);
    m.authority.owner.ownerUserId = randomUUID();
    expect(await m.invoke(m.check)).toEqual(unavailable);
    expect(m.sessionEditor).not.toHaveBeenCalled();
  });

  it("rejects renderer authority, transport injection, paths, arbitrary handlers and malformed locators", async () => {
    const m = fixture();
    for (const extra of [
      { editor: "other" },
      { editor: "vscode://target" },
      { handle: "invalid" },
      { handle: "/tmp/doc" },
      { actionId: "stale" },
      { checkoutGeneration: undefined },
      { sessionId: "bad" },
      { challenge: {} },
      { operationId: randomUUID() },
      { proof: {} },
      { path: "file.md" },
      { api: "https://example.test" },
      { token: "synthetic" },
      { url: "file://example" },
      { workspaceRequest: {} },
      { cmd: "confirmPromptOrigin" },
      { args: [] },
      { active: true },
    ])
      expect(await m.invoke({ ...m.check, input: { ...m.check.input, ...extra } })).toEqual(unavailable);
    expect(await m.invoke({ ...m.check, source: {} })).toEqual(unavailable);
    expect(m.sessionEditor).not.toHaveBeenCalled();
  });

  it("binds the exact selected handle, checkout, action, owner and editor without reusing stale availability", async () => {
    for (const extra of [
      { editor: "cursor" },
      { handle: "j".repeat(168) },
      { actionId: randomUUID() },
      { checkoutGeneration: randomUUID() },
    ]) {
      const m = fixture();
      await m.available();
      expect(await m.invoke({ ...m.open, input: { ...m.open.input, ...extra } })).toEqual(unavailable);
      expect(m.sessionEditor).toHaveBeenCalledTimes(1);
    }
    const m = fixture();
    await m.available();
    m.authority.current.mockReturnValue(false);
    expect(await m.invoke(m.open)).toEqual(unavailable);
    expect(m.launch).not.toHaveBeenCalled();
  });

  it("requires the primary to retain focus on activation and clears eligibility on navigation", async () => {
    const m = fixture();
    await m.available();
    m.sender.isFocused.mockReturnValueOnce(false);
    expect(await m.invoke(m.open)).toEqual(unavailable);
    expect(await m.invoke(m.open)).toEqual(unavailable);
    await m.available();
    m.sender.emit("did-navigate-in-page", {}, login, true);
    expect(await m.invoke(m.open)).toEqual(unavailable);
    expect(m.launch).not.toHaveBeenCalled();
  });

  it("expires the correlation even when the renderer keeps the action visible", async () => {
    vi.useFakeTimers();
    try {
      const m = fixture();
      await m.available();
      vi.advanceTimersByTime(5 * 60_000);
      expect(await m.invoke(m.open)).toEqual(unavailable);
      expect(m.launch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never dispatches a competing launch during a pending receipt", async () => {
    const m = fixture();
    const next = randomUUID();
    await m.available();
    expect(await m.invoke({ ...m.check, input: { ...m.check.input, actionId: next } })).toEqual({
      status: "available",
    });
    const pending = Promise.withResolvers<string>();
    m.claim.mockReturnValueOnce(pending.promise);
    const first = m.invoke(m.open);
    expect(m.claim).toHaveBeenCalledTimes(1);
    expect(await m.invoke({ ...m.open, input: { ...m.open.input, actionId: next } })).toEqual(unavailable);
    pending.resolve("matched");
    expect(await first).toEqual({ status: "opened" });
    expect(m.launch).toHaveBeenCalledOnce();
  });

  it("aborts navigation, session retirement and destruction while the claim is pending", async () => {
    for (const change of [
      "did-start-navigation",
      "did-navigate-in-page",
      "render-process-gone",
      "destroyed",
      "logout",
    ]) {
      const m = fixture();
      await m.available();
      const pending = Promise.withResolvers<string>();
      m.claim.mockReturnValueOnce(pending.promise);
      const reply = m.invoke(m.open);
      const signal = m.sessionEditor.mock.calls.at(-1)?.[3];
      if (change === "logout") m.handler.retire();
      else m.sender.emit(change, { isMainFrame: true }, login, true);
      expect(signal?.aborted).toBe(true);
      pending.resolve("matched");
      expect(await reply).toEqual(unavailable);
      expect(m.launch).not.toHaveBeenCalled();
    }
  });

  it("rechecks the sender, login and host during a pending decision and refuses a missing or swapped receipt", async () => {
    for (const change of [
      "frame",
      "login",
      "viewer",
      "host",
      "missing",
      "swapped",
      "prompt.origin.receipt",
    ]) {
      const m = fixture();
      await m.available();
      m.claim.mockImplementationOnce(async () => {
        switch (change) {
          case "frame":
            m.sender.mainFrame = { ...m.frame };
            break;
          case "login":
            m.valid.mockReturnValue(false);
            break;
          case "viewer":
            m.active.mockReturnValue(false);
            break;
          case "host":
            m.authority.current.mockReturnValue(false);
            break;
          default:
            return change;
        }
        return "matched";
      });
      expect(await m.invoke(m.open)).toEqual(unavailable);
      expect(m.launch).not.toHaveBeenCalled();
    }
  });

  it("reduces malformed results, an unexpected launch, and native errors to a fixed outcome", async () => {
    const m = fixture();
    m.sessionEditor
      .mockResolvedValueOnce({ status: "opened" })
      .mockResolvedValueOnce(Object.assign({ status: "available" as const }, { path: "/tmp/synthetic" }))
      .mockRejectedValueOnce(new Error("/tmp/synthetic"));
    for (let i = 0; i < 3; i++) expect(await m.invoke(m.check)).toEqual(unavailable);
    expect(await m.invoke(m.open)).toEqual(unavailable);
    expect(m.launch).not.toHaveBeenCalled();
  });
});
