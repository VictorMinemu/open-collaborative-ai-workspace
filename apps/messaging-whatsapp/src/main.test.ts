import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Duplex, duplexPair } from "node:stream";
import { fileURLToPath } from "node:url";
import { answerGrant, brokerGrant, sendBootstrap, wire } from "@ocw/contracts/messaging-wire";
import { expect, it } from "vitest";
import { fakePackage, testStore } from "./testing";
import { runWorker } from "./worker";

it("fails closed without an authenticated bootstrap or candidate", async () => {
  const [host, child] = duplexPair();
  host.end();
  await expect(runWorker(child, null)).rejects.toThrow();
  const { api, done } = await pair(null);
  expect(await done).toBe("unavailable");
  await api.closed;
});
it("loads the provider only after an authenticated bootstrap and reports an import failure once", async () => {
  let attempts = 0;
  const unavailable = async (): Promise<null> => {
    attempts++;
    throw new Error("Synthetic unavailable package");
  };
  const [host, child] = duplexPair();
  host.end();
  await expect(runWorker(child, unavailable)).rejects.toThrow();
  expect(attempts).toBe(0);
  const { api, done } = await pair(unavailable);
  expect(await done).toBe("unavailable");
  await api.closed;
  expect(attempts).toBe(1);
});
async function pair(provider: ReturnType<typeof fakePackage> | null | (() => Promise<null>)) {
  const [host, child] = duplexPair(),
    token = "x".repeat(40);
  const lease = { linkId: randomUUID(), organizationId: randomUUID(), writer: randomUUID(), epoch: 1 };
  const { boot } = answerGrant(
    token,
    brokerGrant(token, "open", lease, Date.now() + 80000),
    "http://172.19.0.2:3128",
  );
  const done = runWorker(child, provider);
  await sendBootstrap(host, boot);
  const api = wire(host, boot, "controller");
  const store = testStore();
  api.handle(async (f) => {
    switch (f.kind) {
      case "ready":
        return f.available ? { kind: "start", revision: 0, pairing: true } : { kind: "ack" };
      case "read":
        return { kind: "values", values: await store.read(f.keys) };
      case "write":
        return { kind: "committed", revision: await store.write(f.batch) };
      default:
        return { kind: "ack" };
    }
  });
  return { api, done };
}
it("uses real stdio framing, flushes and terminates the single socket on link loss", async () => {
  const lib = fakePackage();
  const { api, done } = await pair(lib);
  await expect.poll(() => lib.calls).toContain("connect");
  api.close();
  await done;
  expect(lib.calls.at(-1)).toBe("destroy");
});

it("boots the actual pinned worker, then refuses to start a socket without a grant", async () => {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    cwd,
    stdio: "pipe",
    env: { NODE_ENV: "production" },
  });
  let stderr = 0;
  child.stderr.on("data", (b) => {
    stderr += b.length;
  });
  const exit = once(child, "exit");
  try {
    const io = Duplex.from({ readable: child.stdout, writable: child.stdin });
    const scope = { organizationId: randomUUID(), linkId: randomUUID(), writer: randomUUID(), epoch: 1 };
    const token = "f".repeat(40);
    const { boot } = answerGrant(
      token,
      brokerGrant(token, "open", scope, Date.now() + 40000),
      "http://172.24.0.2:3128",
    );
    await sendBootstrap(io, boot);
    const api = wire(io, boot, "controller");
    const frames: string[] = [];
    api.handle(async (frame) => {
      frames.push(frame.kind === "ready" && frame.available ? "installed" : "unexpected");
      return { kind: "ack" };
    });
    const [code] = await exit;
    expect(code).toBe(1);
    expect(frames).toEqual(["installed"]);
    expect(stderr).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});
