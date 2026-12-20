import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, realpathSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { type APIRequestContext, expect, type TestInfo } from "@playwright/test";
import { approveFixtureRequest } from "../../../../e2e/support/device-review";
import { assertFolderStack } from "../../../../e2e/support/local-folders";
import { API_URL } from "../../../../e2e/tests/env";
import { FolderTiming } from "./folder-timing";

interface Evidence {
  observedAt: number;
  partial: number;
  groups: number;
  live: number;
  workers: number;
  up: boolean;
}
type Packet = {
  review?: { id: number; code: string; checksum: string };
  ready?: boolean;
  arch?: string;
  node?: string;
  bundle?: string;
  helper?: string;
  open?: number;
  close?: number;
  out?: number;
  data?: string;
  reply?: number;
  state?: Evidence;
  failed?: boolean;
  done?: boolean;
  log?: string[];
  exit?: number;
};
function launcher() {
  assertFolderStack();
  // A console is private to the test rig and is never selected by product code.
  // The launcher supplies a disposable guest with no host mounts. Only stream
  // bytes and test supervisor commands cross its private console.
  const base = dirname(realpathSync(process.env.OCW_E2E_ENV_FILE!));
  const file = join(base, "folder-linux.py");
  for (const p of [base, file]) {
    const st = lstatSync(p);
    if (
      (p === file ? !st.isFile() || st.nlink !== 1 : !st.isDirectory()) ||
      st.mode & 0o077 ||
      st.uid !== process.getuid?.() ||
      realpathSync(p) !== p
    )
      throw Error("A private Linux console fixture is required beside the isolated env file");
  }
  return file;
}
export async function startLinuxFolderService(api: APIRequestContext, info: TestInfo) {
  const script = launcher();
  const url = new URL(API_URL);
  if (url.origin !== "http://127.0.0.1:6390") throw Error("Unexpected service fixture origin");
  const name = "Studio " + randomUUID().slice(0, 8);
  const child = spawn("python3", ["-I", script], { env: { PATH: process.env.PATH }, stdio: "pipe" });
  const ready = Promise.withResolvers<void>();
  const ended = once(child, "close");
  let qualified = false,
    done = false;
  const sockets = new Map<number, Socket>();
  const pending = new Map<number, PromiseWithResolvers<Evidence>>();
  let online = true,
    held = false,
    sequence = 0,
    bundle = "",
    helper = "",
    closing = false;
  let pairing: { id: number; approval?: Promise<boolean> } | undefined;
  const progress: string[] = [];
  const clock: Array<{ minMs: number; maxMs: number }> = [];
  child.stderr.resume();
  child.stdin.on("error", () => {});
  const send = (frame: object) => {
    if (child.stdin.writable) child.stdin.write("#" + JSON.stringify(frame) + "\n");
  };
  const timing = new FolderTiming((id, bytes) => {
    if (!online || held || !sockets.has(id)) return;
    for (let i = 0; i < bytes.length; i += 1536)
      send({ in: id, data: bytes.subarray(i, i + 1536).toString("base64") });
  });
  const partition = () => {
    online = false;
    for (const socket of sockets.values()) socket.destroy();
  };
  const failed = () => {
    partition();
    const e = Error("The disposable Linux service console stopped");
    ready.reject(e);
    for (const q of pending.values()) q.reject(e);
    pending.clear();
  };
  child.once("exit", failed);
  child.once("error", failed);
  const channel = createInterface({ input: child.stdout, crlfDelay: Infinity });
  channel.on("line", (line) => {
    if (!line.startsWith("#") || line.length > 8192) return failed();
    let frame: Packet;
    try {
      frame = JSON.parse(line.slice(1));
    } catch {
      return failed();
    }
    if (frame.review) {
      const { id, code, checksum } = frame.review;
      const active = pairing;
      if (
        !active ||
        id !== active.id ||
        active.approval ||
        !pending.has(id) ||
        closing ||
        typeof code !== "string" ||
        !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code) ||
        typeof checksum !== "string" ||
        !/^[a-f0-9]{64}$/.test(checksum)
      )
        return failed();
      active.approval = approveFixtureRequest(
        api,
        { code, name, checksum, platform: "linux" },
        () => qualified && !closing && pairing === active && pending.has(id),
      ).catch(() => false);
      void active.approval.then((ok) => {
        if (!ok) pending.get(id)?.reject(Error("Linux fixture review refused"));
      });
      return;
    }
    if (frame.bundle && frame.helper) {
      if (!/^[0-9a-f]{64}$/.test(frame.bundle) || !/^[0-9a-f]{64}$/.test(frame.helper)) return failed();
      bundle = frame.bundle;
      helper = frame.helper;
    }
    if (
      frame.ready &&
      bundle &&
      helper &&
      ["arm64", "x64"].includes(frame.arch ?? "") &&
      /^24\./.test(frame.node ?? "")
    ) {
      qualified = true;
      ready.resolve();
    }
    if (frame.done && closing) done = true;
    if (frame.open) {
      const id = frame.open;
      if (!online || sockets.size >= 64 || sockets.has(id)) return send({ close: id });
      const peer = connect({ host: "127.0.0.1", port: 6390 });
      sockets.set(id, peer);
      peer.setNoDelay(true);
      peer.on("error", () => peer.destroy());
      peer.on("close", () => {
        timing.forget(id);
        sockets.delete(id);
        send({ close: id });
      });
      peer.on("data", (bytes: Buffer) => {
        if (!online || held) return;
        timing.receiving(id, bytes);
      });
    }
    if (online && frame.out && frame.data) {
      const bytes = Buffer.from(frame.data, "base64");
      const socket = sockets.get(frame.out);
      if (socket) timing.sending(frame.out, bytes, (b) => socket.write(b));
    }
    if (frame.close) sockets.get(frame.close)?.destroy();
    if (frame.reply) {
      const q = pending.get(frame.reply);
      pending.delete(frame.reply);
      if (
        !frame.state ||
        frame.failed ||
        !Number.isSafeInteger(frame.state.observedAt) ||
        !Number.isSafeInteger(frame.state.live) ||
        !Number.isSafeInteger(frame.state.workers)
      )
        q?.reject(Error("Linux fixture operation failed"));
      else q?.resolve(frame.state);
    }
    if (frame.log && progress.length < 128)
      progress.push(
        ...frame.log.filter((code) =>
          [
            "isolated",
            "permission",
            "Error",
            "invalid",
            "failed",
            "catalog",
            "hello",
            "closed",
            "lost",
            "refused",
            "folder",
            "runtime",
            "ready",
            "enroll",
          ].includes(code),
        ),
      );
  });
  const run = async (op: "status" | "restart" | "crash" | "pair" | "partial") => {
    if (!child.stdin.writable || closing) throw Error("No fixture supervisor");
    const id = ++sequence;
    const result = Promise.withResolvers<Evidence>();
    pending.set(id, result);
    const timer = setTimeout(() => result.reject(Error("Linux fixture did not answer " + op)), 45000);
    try {
      const before = Date.now();
      if (op === "pair") pairing = { id };
      send({ op, id, name });
      const state = await result.promise;
      if (op === "pair" && !(await pairing?.approval)) throw Error("Missing Linux fixture approval");
      if (op === "status" && clock.length < 8)
        clock.push({ minMs: before - state.observedAt, maxMs: Date.now() - state.observedAt });
      return state;
    } finally {
      clearTimeout(timer);
      if (pairing?.id === id) pairing = undefined;
      pending.delete(id);
    }
  };
  const close = async () => {
    if (closing) return;
    closing = true;
    send({ op: "quit" });
    const limit = setTimeout(() => child.stdin.end(), 20000);
    try {
      const [code] = await ended;
      if (qualified && (!done || code !== 0))
        throw Error("The Linux fixture did not acknowledge its shutdown");
    } finally {
      clearTimeout(limit);
      partition();
      channel.close();
      await info.attach("Linux fixture qualification", {
        contentType: "application/json",
        body: Buffer.from(
          JSON.stringify({ bundle, helper, progress, qualified, done, clock, signer: "disposable-fixture" }),
        ),
      });
    }
  };
  try {
    const linger = setTimeout(
      () => ready.reject(Error("The installed Linux runtime did not qualify")),
      65000,
    );
    try {
      await ready.promise;
    } finally {
      clearTimeout(linger);
    }
    expect((await run("pair")).up).toBe(true);
    await run("status");
    return {
      name,
      timing,
      partition,
      hold: () => {
        held = true;
      },
      reconnect: () => {
        online = true;
        held = false;
      },
      status: () => run("status"),
      interruptStage: () => run("partial"),
      restart: (crash = false) => run(crash ? "crash" : "restart"),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
