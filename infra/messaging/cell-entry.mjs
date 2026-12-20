// Test supervisor of the actual installed gateway. No address from a frame becomes a destination.
// Docker has no network. Only two synthetic peers are reachable through this process's stdio.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { createConnection, createServer as createTunnel } from "node:net";
import { createInterface } from "node:readline";

const host = "127.0.0.1";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
const mark = (state) => send({ state });
const tunnels = new Map();
let next = 0;
function transport(service, port) {
  const server = createTunnel((socket) => {
    const id = ++next;
    if (tunnels.size >= 48) return socket.destroy();
    tunnels.set(id, socket);
    send({ id, service });
    socket.on("data", (data) => {
      if (!send({ id, data: data.toString("base64") })) {
        socket.pause();
        process.stdout.once("drain", () => socket.resume());
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      tunnels.delete(id);
      send({ id, end: true });
    });
  });
  return new Promise((resolve) => server.listen(port, host, resolve));
}
const routes = { api: 4041, model: 4042 };
let mode = "normal",
  release;
let publicOnly = false;
const observed = new Set();
async function proxy(req, res, service) {
  const path = req.url?.split("?")[0] ?? "";
  if (!(service === "model" ? path.startsWith("/v1/") : path.startsWith("/agent-channel/v1/")))
    return res.writeHead(404).end();
  const op = path.endsWith("/external/claim")
    ? "claim"
    : path.endsWith("/external/generate")
      ? "generate"
      : null;
  if (
    publicOnly &&
    (service === "model" ||
      /\/(tool-calls|turns|approvals|work-sessions|work-zone|messages|connectors|browser|memory|files)(\/|$)/.test(
        path,
      ))
  )
    mark("privileged");
  const pieces = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw Error();
    pieces.push(chunk);
  }
  const body = Buffer.concat(pieces);
  if (service === "model" && path.endsWith("/chat/completions")) {
    mark("internal");
    if (body.includes("PRIVATE_CANARY")) mark("canary");
  }
  if (op === "claim") {
    const { eventId } = JSON.parse(body);
    if (observed.has(eventId)) mark("replay");
    observed.add(eventId);
  }
  if (op) mark(op);
  if (mode === "outage" && op === "claim") {
    mode = "normal";
    mark("outage");
    return res.writeHead(503).end();
  }
  if (mode === op) {
    mode = "normal";
    mark("paused");
    await new Promise((resolve) => {
      release = resolve;
    });
    release = undefined;
  }
  const drop = mode === "lose" && op === "generate";
  if (drop) mode = "normal";
  const outbound = request(
    { host, port: routes[service], path: req.url, method: req.method, headers: req.headers, agent: false },
    (source) => {
      if (source.statusCode === 200) {
        if (path.endsWith("/cell")) mark("authenticated");
        if (path.endsWith("/messages") && req.method === "POST") mark("post");
        if (op) mark(op + "Ok");
        if (drop) {
          source.resume();
          source.once("end", () => {
            mark("lost");
            res.destroy();
          });
          return;
        }
      }
      res.writeHead(source.statusCode, source.headers);
      source.once("error", () => res.destroy());
      source.pipe(res);
    },
  );
  outbound.once("error", () => res.destroy());
  outbound.end(body);
}
function serve(service, port) {
  const server = createServer((req, res) => {
    void proxy(req, res, service).catch(() => res.destroy());
  });
  if (service === "api")
    server.on("upgrade", (req, socket, head) => {
      if (!req.url?.startsWith("/agent-channel/v1/")) return socket.destroy();
      const remote = createConnection(routes.api, host, () => {
        mark("stream");
        remote.write(`GET ${req.url} HTTP/1.1\r\n`);
        for (let i = 0; i < req.rawHeaders.length; i += 2)
          remote.write(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`);
        remote.write("\r\n");
        if (head.length) remote.write(head);
        remote.pipe(socket).pipe(remote);
      });
      remote.on("error", () => socket.destroy());
      socket.on("error", () => remote.destroy());
      socket.on("close", () => remote.destroy());
      remote.on("close", () => socket.destroy());
    });
  return new Promise((resolve) => server.listen(port, host, resolve));
}
function sessionCount() {
  const root = "/home/node/.openclaw/agents";
  return readdirSync(root, { recursive: true }).filter(
    (name) => name.includes("/sessions/") && name.endsWith(".jsonl"),
  ).length;
}
let gateway;
async function start(token) {
  const { version } = JSON.parse(readFileSync("/app/package.json", "utf8"));
  if (
    version !== "2026.9.7" ||
    !readFileSync("/opt/ocw/openclaw-channel/dist/bridge.js", "utf8").includes("handleExternalTurn")
  )
    throw Error();
  mark("installed");
  await Promise.all([
    transport("api", routes.api),
    transport("model", routes.model),
    serve("api", 4000),
    serve("model", 18999),
  ]);
  const file = "/home/node/.openclaw/fixture-token";
  writeFileSync(file, token, { mode: 0o600, flag: "wx" });
  gateway = spawn(process.execPath, ["/opt/ocw/entrypoint.mjs", "node", "openclaw.mjs", "gateway"], {
    env: {
      ...process.env,
      OCW_API_URL: "http://127.0.0.1:4000",
      OCW_CELL_TOKEN_FILE: file,
      OCW_BUNDLED_PLUGINS: "none",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [gateway.stdout, gateway.stderr]) {
    const lines = createInterface({ input: stream });
    lines.on("line", (line) => {
      if (line.includes("agent channel connected")) mark("connected");
      const indicators = [
        [/EROFS|read-only file system/i, "readOnly"],
        [/no space left|ENOSPC/i, "space"],
        [/EACCES|permission denied|EPERM|operation not permitted/i, "permissions"],
        [/ERR_MODULE_NOT_FOUND|cannot find (package|module)/i, "dependency"],
        [/config rendered/i, "config"],
        [/gateway.+listening/i, "listening"],
        [/invalid configuration/i, "invalidConfig"],
        [/OCW_CELL_TOKEN_FILE does not exist/i, "tokenMissing"],
        [/policy|security.installPolicy/i, "policy"],
        [/fatal|exception|TypeError|SyntaxError|ReferenceError/i, "exception"],
        [/marketplace plugins: API unreachable/i, "bootUnavailable"],
        [/authentication failed|unauthorized|forbidden/i, "refused"],
        [/\.cache/i, "cache"],
        [/fatal error:|out of memory/i, "memory"],
      ];
      for (const [pattern, flag] of indicators) if (pattern.test(line)) mark(flag);
      if (/config invalid|invalid config/i.test(line)) mark("invalidConfig");
      if (/plugin.+failed|failed.+plugin/i.test(line)) mark("pluginFailure");
    });
  }
  gateway.on("exit", (code, signal) => {
    mark(signal ? "signal" : code === 1 ? "exitOne" : "exited");
    process.exitCode = 1;
    process.stdout.end(() => process.exit(1));
  });
}
const lines = createInterface({ input: process.stdin });
let started = false;
lines.on("line", (line) => {
  try {
    const frame = JSON.parse(line);
    if (!started) {
      started = true;
      if (!frame.bootstrap) throw Error();
      void start(frame.bootstrap).catch(() => process.exit(1));
    } else if (frame.mode) {
      if (frame.mode === "release") release?.();
      else if (frame.mode === "public") publicOnly = true;
      else if (frame.mode === "sessions") send({ sessions: sessionCount() });
      else mode = frame.mode;
      mark("accepted");
    } else if (frame.end) tunnels.get(frame.id)?.end();
    else if (frame.data) tunnels.get(frame.id)?.write(Buffer.from(frame.data, "base64"));
  } catch {
    process.exit(1);
  }
});
lines.once("close", () => {
  gateway?.kill();
  process.exit(0);
});
