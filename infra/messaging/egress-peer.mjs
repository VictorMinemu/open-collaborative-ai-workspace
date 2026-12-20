// Isolated replacement for DNS and the remote endpoint only. The policy parser and CONNECT proxy are production code.
import { readFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { createEgressProxy, EMPTY_POLICY, parseEgressPolicy } from "../../apps/sandboxd/src/egress/proxy.ts";

let policy = EMPTY_POLICY,
  originPort = 0;
const status = (msg) => process.stderr.write(JSON.stringify({ msg }) + "\n");
function reload() {
  policy = EMPTY_POLICY;
  let data;
  try {
    data = readFileSync("/run/ocw-egress/policy.json", "utf8");
  } catch {
    status("policy missing");
    return;
  }
  try {
    policy = parseEgressPolicy(JSON.parse(data));
    status("policy loaded");
  } catch {
    status("policy invalid");
  }
}
const bootstrap = net.createServer({ allowHalfOpen: true }, (socket) => {
  bootstrap.close();
  let input = "";
  socket.on("data", (b) => {
    input += b;
    if (input.length > 16384) socket.destroy();
  });
  socket.on("end", () => {
    const server = https.createServer(JSON.parse(input), (req, res) => {
      if (req.socket.servername !== "mmg.whatsapp.net") return res.writeHead(403).end();
      if (req.url === "/mms/md-app-state/redirect.enc")
        return res.writeHead(302, { location: "https://mmg.whatsapp.net/mms/md-app-state/proof.enc" }).end();
      return req.url === "/mms/md-app-state/proof.enc"
        ? res.writeHead(200).end("verified")
        : res.writeHead(403).end();
    });
    input = "";
    server.on("upgrade", (req, client) => {
      if (
        req.socket.servername !== "web.whatsapp.com" ||
        req.headers.origin !== "https://web.whatsapp.com" ||
        req.url !== "/ws/chat?ED=dGVzdA"
      )
        return client.destroy();
      client.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
    server.listen(0, "127.0.0.1", () => {
      originPort = server.address().port;
      socket.end("ok");
    });
  });
});
bootstrap.listen(9885, "127.0.0.1");
const proxy = createEgressProxy({
  policies: () => policy,
  lookup: async (host) => {
    if (!originPort || !["web.whatsapp.com", "mmg.whatsapp.net"].includes(host))
      throw Error("Unauthorised test destination");
    return [{ address: "93.184.216.34", family: 4 }];
  },
  connect: (ip, port) => {
    if (!originPort || ip !== "93.184.216.34" || port !== 443) throw Error("Unpinned destination");
    return net.connect(originPort, "127.0.0.1");
  },
  log: () => process.exit(1),
});
process.on("SIGHUP", reload);
process.on("SIGTERM", () => process.exit(0));
proxy.listen(3128, "0.0.0.0", reload);
