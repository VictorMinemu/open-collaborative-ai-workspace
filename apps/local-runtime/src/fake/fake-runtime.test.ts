import { type KeyObject, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeSessionTitle,
  RuntimeCatalog,
  SESSION_TITLE_MAX_CHARS,
  SESSION_TITLE_MAX_WORDS,
  type SessionBrowserGrant,
  type SessionEvent,
} from "@ocw/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserManager } from "../browser/manager.js";
import { TEST_BROWSER_HINT, testBrowser, testSandbox } from "../browser/test-browser.js";
import { startTestSite } from "../browser/test-site.js";
import {
  type ProtectedDeviceProvider,
  protectedSignerSlots,
  type ServiceKeyState,
} from "../device-key-store.js";
import { enroll } from "../enroll.js";
import { silentLogger } from "../logger.js";
import { RuntimeError } from "../runtime.js";
import { FAKE_THINKING_TEXT, FakeRuntime } from "./fake-runtime.js";

const dirs: string[] = [];
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "ocw-fake-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function until(events: SessionEvent[], pred: (e: SessionEvent) => boolean) {
  for (let i = 0; i < 200; i++) {
    const hit = events.find(pred);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no matching event in ${JSON.stringify(events.map((e) => e.type))}`);
}

describe("FakeRuntime", () => {
  it("asks for approval before writing, then writes and completes", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "README.md"), "# Demo\n");
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 1);
    await rt.start({ sessionId: "s1", cwd, permissionMode: "default" }, (e) => events.push(e));
    await rt.prompt("s1", { promptId: "p1", text: "add notes" });
    const req = await until(events, (e) => e.type === "approval.requested");
    expect(req).toMatchObject({ tool: "Write", paths: ["notes/ocw-change-1.md"] });
    if (req.type !== "approval.requested") throw new Error("unreachable");
    expect(rt.resolveApproval("s1", req.approvalId, "once")).toBe(true);
    await until(events, (e) => e.type === "prompt.completed");
    expect(readFileSync(join(cwd, "notes/ocw-change-1.md"), "utf8")).toContain("add notes");
    expect(events.some((e) => e.type === "assistant.delta")).toBe(true);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
  });

  it("plan mode never writes; interrupt completes the turn as interrupted", async () => {
    const cwd = tmp();
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("codex", 1);
    await rt.start({ sessionId: "s2", cwd, permissionMode: "plan" }, (e) => events.push(e));
    await rt.prompt("s2", { promptId: "p1", text: "plan it" });
    await until(events, (e) => e.type === "prompt.completed");
    expect(existsSync(join(cwd, "notes"))).toBe(false);

    const rt2 = new FakeRuntime("claude-code", 50);
    const ev2: SessionEvent[] = [];
    await rt2.start({ sessionId: "s3", cwd, permissionMode: "default" }, (e) => ev2.push(e));
    await rt2.prompt("s3", { promptId: "p2", text: "long" });
    await rt2.interrupt("s3");
    const done = await until(ev2, (e) => e.type === "prompt.completed");
    expect(done).toMatchObject({ interrupted: true });
  });

  it("OCW_RUNTIME_FAKE_ECHO=1 repeats the whole prompt in the answer (renderer e2e); off by default", async () => {
    const prompt = "Show the snippet\n\n```ts\nconst a = 1;\n```";
    const answerOf = async (echo: boolean) => {
      const prev = process.env.OCW_RUNTIME_FAKE_ECHO;
      if (echo) process.env.OCW_RUNTIME_FAKE_ECHO = "1";
      else delete process.env.OCW_RUNTIME_FAKE_ECHO;
      try {
        const events: SessionEvent[] = [];
        const rt = new FakeRuntime("claude-code", 1);
        await rt.start({ sessionId: "e1", cwd: tmp(), permissionMode: "plan" }, (e) => events.push(e));
        await rt.prompt("e1", { promptId: "p1", text: prompt });
        await until(events, (e) => e.type === "prompt.completed");
        return events
          .filter((e) => e.type === "assistant.message")
          .map((e) => (e.type === "assistant.message" ? e.text : ""))
          .join("\n");
      } finally {
        if (prev === undefined) delete process.env.OCW_RUNTIME_FAKE_ECHO;
        else process.env.OCW_RUNTIME_FAKE_ECHO = prev;
      }
    };
    expect(await answerOf(true)).toContain("```ts\nconst a = 1;\n```");
    expect(await answerOf(false)).not.toContain("```");
  });

  it("OCW_RUNTIME_FAKE_HOLD_FILE holds the turn in running before its approval until the file exists (e2e)", async () => {
    const cwd = tmp();
    const hold = join(tmp(), "release");
    const prev = process.env.OCW_RUNTIME_FAKE_HOLD_FILE;
    process.env.OCW_RUNTIME_FAKE_HOLD_FILE = hold;
    try {
      const events: SessionEvent[] = [];
      const rt = new FakeRuntime("claude-code", 1);
      await rt.start({ sessionId: "h1", cwd, permissionMode: "default" }, (e) => events.push(e));
      await rt.prompt("h1", { promptId: "p1", text: "add notes" });
      await until(events, (e) => e.type === "tool.completed");
      // Far longer than the whole turn takes at 1 ms: still running, no approval asked.
      await new Promise((r) => setTimeout(r, 300));
      expect(events.some((e) => e.type === "approval.requested")).toBe(false);
      expect(events.filter((e) => e.type === "session.state").at(-1)).toEqual({
        type: "session.state",
        status: "running",
      });
      writeFileSync(hold, "");
      const req = await until(events, (e) => e.type === "approval.requested");
      if (req.type !== "approval.requested") throw new Error("unreachable");
      rt.resolveApproval("h1", req.approvalId, "once");
      await until(events, (e) => e.type === "prompt.completed");
      // Once released, later turns are not held.
      await rt.prompt("h1", { promptId: "p2", text: "again" });
      await until(events, (e) => e.type === "approval.requested" && e.approvalId !== req.approvalId);
    } finally {
      if (prev === undefined) delete process.env.OCW_RUNTIME_FAKE_HOLD_FILE;
      else process.env.OCW_RUNTIME_FAKE_HOLD_FILE = prev;
    }
  });

  it("replay barriers preserve one answer past the detail window and interrupt the next prefix", async () => {
    const dir = tmp();
    const previous = process.env.OCW_RUNTIME_FAKE_REPLAY_DIR;
    const events: SessionEvent[] = [];
    process.env.OCW_RUNTIME_FAKE_REPLAY_DIR = dir;
    let runtime: FakeRuntime;
    try {
      runtime = new FakeRuntime("claude-code", 1);
    } finally {
      if (previous === undefined) delete process.env.OCW_RUNTIME_FAKE_REPLAY_DIR;
      else process.env.OCW_RUNTIME_FAKE_REPLAY_DIR = previous;
    }
    const release = (file: string) => writeFileSync(join(dir, file), "");
    const answer = () => events.filter((e) => e.type === "assistant.delta" || e.type === "assistant.message");
    await runtime.start({ sessionId: "replay", cwd: tmp(), permissionMode: "plan" }, (e) => events.push(e));
    try {
      await runtime.prompt("replay", { promptId: "one", text: "complete-1" });
      const prefix = { type: "assistant.delta", messageId: "one-replay", text: "Café 🪷" };
      await until(events, (e) => e.type === "assistant.delta");
      expect(answer()).toEqual([prefix]);
      const initialSettings = events.filter((e) => e.type === "session.settings");
      release("window-1");
      release("advance-1");
      await until(events, (e) => e.type === "assistant.delta" && e.text === " is ready.");
      expect(events.filter((e) => e.type === "session.settings")).toEqual(initialSettings);
      expect(events.filter((e) => e.type === "runtime.raw" && e.rawType === "fixture.tick")).toHaveLength(
        1501,
      );
      expect(answer()).toEqual([prefix, { ...prefix, text: " is ready." }]);
      release("complete-1");
      await until(events, (e) => e.type === "prompt.completed" && e.promptId === "one");
      expect(answer()).toHaveLength(3);
      expect(answer().at(-1)).toEqual({ ...prefix, type: "assistant.message", text: "Café 🪷 is ready." });
      await runtime.prompt("replay", { promptId: "two", text: "second" });
      await until(events, (e) => e.type === "assistant.delta" && e.messageId === "two-replay");
      await runtime.interrupt("replay");
      expect(await until(events, (e) => e.type === "prompt.completed" && e.promptId === "two")).toMatchObject(
        { interrupted: true },
      );
      expect(answer()).toHaveLength(4);
      expect(answer().at(-1)).toEqual({ ...prefix, messageId: "two-replay" });
      expect(events.filter((e) => e.type === "prompt.started")).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain(dir);
    } finally {
      await runtime.interrupt("replay");
    }
  });

  it("an interrupt ends a held turn without waiting for the file", async () => {
    const prev = process.env.OCW_RUNTIME_FAKE_HOLD_FILE;
    process.env.OCW_RUNTIME_FAKE_HOLD_FILE = join(tmp(), "never");
    try {
      const events: SessionEvent[] = [];
      const rt = new FakeRuntime("claude-code", 1);
      await rt.start({ sessionId: "h2", cwd: tmp(), permissionMode: "default" }, (e) => events.push(e));
      await rt.prompt("h2", { promptId: "p1", text: "add notes" });
      await until(events, (e) => e.type === "tool.completed");
      await rt.interrupt("h2");
      const done = await until(events, (e) => e.type === "prompt.completed");
      expect(done).toMatchObject({ interrupted: true });
      expect(events.some((e) => e.type === "approval.requested")).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.OCW_RUNTIME_FAKE_HOLD_FILE;
      else process.env.OCW_RUNTIME_FAKE_HOLD_FILE = prev;
    }
  });
});

describe("FakeRuntime settings (03.2-01, D-07, D-14)", () => {
  it("reports a valid catalog per runtime id", async () => {
    for (const id of ["claude-code", "codex"] as const) {
      const catalog = RuntimeCatalog.parse(await new FakeRuntime(id, 1).catalog());
      expect(catalog.runtime).toBe(id);
      expect(catalog.models.filter((m) => m.isDefault)).toHaveLength(1);
      expect(catalog.permissionModes).toEqual(
        expect.arrayContaining(["default", "acceptEdits", "plan", "auto"]),
      );
      expect(catalog.permissionModes).not.toContain("fullAccess");
    }
    const claude = await new FakeRuntime("claude-code", 1).catalog();
    expect(claude.models.map((m) => m.id)).toEqual(["opus", "sonnet", "fable", "haiku", "claude-opus-4-6"]);
  });

  it("start reports the effective settings", async () => {
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 1);
    await rt.start({ sessionId: "c0", cwd: tmp(), permissionMode: "default", model: "sonnet" }, (e) =>
      events.push(e),
    );
    expect(events.find((e) => e.type === "session.settings")).toMatchObject({
      model: "sonnet",
      permissionMode: "default",
    });
  });

  it("configure while idle applies at once and reports session.settings", async () => {
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 1);
    await rt.start({ sessionId: "c1", cwd: tmp(), permissionMode: "default" }, (e) => events.push(e));
    events.length = 0;
    await rt.configure("c1", { model: "sonnet" });
    expect(events).toEqual([expect.objectContaining({ type: "session.settings", model: "sonnet" })]);
  });

  it("configure while a turn runs is held until the next turn starts, then reported before it", async () => {
    const cwd = tmp();
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 20);
    await rt.start({ sessionId: "c2", cwd, permissionMode: "plan" }, (e) => events.push(e));
    await rt.prompt("c2", { promptId: "p1", text: "first" });
    await until(events, (e) => e.type === "prompt.started");
    await rt.configure("c2", { model: "fable" });
    expect(events.some((e) => e.type === "session.settings" && e.model === "fable")).toBe(false);
    await rt.prompt("c2", { promptId: "p2", text: "second" });
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
    const settingsAt = events.findIndex((e) => e.type === "session.settings" && e.model === "fable");
    const secondAt = events.findIndex((e) => e.type === "prompt.started" && e.promptId === "p2");
    const firstDone = events.findIndex((e) => e.type === "prompt.completed" && e.promptId === "p1");
    expect(settingsAt).toBeGreaterThan(firstDone);
    expect(settingsAt).toBeLessThan(secondAt);
    const said = events
      .filter((e) => e.type === "assistant.message")
      .map((e) => (e as { text: string }).text);
    expect(said.at(-1)).toContain("Model: fable");
  });

  it("refuses a mode outside its capabilities", async () => {
    const rt = new FakeRuntime("codex", 1);
    await rt.start({ sessionId: "c3", cwd: tmp(), permissionMode: "default" }, () => undefined);
    await expect(rt.configure("c3", { permissionMode: "fullAccess" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
    await expect(rt.configure("c3", { permissionMode: "fullAccess" })).rejects.toBeInstanceOf(RuntimeError);
  });

  it("the turn's permissionMode lowers the session mode for that turn (P-07)", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "README.md"), "# Demo\n");
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 1);
    await rt.start({ sessionId: "c4", cwd, permissionMode: "acceptEdits" }, (e) => events.push(e));
    await rt.prompt("c4", { promptId: "p1", text: "plan only", permissionMode: "plan" });
    await until(events, (e) => e.type === "prompt.completed");
    expect(existsSync(join(cwd, "notes"))).toBe(false);
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
  });
});

describe("FakeRuntime images (06.1-03, P-10)", () => {
  const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

  async function reply(
    rt: FakeRuntime,
    prompt: Parameters<FakeRuntime["prompt"]>[1],
    mode: "plan" | "acceptEdits",
  ) {
    const cwd = tmp();
    writeFileSync(join(cwd, "README.md"), "# Demo\n");
    const events: SessionEvent[] = [];
    await rt.start({ sessionId: prompt.promptId, cwd, permissionMode: mode }, (e) => events.push(e));
    await rt.prompt(prompt.promptId, prompt);
    await until(events, (e) => e.type === "prompt.completed");
    return events.flatMap((e) => (e.type === "assistant.message" ? [e.text] : [])).at(-1) ?? "";
  }

  it("says it can take images", () => {
    expect(new FakeRuntime("claude-code", 1).capabilities.supportsImages).toBe(true);
    expect(new FakeRuntime("codex", 1).capabilities.supportsImages).toBe(true);
  });

  it("the turn footer lists the image count and media types in order, after the Mode: line", async () => {
    const rt = new FakeRuntime("codex", 1);
    const images = [
      { mediaType: "image/jpeg" as const, dataBase64: PNG },
      { mediaType: "image/png" as const, dataBase64: PNG },
      { mediaType: "image/gif" as const, dataBase64: PNG },
    ];
    for (const mode of ["plan", "acceptEdits"] as const) {
      const text = await reply(rt, { promptId: `img-${mode}`, text: "look", images }, mode);
      expect(text.trimEnd()).toMatch(/\nMode: [a-zA-Z]+\nImages: 3 \(image\/jpeg, image\/png, image\/gif\)$/);
      expect(text).not.toContain(PNG);
    }
  });

  it("a prompt without images has no Images: line", async () => {
    const rt = new FakeRuntime("claude-code", 1);
    expect(await reply(rt, { promptId: "noimg", text: "look", images: [] }, "plan")).not.toContain("Images:");
    expect(await reply(rt, { promptId: "noimg2", text: "look" }, "plan")).not.toContain("Images:");
  });
});

describe("FakeRuntime Full access (ADR-0012, D-01)", () => {
  it("offers fullAccess only while the device gate allows it", async () => {
    let allowed = false;
    const rt = new FakeRuntime("claude-code", 1, { allowFullAccess: () => allowed });
    expect(rt.capabilities.supportsPermissionModes).not.toContain("fullAccess");
    expect((await rt.catalog()).permissionModes).not.toContain("fullAccess");
    allowed = true;
    expect(rt.capabilities.supportsPermissionModes).toContain("fullAccess");
    expect((await rt.catalog()).permissionModes).toContain("fullAccess");
  });

  it("a fullAccess turn writes its file without any approval.requested and reports the mode", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "README.md"), "# Demo\n");
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 1, { allowFullAccess: () => true });
    await rt.start({ sessionId: "fa1", cwd, permissionMode: "fullAccess" }, (e) => events.push(e));
    expect(events.find((e) => e.type === "session.settings")).toMatchObject({ permissionMode: "fullAccess" });
    await rt.prompt("fa1", { promptId: "p1", text: "ship it", permissionMode: "fullAccess" });
    await until(events, (e) => e.type === "prompt.completed");
    expect(readFileSync(join(cwd, "notes/ocw-change-1.md"), "utf8")).toContain("ship it");
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
    const said = events
      .filter((e) => e.type === "assistant.message")
      .map((e) => (e as { text: string }).text);
    expect(said.at(-1)).toContain("Mode: fullAccess");
  });

  it("allowFullAccess false: start and configure refuse fullAccess", async () => {
    const rt = new FakeRuntime("codex", 1, { allowFullAccess: () => false });
    await expect(
      rt.start({ sessionId: "fa2", cwd: tmp(), permissionMode: "fullAccess" }, () => undefined),
    ).rejects.toMatchObject({ code: "permission_mode_rejected" });
    await rt.start({ sessionId: "fa3", cwd: tmp(), permissionMode: "acceptEdits" }, () => undefined);
    await expect(rt.configure("fa3", { permissionMode: "fullAccess" })).rejects.toMatchObject({
      code: "settings_rejected",
    });
  });

  it("a fullAccess turn after the gate closed fails instead of running unprompted", async () => {
    const cwd = tmp();
    let allowed = true;
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 1, { allowFullAccess: () => allowed });
    await rt.start({ sessionId: "fa4", cwd, permissionMode: "fullAccess" }, (e) => events.push(e));
    allowed = false;
    await rt.prompt("fa4", { promptId: "p1", text: "go" });
    const done = await until(events, (e) => e.type === "prompt.completed");
    expect(done).toMatchObject({ isError: true });
    expect(existsSync(join(cwd, "notes"))).toBe(false);
  });
});

describe("FakeRuntime pool accounts (07.18 D-08 test seam)", () => {
  const account = (label: string, ref = label) => ({
    kind: "token" as const,
    ref,
    label,
    oauthToken: ["sk", "ant", "oat01", "fakeAAAAAAAAAAAAAAAAAAAAAAAA"].join("-"),
  });
  const answers = (events: SessionEvent[]) =>
    events
      .filter((e) => e.type === "assistant.message")
      .map((e) => (e.type === "assistant.message" ? e.text : ""))
      .join("\n");

  it("names the account in its answer; without one the answer is unchanged", async () => {
    const cwd = tmp();
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 1);
    expect(rt.capabilities.supportsAccounts).toEqual(["token", "device_slot", "proxy"]);
    await rt.start({ sessionId: "s1", cwd, permissionMode: "plan", account: account("B") }, (e) =>
      events.push(e),
    );
    await rt.prompt("s1", { promptId: "p1", text: "plan it" });
    await until(events, (e) => e.type === "prompt.completed");
    expect(answers(events)).toContain("(account: B)");

    await rt.useAccount("s1", account("C"));
    await rt.prompt("s1", { promptId: "p2", text: "again" });
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
    expect(answers(events)).toContain("(account: C)");

    const plain: SessionEvent[] = [];
    await rt.start({ sessionId: "s2", cwd, permissionMode: "plan" }, (e) => plain.push(e));
    await rt.prompt("s2", { promptId: "p1", text: "plan it" });
    await until(plain, (e) => e.type === "prompt.completed");
    expect(answers(plain)).not.toContain("(account:");
  });

  it("OCW_RUNTIME_FAKE_LIMIT_PREFIX limits every turn of a matching account, before the turn ends", async () => {
    const prev = process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX;
    process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX = "limited-";
    try {
      const cwd = tmp();
      const log: string[] = [];
      const events: SessionEvent[] = [];
      const signals: unknown[] = [];
      const rt = new FakeRuntime("claude-code", 1);
      await rt.start(
        {
          sessionId: "s1",
          cwd,
          permissionMode: "plan",
          account: account("limited-a"),
          onAccountSignal: (sig) => {
            signals.push(sig);
            log.push(`signal:${sig.kind}`);
          },
        },
        (e) => {
          events.push(e);
          log.push(e.type);
        },
      );
      const before = Date.now();
      await rt.prompt("s1", { promptId: "p1", text: "go" });
      const done = await until(events, (e) => e.type === "prompt.completed");
      expect(done).toMatchObject({ promptId: "p1", isError: true });
      expect(events).toContainEqual({ type: "session.error", message: "You've hit your session limit" });
      expect(signals).toEqual([
        { kind: "limited", promptId: "p1", reason: "five_hour", resetsAt: expect.any(String) },
      ]);
      const reset = Date.parse((signals[0] as { resetsAt: string }).resetsAt);
      expect(reset - before).toBeGreaterThanOrEqual(15 * 60_000 - 1000);
      expect(reset - before).toBeLessThanOrEqual(15 * 60_000 + 5000);
      expect(log.indexOf("signal:limited")).toBeLessThan(log.indexOf("prompt.completed"));

      // Another account runs normally.
      await rt.useAccount("s1", account("ok-b"));
      await rt.prompt("s1", { promptId: "p2", text: "go" });
      const second = await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
      expect(second).not.toHaveProperty("isError");
      expect(signals).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX;
      else process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX = prev;
    }
  });

  // 07.18.1 (D-09): the proxy owns limits for a proxied session, so the fake never reports one there.
  it("runs a proxy account, names it, and never reports a limit for it", async () => {
    const prev = process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX;
    process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX = "limited-";
    try {
      const cwd = tmp();
      const events: SessionEvent[] = [];
      const signals: unknown[] = [];
      const rt = new FakeRuntime("claude-code", 1);
      expect(rt.capabilities.supportsAccounts).toContain("proxy");
      const proxy = (label: string) => ({
        kind: "proxy" as const,
        ref: label,
        label,
        provider: "claude" as const,
        token: ["eyJhbGciOiJFZERTQSJ9", "eyJ0eXAiOiJtb2RlbF9wcm94eSJ9", "c2ln"].join("."),
        expiresAt: new Date(Date.now() + 12 * 3_600_000).toISOString(),
        baseUrl: "https://ocw.example.com/api/v1/model-proxy/anthropic",
      });
      await rt.start(
        {
          sessionId: "s1",
          cwd,
          permissionMode: "plan",
          account: proxy("limited-p"),
          onAccountSignal: (sig) => signals.push(sig),
        },
        (e) => events.push(e),
      );
      await rt.prompt("s1", { promptId: "p1", text: "go" });
      const done = await until(events, (e) => e.type === "prompt.completed");
      expect(done).not.toHaveProperty("isError");
      expect(answers(events)).toContain("(account: limited-p)");
      expect(signals).toEqual([]);

      // A token account with the prefix still reports its limit (07.18 unchanged).
      await rt.useAccount("s1", account("limited-t"));
      await rt.prompt("s1", { promptId: "p2", text: "go" });
      await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
      expect(signals).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX;
      else process.env.OCW_RUNTIME_FAKE_LIMIT_PREFIX = prev;
    }
  });
});

describe("enroll", () => {
  function terminal() {
    const home = tmp();
    const origin = "http://localhost:4301";
    const context = {
      manager: "none" as const,
      uid: 1234,
      account: "fixture",
      clientId: "ocw-runtime",
      origin,
      reference: randomUUID(),
    };
    let state: ServiceKeyState | null = null;
    const slots = new Map<string, KeyObject>();
    const provider: ProtectedDeviceProvider = {
      ...protectedSignerSlots((_scope, id) => ({
        async load() {
          const key = slots.get(id);
          if (!key) throw new Error("No protected candidate");
          return key;
        },
        async save(key) {
          slots.set(id, key);
        },
      })),
      async attest() {
        return {
          manager: "none",
          uid: 1234,
          account: "fixture",
          kind: "restricted-signer",
          isolation: "restricted-helper",
        };
      },
      authorize: (_scope, id) => slots.has(id),
      async read() {
        return structuredClone(state);
      },
      async replace(_scope, revision, next) {
        if (revision !== (state?.revision ?? null)) return false;
        state = structuredClone(next);
        return true;
      },
    };
    const output: string[] = [];
    const options = {
      home,
      serverUrl: origin,
      code: "ZYXW-1234",
      name: "laptop",
      authority: { context, provider },
      sleep: async () => {},
      warn: (line: string) => output.push(line),
      out: (line: string) => output.push(line),
    };
    return { options, output, state: () => structuredClone(state) };
  }
  it("routes typed entry through protected review, reopens a pending key and publishes only public references", async () => {
    const { options, output, state } = terminal();
    const bootstrap = `ocwb_${randomBytes(32).toString("base64url")}`;
    const deviceCode = randomBytes(32).toString("base64url");
    const deviceId = randomUUID(),
      organizationId = randomUUID(),
      approvalId = randomUUID(),
      challengeId = randomUUID();
    const sensitive = [options.code, bootstrap, deviceCode];
    let safe = true;
    const seen: string[] = [];
    const fetchFn: typeof fetch = async (url, init) => {
      const endpoint = new URL(String(url));
      const path = endpoint.pathname.slice("/api/v1/devices/".length);
      seen.push(path);
      safe =
        safe &&
        endpoint.origin === options.serverUrl &&
        !endpoint.search &&
        endpoint.pathname === `/api/v1/devices/${path}` &&
        init?.method === "POST" &&
        init.redirect === "error" &&
        !!state()?.pending;
      if (path === "enroll") {
        const request = JSON.parse(String(init?.body));
        if (typeof request.public_key !== "string") throw new Error("Missing candidate");
        sensitive.push(request.public_key);
        safe =
          safe &&
          request.intent === "new" &&
          request.name === "laptop" &&
          request.code === options.code &&
          new Headers(init?.headers).get("content-type") === "application/json";
        return Response.json({
          device_code: deviceCode,
          user_code: "ABCD-EFGH",
          verification_uri: `${options.serverUrl}/settings/devices?add=server`,
          expires_in: 600,
        });
      }
      safe = safe && !String(init?.body).includes(options.code);
      if (path === "pairings/token")
        return Response.json({
          access_token: bootstrap,
          token_type: "Bearer",
          device_id: deviceId,
          expires_in: 60,
          challenge: {
            version: 1,
            algorithm: "Ed25519",
            audience: "ocw-device",
            purpose: "new",
            origin: options.serverUrl,
            clientId: options.authority.context.clientId,
            organizationId,
            ownerUserId: randomUUID(),
            generation: 1,
            approvalId,
            enrollmentId: approvalId,
            challengeId,
            nonce: randomBytes(32).toString("base64url"),
            expiresAt: Date.now() + 60000,
            fingerprint: state()?.pending?.fingerprint,
          },
        });
      if (path !== "pairings/complete") throw new Error("Unexpected route");
      const body = JSON.parse(String(init?.body));
      sensitive.push(body.proof.signature);
      safe = safe && body.challengeId === challengeId && state()?.pending?.recovery?.deviceId === deviceId;
      return Response.json({ deviceId, organizationId, generation: 1, recoveryId: approvalId });
    };
    const result = await enroll({ ...options, fetchFn });
    const config = join(options.home, "runtime.json");
    const raw = readFileSync(config, "utf8");
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual([
      "deviceId",
      "deviceKeyRef",
      "deviceName",
      "organizationId",
      "serverUrl",
      "webUrl",
    ]);
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(
      JSON.parse(raw).deviceKeyRef === options.authority.context.reference &&
        state()?.active?.recovery.deviceId === deviceId,
    ).toBe(true);
    expect(seen).toEqual(["enroll", "pairings/token", "pairings/complete"]);
    expect(state()?.pending).toBeUndefined();
    expect(JSON.parse(raw)).not.toHaveProperty("deviceTokenPath");
    expect(JSON.parse(raw)).not.toHaveProperty("deviceToken");
    expect(safe).toBe(true);
    expect(sensitive.some((value) => JSON.stringify([output, result, raw]).includes(value))).toBe(false);
    expect(existsSync(join(options.home, "device-token"))).toBe(false);
  });
  it("refuses a legacy-only answer and never falls back or prints credentials", async () => {
    const { options, output, state } = terminal();
    let calls = 0;
    const deviceToken = `ocwd_${randomBytes(32).toString("base64url")}`;
    const fetchFn: typeof fetch = async () => {
      calls++;
      return Response.json({ deviceId: randomUUID(), organizationId: randomUUID(), deviceToken });
    };
    const error = await enroll({ ...options, fetchFn }).then(
      () => "unexpected",
      (err) => String(err.message),
    );
    expect(error).toMatch(/upgrade/i);
    expect(calls).toBe(1);
    const diagnostic = JSON.stringify([output, error]);
    expect(diagnostic.includes(deviceToken) || diagnostic.includes(options.code)).toBe(false);
    expect(state()?.active).toBeUndefined();
    expect(
      existsSync(join(options.home, "device-token")) || existsSync(join(options.home, "runtime.json")),
    ).toBe(false);
  });
});

describe("FakeRuntime titles (03.2-12)", () => {
  it("generateTitle is deterministic and returns a raw answer the daemon must normalize", async () => {
    const rt = new FakeRuntime("claude-code", 1);
    const req = (prompt: string) => ({ prompt, model: "haiku", signal: new AbortController().signal });
    const en = "Please fix the login redirect bug on the settings page when the session expires";
    expect(await rt.generateTitle(req(en))).toBe('"Fix login redirect bug settings."');
    expect(await rt.generateTitle(req(en))).toBe('"Fix login redirect bug settings."');
    // Five words would be 34 characters: cut on a word boundary within 32.
    expect(
      await rt.generateTitle(req("Por favor arregla el error de inicio de sesión en la página de ajustes")),
    ).toBe('"Arregla error inicio sesión."');
    expect(await rt.generateTitle(req("Add a dark mode toggle to the account settings page"))).toBe(
      '"Add dark mode toggle account."',
    );
  });

  it("generateTitle follows the title shape: 2-5 words, at most 32 characters, valid once normalized", async () => {
    const rt = new FakeRuntime("codex", 1);
    for (const prompt of [
      "Please fix the login redirect bug on the settings page when the session expires",
      "Investigate why the nightly export job sometimes writes duplicate rows into the analytics warehouse",
      "Refactor the authentication middleware configuration loader",
    ]) {
      const raw = await rt.generateTitle({
        prompt,
        model: "gpt-6-luna",
        signal: new AbortController().signal,
      });
      const text = raw.slice(1, -2); // drop the chatty quotes and period
      expect(text.length, prompt).toBeLessThanOrEqual(SESSION_TITLE_MAX_CHARS);
      expect(text.split(" ").length, prompt).toBeLessThanOrEqual(SESSION_TITLE_MAX_WORDS);
      expect(normalizeSessionTitle(raw), prompt).toBe(text);
    }
  });

  it("generateTitle is abortable", async () => {
    const rt = new FakeRuntime("codex", 200);
    const ac = new AbortController();
    const pending = rt.generateTitle({ prompt: "Fix the login", model: "gpt-6-luna", signal: ac.signal });
    ac.abort();
    await expect(pending).rejects.toThrow(/aborted/i);
  });

  it("the codex fake catalog lists gpt-6-luna", async () => {
    const codex = await new FakeRuntime("codex", 1).catalog();
    const luna = codex.models.find((m) => m.id === "gpt-6-luna");
    expect(luna).toMatchObject({ displayName: "GPT-6-Luna", defaultEffort: "medium", legacy: false });
    expect(luna!.efforts.map((e) => e.value)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });
});

describe("FakeRuntime retire idle and resume (07.11 D-03a)", () => {
  it("counts turns in flight, retires only idle sessions and wakes one on its next prompt", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "README.md"), "# Demo\n");
    const idle: SessionEvent[] = [];
    const busy: SessionEvent[] = [];
    const rt = new FakeRuntime("claude-code", 1);
    await rt.start({ sessionId: "a", cwd, permissionMode: "plan" }, (e) => idle.push(e));
    await rt.start({ sessionId: "b", cwd, permissionMode: "default" }, (e) => busy.push(e));
    expect(rt.activeTurns()).toBe(0);
    await rt.prompt("b", { promptId: "b1", text: "write it" });
    const req = await until(busy, (e) => e.type === "approval.requested");
    if (req.type !== "approval.requested") throw new Error("unreachable");

    expect(rt.activeTurns()).toBe(1);
    const before = idle.length;
    await expect(rt.retireIdle()).resolves.toBe(1);
    await expect(rt.retireIdle()).resolves.toBe(0);
    expect(idle.slice(before)).toEqual([]);
    expect(rt.wakeUps).toBe(0);

    await rt.prompt("a", { promptId: "a1", text: "plan it" });
    expect(rt.wakeUps).toBe(1);
    await until(idle, (e) => e.type === "prompt.completed");
    expect(rt.resolveApproval("b", req.approvalId, "once")).toBe(true);
    await until(busy, (e) => e.type === "prompt.completed");
    expect(rt.activeTurns()).toBe(0);
    await expect(rt.retireIdle()).resolves.toBe(2);
    await rt.configure("b", { effort: "high" });
    expect(rt.wakeUps).toBe(2);
  });
});

describe("FakeRuntime fake-CLI version (07.11, OCW_RUNTIME_FAKE_CLI=1)", () => {
  const saved = { path: process.env.PATH, flag: process.env.OCW_RUNTIME_FAKE_CLI };
  afterEach(() => {
    process.env.PATH = saved.path;
    if (saved.flag === undefined) delete process.env.OCW_RUNTIME_FAKE_CLI;
    else process.env.OCW_RUNTIME_FAKE_CLI = saved.flag;
  });
  /** A two-line executable Node script standing in for the CLI. */
  const cli = (dir: string, name: string, body: string) =>
    writeFileSync(join(dir, name), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });

  it("reports the version of the fake claude / codex found on PATH in detect() and catalog()", async () => {
    const dir = tmp();
    cli(dir, "claude", 'console.log("2.1.290 (Claude Code)")');
    cli(dir, "codex", 'console.log("codex-cli 0.165.0")');
    process.env.PATH = dir;
    process.env.OCW_RUNTIME_FAKE_CLI = "1";
    const claude = new FakeRuntime("claude-code", 1);
    expect(await claude.detect()).toMatchObject({ id: "claude-code", installed: true, version: "2.1.290" });
    expect((await claude.catalog()).runtimeVersion).toBe("2.1.290");
    const codex = new FakeRuntime("codex", 1);
    expect((await codex.detect()).version).toBe("0.165.0");
    expect((await codex.catalog()).runtimeVersion).toBe("0.165.0");
    // The version follows the CLI: an "update" of the fake is visible on the next call.
    cli(dir, "claude", 'console.log("2.1.291 (Claude Code)")');
    expect((await claude.detect()).version).toBe("2.1.291");
  });

  it("without the variable it still reports fake", async () => {
    const dir = tmp();
    cli(dir, "claude", 'console.log("2.1.290 (Claude Code)")');
    process.env.PATH = dir;
    delete process.env.OCW_RUNTIME_FAKE_CLI;
    const rt = new FakeRuntime("claude-code", 1);
    expect((await rt.detect()).version).toBe("fake");
    expect((await rt.catalog()).runtimeVersion).toBe("fake");
  });

  it("a missing, failing or versionless CLI reports fake", async () => {
    process.env.OCW_RUNTIME_FAKE_CLI = "1";
    const missing = new FakeRuntime("claude-code", 1, { findExecutable: () => null });
    expect((await missing.detect()).version).toBe("fake");
    const dir = tmp();
    process.env.PATH = dir;
    cli(dir, "claude", "process.exit(3)");
    expect((await new FakeRuntime("claude-code", 1).detect()).version).toBe("fake");
    cli(dir, "claude", 'console.log("Claude Code")');
    expect((await new FakeRuntime("claude-code", 1).catalog()).runtimeVersion).toBe("fake");
  });
});

const BROWSER_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "ocw-runtime");
const browserExecutable = await testBrowser();
if (!browserExecutable) console.warn(TEST_BROWSER_HINT);

describe("FakeRuntime browser directive (07.13 PD-28)", () => {
  it.skipIf(!browserExecutable)(
    "runs `browser <tool> <json>` lines through the session's browser: summaries only, a yes/no for the expectation",
    async () => {
      const site = await startTestSite();
      const manager = new BrowserManager({
        root: tmp(),
        link: { send: () => {}, sendBinary: () => false },
        api: { put: async () => 404 },
        optIn: () => true,
        sandbox: () => testSandbox(),
        emit: () => {},
        browsers: {
          installed: async () => ({ executable: browserExecutable as string, version: "156.0.8078.47" }),
          install: async () => {
            throw new Error("no install in tests");
          },
        },
        childEntry: [BROWSER_ENTRY],
        log: silentLogger,
      });
      try {
        const cwd = tmp();
        writeFileSync(join(cwd, "README.md"), "# Demo\n");
        const sid = randomUUID();
        const grant: SessionBrowserGrant = {
          allowed: true,
          reason: "ok",
          askerId: null,
          askerIsBot: false,
          alwaysAsk: [],
          whenTainted: [],
          signinAllowed: false,
        };
        const events: SessionEvent[] = [];
        const rt = new FakeRuntime("claude-code", 1);
        manager.onPrompt(sid, null, grant);
        await rt.start(
          { sessionId: sid, cwd, permissionMode: "acceptEdits", browser: manager.forSession(sid) },
          (e) => {
            events.push(e);
            if (e.type === "prompt.started") manager.onTurnStarted(sid, e.promptId);
            if (e.type === "prompt.completed") manager.onTurnEnded(sid, e.promptId);
          },
        );
        manager.onPrompt(sid, "p1", grant);
        await rt.prompt(sid, {
          promptId: "p1",
          text: [
            "check the page",
            `browser open {"url":"${site.url("/")}"}`,
            'browser snapshot {"expect":"Fixture app"}',
            'browser snapshot {"expect":"Not on the page"}',
            "browser screenshot {}",
          ].join("\n"),
        });
        for (let i = 0; i < 1200 && !events.some((e) => e.type === "prompt.completed"); i++) {
          await new Promise((r) => setTimeout(r, 50));
        }
        const browserTools = events.filter(
          (e) =>
            (e.type === "tool.started" || e.type === "tool.completed") && e.toolUseId.includes("-browser-"),
        );
        expect(browserTools.filter((e) => e.type === "tool.started")).toHaveLength(4);
        const completed = browserTools.filter((e) => e.type === "tool.completed");
        expect(completed.map((e) => (e.type === "tool.completed" ? e.summary : ""))).toEqual([
          `Opened ${site.host}`,
          `Read ${site.host}`,
          `Read ${site.host}`,
          `Took a screenshot of ${site.host}`,
        ]);
        for (const e of browserTools) expect(e).not.toHaveProperty("output");
        const answer = events
          .filter((e) => e.type === "assistant.message")
          .map((e) => (e.type === "assistant.message" ? e.text : ""))
          .join("\n");
        expect(answer).toContain('Contains "Fixture app": yes');
        expect(answer).toContain('Contains "Not on the page": no');
        expect(answer).toContain("Signed in: no");
        expect(answer).not.toContain("Fixture heading");
        expect(answer).not.toContain("Welcome to the fixture app");
      } finally {
        await manager.stopAll();
        await site.close();
      }
    },
    120_000,
  );

  it("without a browser for the session every line is refused, and nothing is read", async () => {
    const cwd = tmp();
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("codex", 1);
    await rt.start({ sessionId: "s-nb", cwd, permissionMode: "acceptEdits" }, (e) => events.push(e));
    await rt.prompt("s-nb", { promptId: "p1", text: 'browser open {"url":"http://127.0.0.1:1/"}' });
    await until(events, (e) => e.type === "prompt.completed");
    const done = events.find((e) => e.type === "tool.completed" && e.toolUseId.includes("-browser-"));
    expect(done).toMatchObject({
      ok: false,
      summary: "Refused: The browser is not available in this session.",
    });
  });
});

describe("FakeRuntime steer (07.13.1.1.4, D-03, D-10)", () => {
  /** A fake whose turns hold before their write until `release()` (OCW_RUNTIME_FAKE_HOLD_FILE). */
  async function held(sessionId: string) {
    const hold = join(tmp(), "release");
    const prev = process.env.OCW_RUNTIME_FAKE_HOLD_FILE;
    process.env.OCW_RUNTIME_FAKE_HOLD_FILE = hold;
    const rt = new FakeRuntime("claude-code", 1);
    if (prev === undefined) delete process.env.OCW_RUNTIME_FAKE_HOLD_FILE;
    else process.env.OCW_RUNTIME_FAKE_HOLD_FILE = prev;
    const events: SessionEvent[] = [];
    await rt.start({ sessionId, cwd: tmp(), permissionMode: "acceptEdits" }, (e) => events.push(e));
    return { rt, events, release: () => writeFileSync(hold, "") };
  }
  const lifecycle = (events: SessionEvent[]) => events.filter((e) => e.type.startsWith("prompt."));

  it("says it can steer", () => {
    expect(new FakeRuntime("codex", 1).capabilities.supportsSteer).toBe(true);
  });

  it("a steer joins the held turn at once; the answer lists it and it ends with zero usage after the main one", async () => {
    const { rt, events, release } = await held("st1");
    await rt.prompt("st1", { promptId: "p1", text: "add notes" });
    await until(events, (e) => e.type === "tool.completed");
    await rt.steer("st1", { promptId: "p2", text: "Also update the docs\nand the changelog" });
    expect(lifecycle(events)).toEqual([
      { type: "prompt.started", promptId: "p1" },
      { type: "prompt.steered", promptId: "p2", intoPromptId: "p1" },
    ]);
    expect(rt.activeTurns()).toBe(1);
    release();
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
    const answer = events.find((e) => e.type === "assistant.message" && e.messageId === "p1-done");
    const lines = answer?.type === "assistant.message" ? answer.text.trimEnd().split("\n") : [];
    expect(lines.slice(-3)).toEqual(["Model: opus", "Mode: acceptEdits", "Steered: Also update the docs"]);
    expect(lifecycle(events).slice(2)).toEqual([
      {
        type: "prompt.completed",
        promptId: "p1",
        usage: { inputTokens: 1201, outputTokens: 240 },
        costUsd: 0,
      },
      { type: "prompt.completed", promptId: "p2", usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
    expect(events.at(-1)).toEqual({ type: "session.state", status: "idle" });
    expect(rt.activeTurns()).toBe(0);
  });

  it("with no turn running a steer is a normal turn", async () => {
    const events: SessionEvent[] = [];
    const rt = new FakeRuntime("codex", 1);
    await rt.start({ sessionId: "st2", cwd: tmp(), permissionMode: "plan" }, (e) => events.push(e));
    await rt.steer("st2", { promptId: "p1", text: "plan it" });
    await until(events, (e) => e.type === "prompt.completed");
    expect(lifecycle(events).map((e) => e.type)).toEqual(["prompt.started", "prompt.completed"]);
  });

  it("a cap below the running turn's mode waits for its own turn (P-07)", async () => {
    const { rt, events, release } = await held("st3");
    await rt.prompt("st3", { promptId: "p1", text: "add notes" });
    await until(events, (e) => e.type === "tool.completed");
    await rt.steer("st3", { promptId: "p2", text: "only look", permissionMode: "plan" });
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    release();
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
    expect(lifecycle(events).map((e) => [e.type, (e as { promptId: string }).promptId])).toEqual([
      ["prompt.started", "p1"],
      ["prompt.completed", "p1"],
      ["prompt.started", "p2"],
      ["prompt.completed", "p2"],
    ]);
  });

  it("an interrupt during the hold ends the turn and its steers interrupted", async () => {
    const { rt, events } = await held("st4");
    await rt.prompt("st4", { promptId: "p1", text: "add notes" });
    await until(events, (e) => e.type === "tool.completed");
    await rt.steer("st4", { promptId: "p2", text: "and this" });
    await rt.interrupt("st4");
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
    expect(lifecycle(events).slice(2)).toEqual([
      expect.objectContaining({ promptId: "p1", interrupted: true }),
      {
        type: "prompt.completed",
        promptId: "p2",
        usage: { inputTokens: 0, outputTokens: 0 },
        interrupted: true,
      },
    ]);
  });
});

describe("FakeRuntime thinking and the step-gated steer (07.13.1.1.6, D-03, D-09)", () => {
  /** A held fake (OCW_RUNTIME_FAKE_HOLD_FILE) with OCW_RUNTIME_FAKE_STEER_AT_STEP as given, both read at construction. */
  async function gated(
    sessionId: string,
    stepGate: boolean,
    permissionMode: "acceptEdits" | "plan" = "acceptEdits",
  ) {
    const hold = join(tmp(), "release");
    const prevHold = process.env.OCW_RUNTIME_FAKE_HOLD_FILE;
    const prevStep = process.env.OCW_RUNTIME_FAKE_STEER_AT_STEP;
    process.env.OCW_RUNTIME_FAKE_HOLD_FILE = hold;
    if (stepGate) process.env.OCW_RUNTIME_FAKE_STEER_AT_STEP = "1";
    else delete process.env.OCW_RUNTIME_FAKE_STEER_AT_STEP;
    const rt = new FakeRuntime("claude-code", 1);
    if (prevHold === undefined) delete process.env.OCW_RUNTIME_FAKE_HOLD_FILE;
    else process.env.OCW_RUNTIME_FAKE_HOLD_FILE = prevHold;
    if (prevStep === undefined) delete process.env.OCW_RUNTIME_FAKE_STEER_AT_STEP;
    else process.env.OCW_RUNTIME_FAKE_STEER_AT_STEP = prevStep;
    const events: SessionEvent[] = [];
    await rt.start({ sessionId, cwd: tmp(), permissionMode }, (e) => events.push(e));
    return { rt, events, release: () => writeFileSync(hold, "") };
  }
  const lifecycle = (events: SessionEvent[]) => events.filter((e) => e.type.startsWith("prompt."));
  const indexOf = (events: SessionEvent[], pred: (e: SessionEvent) => boolean) => events.findIndex(pred);

  it("every turn thinks once, after its intro and before its Read (plan mode too)", async () => {
    for (const mode of ["acceptEdits", "plan"] as const) {
      const { rt, events, release } = await gated(`th-${mode}`, false, mode);
      release();
      await rt.prompt(`th-${mode}`, { promptId: "p1", text: "add notes" });
      await until(events, (e) => e.type === "prompt.completed");
      const thoughts = events.filter((e) => e.type === "assistant.thinking");
      expect(thoughts, mode).toEqual([
        { type: "assistant.thinking", promptId: "p1", text: FAKE_THINKING_TEXT },
      ]);
      const intro = indexOf(events, (e) => e.type === "assistant.message" && e.messageId === "p1-intro");
      const thought = indexOf(events, (e) => e.type === "assistant.thinking");
      const read = indexOf(events, (e) => e.type === "tool.started" && e.name === "Read");
      expect(intro, mode).toBeGreaterThanOrEqual(0);
      expect(thought, mode).toBeGreaterThan(intro);
      expect(read, mode).toBeGreaterThan(thought);
    }
    expect(FAKE_THINKING_TEXT).toBe(
      "The README should say how this project is laid out, so I'll read it before changing anything.",
    );
  });

  it("without the variable a steer during a held turn joins at once (07.13.1.1.4)", async () => {
    const { rt, events, release } = await gated("sg0", false);
    await rt.prompt("sg0", { promptId: "p1", text: "add notes" });
    await until(events, (e) => e.type === "tool.completed");
    await rt.steer("sg0", { promptId: "p2", text: "Also the docs" });
    expect(events.some((e) => e.type === "prompt.steered")).toBe(true);
    release();
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
  });

  it("with OCW_RUNTIME_FAKE_STEER_AT_STEP=1 a steer waits for the held step, joins on release, before the Write", async () => {
    const { rt, events, release } = await gated("sg1", true);
    await rt.prompt("sg1", { promptId: "p1", text: "add notes" });
    await until(events, (e) => e.type === "tool.completed");
    await rt.steer("sg1", { promptId: "p2", text: "Also update the docs\nand the changelog" });
    await new Promise((r) => setTimeout(r, 60));
    expect(lifecycle(events)).toEqual([{ type: "prompt.started", promptId: "p1" }]);
    expect(rt.activeTurns()).toBe(1);
    release();
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
    const steered = indexOf(events, (e) => e.type === "prompt.steered");
    const write = indexOf(events, (e) => e.type === "tool.started" && e.name === "Write");
    expect(events[steered]).toEqual({ type: "prompt.steered", promptId: "p2", intoPromptId: "p1" });
    expect(write).toBeGreaterThan(steered);
    const answer = events.find((e) => e.type === "assistant.message" && e.messageId === "p1-done");
    const lines = answer?.type === "assistant.message" ? answer.text.trimEnd().split("\n") : [];
    expect(lines.at(-1)).toBe("Steered: Also update the docs");
    expect(lifecycle(events).slice(2)).toEqual([
      expect.objectContaining({ type: "prompt.completed", promptId: "p1" }),
      { type: "prompt.completed", promptId: "p2", usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
    expect(rt.activeTurns()).toBe(0);
  });

  it("with the variable a steer sent while the turn is not held joins at once (plan mode never holds)", async () => {
    const { rt, events, release } = await gated("sg2", true, "plan");
    await rt.prompt("sg2", { promptId: "p1", text: "plan it" });
    await rt.steer("sg2", { promptId: "p2", text: "and the tests" });
    expect(events.find((e) => e.type === "prompt.steered")).toEqual({
      type: "prompt.steered",
      promptId: "p2",
      intoPromptId: "p1",
    });
    release();
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
  });

  it("with the variable an interrupt during the hold ends a waiting steer cancelled, never joined", async () => {
    const { rt, events } = await gated("sg3", true);
    await rt.prompt("sg3", { promptId: "p1", text: "add notes" });
    await until(events, (e) => e.type === "tool.completed");
    await rt.steer("sg3", { promptId: "p2", text: "and this" });
    await rt.interrupt("sg3");
    await until(events, (e) => e.type === "prompt.completed" && e.promptId === "p2");
    expect(events.some((e) => e.type === "prompt.steered")).toBe(false);
    expect(lifecycle(events).slice(1)).toEqual([
      expect.objectContaining({ promptId: "p1", interrupted: true }),
      {
        type: "prompt.completed",
        promptId: "p2",
        usage: { inputTokens: 0, outputTokens: 0 },
        interrupted: true,
      },
    ]);
    expect(rt.activeTurns()).toBe(0);
  });
});

it("declares workspace transport unavailable for a legacy fake device only", () => {
  const key = "OCW_RUNTIME_FAKE_LEGACY_WORKSPACE";
  const previous = process.env[key];
  try {
    process.env[key] = "1";
    const old = new FakeRuntime("claude-code", 1);
    delete process.env[key];
    expect(old.capabilities.workspaceMcp?.(null)).toBe(false);
    expect(new FakeRuntime("claude-code", 1).capabilities.workspaceMcp?.(null)).toBe(true);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

it("can hold a workspace fixture before its first tool without asking to write a file", async () => {
  const cwd = tmp(),
    hold = join(cwd, "release"),
    key = "OCW_RUNTIME_FAKE_HOLD_FILE";
  const previous = process.env[key];
  const events: SessionEvent[] = [];
  process.env[key] = hold;
  const rt = new FakeRuntime("codex", 1);
  if (previous === undefined) delete process.env[key];
  else process.env[key] = previous;
  await rt.start({ sessionId: "hold", cwd, permissionMode: "plan" }, (e) => events.push(e));
  try {
    await rt.prompt("hold", { promptId: "current", text: 'workspace {"name":"whoami","arguments":{}}' });
    await until(events, (e) => e.type === "tool.completed");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events.some((e) => e.type === "tool.started" && e.name === "mcp__ocw__whoami")).toBe(false);
    writeFileSync(hold, "");
    await until(events, (e) => e.type === "prompt.completed");
    expect(events.some((e) => e.type === "tool.started" && e.name === "mcp__ocw__whoami")).toBe(true);
    expect(events.some((e) => e.type === "approval.requested")).toBe(false);
  } finally {
    await rt.interrupt("hold");
  }
});

it("projects a pending workspace question exactly as the real clients and never publishes its result", async () => {
  const events: SessionEvent[] = [];
  const rt = new FakeRuntime("claude-code", 1);
  const messageId = randomUUID();
  const sessionId = randomUUID();
  await rt.start(
    {
      sessionId,
      cwd: tmp(),
      permissionMode: "plan",
      workspaceMcp: {
        onChange: () => () => {},
        snapshot: () => ({
          generation: randomUUID(),
          scopes: ["agent:ask"],
          invoke: async () => ({ status: "ok", name: "ask_agent", result: { state: "pending", messageId } }),
        }),
      },
    },
    (e) => events.push(e),
  );
  const call = {
    name: "ask_agent",
    arguments: {
      conversationId: randomUUID(),
      agentId: randomUUID(),
      clientMessageId: randomUUID(),
      question: "Which sample?",
    },
  };
  await rt.prompt(sessionId, {
    promptId: "current",
    text: `Test workspace\nworkspace ${JSON.stringify(call)}`,
  });
  await until(events, (e) => e.type === "prompt.completed");
  expect(
    events.find((e) => e.type === "tool.completed" && e.toolUseId.includes("-workspace-")),
  ).toMatchObject({ ok: true, summary: "pending" });
  expect(JSON.stringify(events).includes(messageId)).toBe(false);
});
