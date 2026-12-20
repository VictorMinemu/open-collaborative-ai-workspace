import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandFrame, scratchLocalId, WINDOWS_WRITER_UNAVAILABLE_MESSAGE } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import * as checkout from "./checkout.js";
import * as binding from "./checkout-binding.js";
import { Daemon } from "./daemon.js";
import { FakeRuntime } from "./fake/fake-runtime.js";
import { silentLogger } from "./logger.js";
import * as singleton from "./singleton.js";

// Exercise the command path without a native helper, adapter process or network connection.
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  platform: () => "win32",
}));
afterEach(() => vi.restoreAllMocks());

it.each(["project", "copy", "scratch"])(
  "explains a pending %s start on Windows before allocation",
  async (kind) => {
    const home = await mkdtemp(join(tmpdir(), "ocw-writer-"));
    vi.spyOn(singleton, "reserveInstallation").mockResolvedValue({
      home,
      path: join(home, "control"),
      lost: new AbortController().signal,
      check() {},
      listen: vi.fn(),
      close: vi.fn(),
    });
    const bind = vi.spyOn(binding, "bindCheckout").mockRejectedValue(new Error("checkout_unavailable"));
    const reserve = vi
      .spyOn(checkout, "reserveCheckout")
      .mockRejectedValue(new Error("checkout_unavailable"));
    const runtime = new FakeRuntime(kind === "scratch" ? "codex" : "claude-code", 0);
    const reported = { id: runtime.id, installed: true, loggedIn: kind !== "copy", version: "1.0.0" };
    vi.spyOn(runtime, "detect").mockResolvedValue(reported);
    const start = vi.spyOn(runtime, "start");
    let daemon: Daemon | undefined;
    try {
      daemon = await Daemon.create({
        home,
        env: {
          OCW_RUNTIME_HOST: kind === "scratch" ? "service" : "desktop",
          OCW_PROJECTS_ROOT: join(home, "projects"),
          CODEX_HOME: join(home, "codex"),
        },
        runtimes: [runtime],
        controlSocket: false,
        projects: { gitVersion: async () => null },
        logger: silentLogger,
      });
      const id = randomUUID();
      const localId = kind === "scratch" ? scratchLocalId(id) : id;
      vi.spyOn(daemon.registry, "get").mockReturnValue({
        localId,
        name: "Test project",
        path: join(home, "private"),
        addedAt: new Date().toISOString(),
        gitRemote: null,
        defaultBranch: null,
        ...(kind === "scratch" ? { scratch: { id, device: "1", inode: "2" } } : {}),
      });
      const command: CommandFrame = {
        type: "command",
        kind: "session.start",
        id: randomUUID(),
        sessionId: randomUUID(),
        payload: {
          projectLocalId: localId,
          runtime: runtime.id,
          permissionMode: "plan",
          worktree: kind === "copy",
        },
      };
      const reply = vi.fn();
      await daemon.handleCommand(command, reply);
      expect(reply).toHaveBeenCalledWith({
        type: "ack",
        commandId: command.id,
        ok: false,
        error: WINDOWS_WRITER_UNAVAILABLE_MESSAGE,
      });
      expect(bind).not.toHaveBeenCalled();
      expect(reserve).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(await daemon.status()).toMatchObject({ sessions: [], runtimes: [reported] });
    } finally {
      await daemon?.stop();
      await rm(home, { recursive: true, force: true });
    }
  },
);
