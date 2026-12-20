// Runs inside an isolated, --network none, unprivileged cell. The gateway
// only sees its own loopback sockets. stdout belongs exclusively to the
// framed bridge. No gateway log, model content or key is printed to a test.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });
const sockets = new Map();
let gateway,
  seq = 0,
  started = false;
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
function serve(role, port) {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      if (sockets.size >= 48) {
        socket.destroy();
        return;
      }
      const id = ++seq;
      sockets.set(id, socket);
      send({ id, role });
      socket.on("data", (chunk) => {
        if (!send({ id, data: chunk.toString("base64") })) {
          socket.pause();
          process.stdout.once("drain", () => socket.resume());
        }
      });
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        sockets.delete(id);
        send({ id, end: true });
      });
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
}
async function launch({ api, token }) {
  const { gatewayStates, privateDispatch } = await import("/opt/ocw/background-proof-state.mjs");
  if (started || !Number.isSafeInteger(api) || typeof token !== "string" || !token) process.exit(1);
  started = true;
  const path = "/home/node/.openclaw/proof-token";
  writeFileSync(path, token, { flag: "wx", mode: 0o600 });
  gateway = spawn(process.execPath, ["/opt/ocw/entrypoint.mjs"], {
    env: {
      ...process.env,
      OCW_CELL_TOKEN_FILE: path,
      OCW_API_URL: `http://127.0.0.1:${api}`,
      OCW_BUNDLED_PLUGINS: "none",
      OPENCLAW_NO_AUTO_UPDATE: "1",
      OPENCLAW_DISABLE_BONJOUR: "1",
      npm_config_offline: "true",
      DO_NOT_TRACK: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const emitted = new Set();
  for (const input of [gateway.stdout, gateway.stderr]) {
    createInterface({ input }).on("line", (line) => {
      const receipt = privateDispatch(line);
      if (receipt) send({ receipt });
      for (const state of gatewayStates(line)) {
        if (emitted.has(state)) continue;
        send({ state });
        emitted.add(state);
      }
    });
  }
  gateway.once("exit", (code) => process.exit(code ?? 1));
}
lines.on("line", (line) => {
  const frame = JSON.parse(line);
  if (!started) {
    started = true;
    Promise.all([serve("api", frame.api), serve("model", 18999)]).then(
      () => {
        started = false;
        launch(frame);
      },
      () => process.exit(1),
    );
    return;
  }
  const socket = sockets.get(frame.id);
  if (!socket) return;
  if (frame.end) socket.destroy();
  else socket.write(Buffer.from(frame.data, "base64"));
});
lines.on("close", () => {
  if (!gateway) process.exit(0);
  gateway.kill("SIGTERM");
  setTimeout(() => process.exit(0), 4000).unref();
});
send({ state: "ready" });
