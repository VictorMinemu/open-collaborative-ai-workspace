import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderChannel, serveFolderChannel } from "@ocw/contracts/folder-channel";
import { describe, expect, it, vi } from "vitest";
import { ControlRequestSchema } from "../../../local-runtime/src/control-socket.js";
import { buildDaemonEnv } from "./daemon-launch";
import { confirmFolderConsent, DesktopFolderPipe } from "./local-folders";

const deviceId = randomUUID(),
  agentId = randomUUID(),
  ownerId = randomUUID(),
  organizationId = randomUUID();
const identity = {
  deviceId,
  ownerId,
  organizationId,
  deviceName: "My laptop",
  ownerName: "Taylor",
  agents: [{ agentId, name: "Assistant" }],
};
const input = { alias: "Test files", grant: { requesterId: ownerId, agentId, rights: ["read" as const] } };
const intent = { kind: "choose" as const, ...input };
const request = { step: "prepare" as const, identity, intent, root: "/synthetic" };
const preview = {
  kind: "confirm" as const,
  ticket: randomUUID(),
  digest: "a".repeat(64),
  expiresAt: Date.now() + 60000,
  alias: input.alias,
  grants: [input.grant],
};
const result = { kind: "saved" as const, folderId: randomUUID(), revision: 1, pendingSync: false };
async function pipe() {
  const dir = await mkdtemp(join(tmpdir(), "fp-")),
    path = join(dir, "p");
  const server = createServer();
  server.listen(path);
  await once(server, "listening");
  const next = once(server, "connection");
  const client = createConnection(path);
  const [peer] = (await next) as [Socket];
  return {
    peer,
    client,
    close: async () => {
      peer.destroy();
      client.destroy();
      server.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("isolated folder launch", () => {
  it("accepts one proof on a live pipe and closes on replay", async () => {
    const p = await pipe();
    try {
      const chunks: string[] = [];
      p.peer.on("data", (b: string) => chunks.push(b));
      const handle = vi.fn(async () => preview);
      const key = randomUUID();
      serveFolderChannel(p.peer, key, handle);
      const main = folderChannel(p.client, key);
      await expect(main.request(request, () => true)).resolves.toEqual(preview);
      const proof = chunks.join("").trim().split("\n").at(-1);
      const closed = once(p.client, "close");
      p.client.write(proof + "\n");
      await closed;
      expect(handle).toHaveBeenCalledOnce();
    } finally {
      await p.close();
    }
  });
  it("refuses a wrong peer and a changed sender before signing", async () => {
    for (const wrong of [true, false]) {
      const p = await pipe();
      try {
        const handle = vi.fn(async () => preview);
        const key = randomUUID();
        serveFolderChannel(p.peer, key, handle);
        const main = folderChannel(p.client, wrong ? randomUUID() : key);
        await expect(main.request(request, () => wrong)).rejects.toThrow();
        expect(handle).not.toHaveBeenCalled();
      } finally {
        await p.close();
      }
    }
  });
  it("has no control socket equivalent or inherited launch material", () => {
    expect(ControlRequestSchema.safeParse({ cmd: "confirmFolderConsent", ...request }).success).toBe(false);
    expect(ControlRequestSchema.safeParse({ cmd: "status" }).success).toBe(true);
    expect(
      buildDaemonEnv(
        { OCW_FOLDER_SECRET: "x", OCW_DESKTOP_PIPE: "4" },
        { token: null, apiUrl: null, electronAsNode: false },
      ),
    ).not.toHaveProperty("OCW_FOLDER_SECRET");
  });
});
describe("main-only picker", () => {
  function harness() {
    const context = {
      trusted: () => true,
      identity: async () => identity,
      choose: async () => "/synthetic",
      confirm: vi.fn(async (_text: string) => true),
      request: vi.fn(async (r: { step: string }) => (r.step === "prepare" ? preview : result)),
    };
    return context;
  }
  it("uses current trusted labels and returns no choice or proof", async () => {
    const c = harness();
    const output = await confirmFolderConsent(intent, c);
    expect(output).toEqual(result);
    expect(c.confirm.mock.calls[0]?.[0]).toContain("Assistant");
    expect(c.confirm.mock.calls[0]?.[0]).toContain("Taylor");
    expect(c.request).toHaveBeenCalledTimes(2);
  });
  it("cancels, refuses a popup, a forged path and account or URL changes", async () => {
    for (const reason of ["cancel", "untrusted", "path", "account", "url", "error"]) {
      const c = harness();
      let valid = true;
      c.trusted = () => valid && reason !== "untrusted";
      c.identity = async () =>
        valid || reason !== "account" ? identity : { ...identity, ownerId: randomUUID() };
      c.confirm.mockImplementation(async () => {
        if (reason === "url" || reason === "account") valid = false;
        if (reason === "error") throw Error("/synthetic");
        return reason !== "cancel";
      });
      if (reason === "account") c.trusted = () => true;
      const out = await confirmFolderConsent(
        reason === "path" ? { ...intent, path: "/synthetic" } : intent,
        c,
      );
      expect(out.kind).toBe("refused");
      expect(JSON.stringify(out)).not.toContain("synthetic");
      expect(c.request.mock.calls.some(([r]) => r.step === "confirm")).toBe(false);
    }
  });
});

it("retires pending folder messages and discards delayed replies on channel loss", async () => {
  const p = await pipe();
  try {
    const waiting = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<typeof preview>();
    const key = randomUUID(),
      instance = randomUUID();
    const retire = vi.fn();
    serveFolderChannel(p.peer, key, async () => {
      waiting.resolve();
      return finish.promise;
    });
    const launch = new DesktopFolderPipe(instance, p.client, key, retire);
    const call = launch.request(request, () => true).catch(() => null);
    await waiting.promise;
    expect(launch.matches(instance)).toBe(true);
    expect(launch.matches(randomUUID())).toBe(false);
    const end = once(p.client, "end");
    p.peer.end();
    await end;
    expect(launch.matches(instance)).toBe(false);
    expect(retire).toHaveBeenCalledOnce();
    expect(await call).toBeNull();
    finish.resolve(preview);
    await expect(launch.request(request, () => true)).rejects.toThrow();
    launch.close();
    expect(retire).toHaveBeenCalledOnce();
  } finally {
    await p.close();
  }
});

it.each(["navigation", "proof"] as const)(
  "invalidates a stale native decision on %s before the dialog returns",
  async (cause) => {
    const p = await pipe();
    const answer = Promise.withResolvers<boolean>();
    try {
      const waiting = Promise.withResolvers<void>();
      const key = randomUUID(),
        instance = randomUUID();
      const handle = vi.fn(async () => preview);
      serveFolderChannel(p.peer, key, handle);
      const launch = new DesktopFolderPipe(instance, p.client, key, vi.fn());
      const decision = launch.run(async (current) =>
        confirmFolderConsent(intent, {
          trusted: current,
          choose: async () => "/synthetic",
          identity: async () => identity,
          confirm: async () => {
            waiting.resolve();
            return answer.promise;
          },
          request: launch.request,
        }),
      );
      await waiting.promise;
      if (cause === "navigation") launch.invalidate();
      else launch.close();
      expect(await decision).toEqual({ kind: "refused", code: "unavailable" });
      answer.resolve(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(handle).toHaveBeenCalledOnce();
      expect(launch.matches(instance)).toBe(cause === "navigation");
    } finally {
      answer.resolve(false);
      await p.close();
    }
  },
);

it("waits for the real pairing review and cancels it before cleanup without masking the failure", async ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.doUnmock("../../../../e2e/support/actors");
    vi.doUnmock("../../../../e2e/support/local-folders");
    vi.doUnmock("../../../../e2e/tests/env");
    vi.doUnmock("@playwright/test");
  });
  // Keep this synthetic check independent of the E2E account and browser modules.
  vi.doMock("../../../../e2e/support/actors", () => ({}));
  vi.doMock("../../../../e2e/support/local-folders", () => ({}));
  vi.doMock("../../../../e2e/tests/env", () => ({}));
  vi.doMock("@playwright/test", () => ({ expect: () => ({ toBeVisible: async () => {} }) }));
  const { approveDesktop, failFolderSetup } = await import("../../e2e/support/local-folders");
  const primary = new Error("Synthetic setup refusal");
  const order: string[] = [];
  const page = {
    isClosed: () => false,
    fill: async () => {},
    click: async () => {},
    locator: (selector: string) => ({
      // A styled .field can have a visible box even when the panel is hidden.
      innerText: async () => "",
      evaluate: async (read: (panel: unknown) => unknown) => {
        const fields = new Map([
          ["#pair-code", "test-code"],
          ["#pair-checksum", "test-checksum"],
          ["#pair-machine", "Synthetic workstation"],
        ]);
        const ready = selector.includes("#pair-review:not([hidden])");
        return read({ querySelector: (id: string) => ({ textContent: ready ? fields.get(id) : "" }) });
      },
      count: async () => (selector.includes("#pair-cancel:not([hidden])") ? 1 : 0),
      click: async () => order.push("cancel"),
      waitFor: async () => {
        if (selector.includes("#pair-submit:not([hidden]):enabled")) order.push("settled");
      },
    }),
  } as unknown as Parameters<typeof approveDesktop>[0];
  const owner = {
    post: async (route: string, request: { data: { userCode: string } }) => {
      if (route === "/api/v1/devices/pairings/lookup" && request.data.userCode === "test-code")
        order.push("lookup");
      throw primary;
    },
  } as unknown as Parameters<typeof approveDesktop>[1];
  const stop = async () => {
    order.push("stop");
    throw Error("Synthetic cleanup refusal");
  };
  await expect(approveDesktop(page, owner)).rejects.toBe(primary);
  await expect(failFolderSetup(primary, page, stop)).rejects.toBe(primary);
  expect(order).toEqual(["lookup", "cancel", "settled", "stop"]);
});
