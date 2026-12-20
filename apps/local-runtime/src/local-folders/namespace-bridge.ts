import { once } from "node:events";
import { lstat, readFile, readlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { FolderFault } from "./native.js";

function requireWorker(ok: unknown): asserts ok {
  if (!ok) throw new FolderFault("denied");
}
/** The vendor CLIs require HTTP. This private loopback endpoint only exists
 * in their new, disconnected network namespace. It cannot be reached by
 * the host or a sibling. The daemon has only a per-generation Unix socket. */
export async function namespaceBridge() {
  const parent = process.env.OCW_PARENT_NETWORK;
  requireWorker(
    process.platform === "linux" && process.getuid?.() === 65534 && parent && process.cwd() === "/work",
  );
  const user = (await readFile("/proc/self/uid_map", "utf8")).trim().split(/\s+/);
  // --disable-userns creates a second user namespace. Its only parent
  // mapping is uid 0 in bwrap's private outer namespace. The service user
  // itself was verified non-root by delegatedRoot before the first unshare.
  requireWorker(user.length === 3 && user[0] === "65534" && user[1] === "0" && user[2] === "1");
  const status = await readFile("/proc/self/status", "utf8");
  requireWorker(/^NoNewPrivs:\s+1$/m.test(status) && /^CapEff:\s+0+$/m.test(status));
  requireWorker(
    (await readlink("/proc/self/ns/net")) !== parent &&
      Object.keys(networkInterfaces()).every((key) => key === "lo"),
  );
  requireWorker((await lstat("/run/relay")).isSocket() && process.pid <= 4);
  const server = createServer((socket) => {
    const relay = createConnection("/run/relay");
    const close = () => {
      socket.destroy();
      relay.destroy();
    };
    relay.on("error", close);
    socket.on("error", close);
    socket.on("close", close);
    relay.on("close", close);
    socket.pipe(relay).pipe(socket);
  });
  server.maxConnections = 8;
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  const where = server.address();
  requireWorker(where && typeof where === "object");
  const url = "http://127.0.0.1:" + where.port;
  requireWorker(
    (
      await fetch(url + "/_ocw_probe", {
        method: "HEAD",
        redirect: "error",
        signal: AbortSignal.timeout(2000),
      })
    ).status === 204,
  );
  return { url, close: () => server.close() };
}
