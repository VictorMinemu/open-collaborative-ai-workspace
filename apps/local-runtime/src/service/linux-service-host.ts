// A single inherited socket pair connects the verified processes. This module
// never resolves a client or an authority from a setting in the runtime home.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, readFileSync, readSync, writeSync } from "node:fs";
import { Socket } from "node:net";
import { dirname } from "node:path";
import { registerServiceControlProvider } from "../control-secret.js";
import { registerPairingAuthority } from "../pair.js";
import {
  createLinuxDeviceProvider,
  type LinuxDeviceCustody,
  type LinuxDeviceOperation,
  provisionLinuxDeviceStore,
} from "./linux-device-provider.js";
import {
  createLinuxServiceClient,
  createLinuxServiceDispatcher,
  LINUX_FRAME_LIMIT,
  type LinuxServiceBinding,
} from "./linux-service-ipc.js";
import {
  allowedServiceOperation,
  inspectLinuxServiceLaunch,
  type LinuxServiceLaunch,
  supervisorCustody,
} from "./linux-service-policy.js";

export type { LinuxServiceLaunch } from "./linux-service-policy.js";

type Peer = Omit<LinuxServiceBinding, "channelId">;
const unavailable = () => new Error("Protected service channel unavailable");
const hello = Buffer.from("ocw.service.v1");
const windowMs = 2000;
const now = () => Number(process.hrtime.bigint() / 1000000n);

function pack(body: Buffer) {
  if (!body.length || body.length > LINUX_FRAME_LIMIT) throw unavailable();
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

/** The supervisor only serves a single, independently verified child. Check
 * the peer after it requests the channel, then again at each storage boundary. */
export function serveLinuxServicePeer(
  pipe: Socket,
  release: Peer,
  custody: LinuxDeviceCustody,
  permitted: (op: LinuxDeviceOperation) => boolean,
) {
  const channelId = randomUUID();
  let live = true;
  let connected = false;
  let busy = false;
  let pending = Buffer.alloc(0);
  let deadline = 0;
  let timer: NodeJS.Timeout | undefined;
  function close() {
    live = false;
    pending.fill(0);
    if (timer) clearTimeout(timer);
    pipe.destroy();
  }
  const open = () => live && !pipe.destroyed && pipe.writable && !pipe.readableEnded && now() < deadline;
  const allowed = (op: LinuxDeviceOperation) => open() && permitted(op) === true && open();
  const provider = createLinuxDeviceProvider({
    ...custody,
    check: (op) => allowed(op) && custody.check(op) === true && open(),
  });
  const dispatch = createLinuxServiceDispatcher({ ...release, channelId }, provider, allowed);
  pipe.on("error", close).once("end", close).once("close", close);
  pipe.on("data", async (chunk: Buffer) => {
    let frame: Buffer | undefined;
    try {
      if (!live || busy || !chunk.length || pending.length + chunk.length > LINUX_FRAME_LIMIT + 4)
        throw unavailable();
      if (!pending.length) {
        deadline = now() + windowMs;
        timer = setTimeout(close, windowMs);
      }
      if (!open()) throw unavailable();
      pending = Buffer.concat([pending, chunk]);
      if (pending.length < 4) return;
      const size = pending.readUInt32BE();
      if (!size || size > LINUX_FRAME_LIMIT || pending.length > size + 4) throw unavailable();
      if (pending.length < size + 4) return;
      busy = true;
      frame = pending.subarray(4);
      pending = Buffer.alloc(0);
      let response: Buffer;
      if (!connected) {
        if (!frame.equals(hello) || !allowed("attest")) throw unavailable();
        connected = true;
        response = Buffer.from(channelId);
      } else response = await dispatch(frame);
      if (!open()) throw unavailable();
      const bytes = pack(response);
      response.fill(0);
      pipe.write(bytes, () => bytes.fill(0));
      clearTimeout(timer);
      busy = false;
    } catch {
      close();
    } finally {
      frame?.fill(0);
      chunk.fill(0);
    }
  });
  return close;
}

// Device proofs and control checks are synchronous. The other endpoint lives
// in a different process. Keep the fd nonblocking and bound even a silent peer.
function channel(verify: () => boolean) {
  const fd = 3;
  const socket = new Socket({ fd, readable: true, writable: true });
  socket.pause();
  socket.unref();
  socket.on("error", () => socket.destroy());
  if (process.platform === "linux") {
    const flags = /^flags:\s*([0-7]+)$/m.exec(readFileSync("/proc/self/fdinfo/3", "utf8"));
    if (!flags?.[1] || !(Number.parseInt(flags[1], 8) & constants.O_NONBLOCK)) {
      socket.destroy();
      throw unavailable();
    }
  }
  const delay = new Int32Array(new SharedArrayBuffer(4));
  return (message: Buffer) => {
    const until = now() + windowMs;
    const check = () => {
      if (socket.destroyed || now() >= until) throw unavailable();
    };
    function transfer(bytes: Buffer, write: boolean) {
      let done = 0;
      while (done < bytes.length) {
        check();
        try {
          const n = write
            ? writeSync(fd, bytes, done, bytes.length - done)
            : readSync(fd, bytes, done, bytes.length - done, null);
          if (n <= 0) throw unavailable();
          done += n;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
          Atomics.wait(delay, 0, 0, 1);
        }
      }
    }
    let output: Buffer | undefined;
    try {
      if (!verify()) throw unavailable();
      const request = pack(message);
      try {
        transfer(request, true);
      } finally {
        request.fill(0);
      }
      const header = Buffer.alloc(4);
      transfer(header, false);
      const length = header.readUInt32BE();
      if (!length || length > LINUX_FRAME_LIMIT) throw unavailable();
      output = Buffer.alloc(length);
      transfer(output, false);
      if (!verify()) throw unavailable();
      check();
      return output;
    } catch {
      output?.fill(0);
      socket.destroy();
      throw unavailable();
    }
  };
}

/** Register only the channel-backed implementations. Neither exported
 * registration nor an inherited descriptor constructs a supervisor. */
export function registerLinuxServiceClient(release: Peer, home: string, verify: () => boolean) {
  try {
    const exchange = channel(verify);
    const channelId = exchange(hello).toString("utf8");
    const provider = createLinuxServiceClient({ ...release, channelId }, exchange);
    const context = release.context;
    registerPairingAuthority(async (input) => {
      if (
        !verify() ||
        input.home !== home ||
        input.origin !== context.origin ||
        (input.reference !== undefined && input.reference !== context.reference)
      )
        throw unavailable();
      return { provider, context, keyStatus: () => provider.keyStatus() };
    });
    registerServiceControlProvider(async (root) => {
      if (root !== home || !verify()) throw unavailable();
      return provider;
    });
  } catch {
    throw unavailable();
  }
}

// Ordinary invocations never get a release. Once the manager has issued a
// client, failure of its live check can only retire it, never downgrade it.
let issuedClient: LinuxServiceLaunch | undefined;
let retired = false;
export function currentLinuxService(home: string): LinuxServiceLaunch | undefined {
  if (retired) throw unavailable();
  if (!issuedClient) return undefined;
  if (home !== issuedClient.home || !issuedClient.verify()) {
    retired = true;
    throw unavailable();
  }
  return issuedClient;
}

function peer(release: LinuxServiceLaunch): Peer {
  const { context, installationId, generation, closureSha256 } = release;
  return { context, installationId, generation, closureSha256 };
}

async function supervise(release: LinuxServiceLaunch) {
  const custody = supervisorCustody(release);
  if (release.command === "provision") {
    provisionLinuxDeviceStore(custody);
    return;
  }
  if (!release.verify()) throw unavailable();
  const child = spawn(release.node, ["--no-global-search-paths", release.entry, ...release.args], {
    cwd: dirname(release.entry),
    env: release.childEnvironment,
    stdio: ["inherit", "inherit", "inherit", "pipe"],
  });
  const finished = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", (code) => resolve(code));
  });
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  let close: (() => void) | undefined;
  let monitor: NodeJS.Timeout | undefined;
  try {
    const pipe = child.stdio[3];
    if (!(pipe instanceof Socket) || !child.pid) throw unavailable();
    const verify = release.bindChild(child.pid);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    close = serveLinuxServicePeer(
      pipe,
      peer(release),
      custody,
      (op) => allowedServiceOperation(release.command, op) && verify(),
    );
    // Wait for the client to enter its own domain before observing it. A
    // closed private channel must not leave a running owner behind.
    pipe.once("data", () => {
      monitor = setInterval(() => {
        if (!verify()) {
          close?.();
          stop();
        }
      }, 1000);
      monitor.unref();
    });
    pipe.once("close", stop);
    const code = await finished;
    if (code === null) throw unavailable();
    process.exitCode = code;
  } finally {
    clearInterval(monitor);
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    close?.();
    stop();
  }
}

/** True only in the supervisor. Its sole child uses the ordinary CLI dispatcher. */
export async function startLinuxServiceHost(
  argv: readonly string[],
  checkVersion: (release: LinuxServiceLaunch) => Promise<void>,
): Promise<boolean> {
  if (issuedClient || retired) throw unavailable();
  const release = inspectLinuxServiceLaunch(argv);
  if (!release) return false;
  try {
    await checkVersion(release);
    if (!release.verify()) throw unavailable();
    if (release.role === "supervisor") {
      await supervise(release);
      return true;
    }
    if (release.command === "provision") throw unavailable();
    registerLinuxServiceClient(peer(release), release.home, release.verify);
    issuedClient = release;
    return false;
  } catch {
    retired = true;
    throw unavailable();
  }
}
