import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { productionImage } from "./production-image.mjs";
import {
  change,
  cli,
  ensure,
  findLink,
  load,
  makeLink,
  saveProof,
  smokeEnv,
  waitLink,
  waitUntil,
} from "./smoke-env.mjs";

const docker = (...args) => cli("docker", args);
const sandbox = (file) => load("../../apps/sandboxd/src/" + file + ".ts");
const own = (labels, ns) => labels?.["ocw.namespace"] === ns;
const labels = (ns) => ["--filter", "label=ocw.namespace=" + ns];
const list = (ns, kind = "container") =>
  docker(kind, "ls", kind === "network" ? "-q" : "-aq", ...labels(ns), "--no-trunc")
    .split("\n")
    .filter(Boolean);
async function images({ ns, run }, cert) {
  const worker = await productionImage();
  const image = "ocw-messaging-whatsapp:" + ns;
  const proxy = "ocw-sandbox-egress:" + ns;
  const dir = join(run, "isolated-images");
  await mkdir(dir, { mode: 0o700 });
  const runtime = await readFile("apps/messaging-whatsapp/Dockerfile", "utf8");
  const node = /^FROM (node:24\.[\w.-]+@sha256:[0-9a-f]{64}) AS runtime/m.exec(runtime)?.[1];
  ensure(node && runtime.includes('ENTRYPOINT ["node", "/app/worker.mjs"]'));
  // Fail before Docker builds if the exact reviewed runtime is not local.
  docker("image", "inspect", node, "--format", "{{.Id}}");
  const bundle = (entry, name) =>
    cli(
      "apps/messaging-whatsapp/node_modules/.bin/esbuild",
      [
        entry,
        "--bundle",
        "--platform=node",
        "--format=esm",
        "--target=node24",
        "--legal-comments=none",
        "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
        "--outfile=" + join(dir, name),
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          GOMAXPROCS: "2",
          NODE_PATH: resolve("apps/messaging-whatsapp/node_modules"),
        },
      },
    );
  const build = (name, file, extra = []) =>
    cli(
      "docker",
      [
        "build",
        "--pull=false",
        "--network=none",
        "--label",
        "ocw.namespace=" + ns,
        "-q",
        "-t",
        name,
        ...extra,
        "-f",
        "-",
        dir,
      ],
      { input: file, timeout: 75000 },
    );
  bundle("infra/messaging/peer-entry.mjs", "peer.mjs");
  await writeFile(join(dir, "fixture.crt"), cert);
  build(image, await readFile("infra/messaging/Dockerfile.peer", "utf8"), [
    "--build-arg",
    "WORKER=" + worker,
  ]);
  bundle("infra/messaging/egress-peer.mjs", "proxy.mjs");
  // BuildKit applies COPY's mode to intermediate directories as well. Create /app
  // separately so the unprivileged process can traverse it while the file stays read-only.
  build(
    proxy,
    `FROM ${node}
 WORKDIR /app
 COPY --chmod=0444 proxy.mjs /app/proxy.mjs
 USER 10002:10002
 ENTRYPOINT ["node","/app/proxy.mjs"]
 `,
  );
  return { image, proxy };
}
function observer(env, broker) {
  const { token, port } = env;
  const expected = Buffer.from("Bearer " + token);
  let stalled = null,
    release = null,
    fenced = 0,
    committed = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/messaging/renew") return broker.renewRequest(req, res);
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (
      req.method !== "POST" ||
      req.url !== "/fixture/observe" ||
      auth.length !== expected.length ||
      !timingSafeEqual(auth, expected)
    )
      return res.writeHead(403).end();
    try {
      let raw = "";
      for await (const c of req) {
        raw += c;
        if (raw.length > 200) throw Error();
      }
      const data = JSON.parse(raw);
      if (data.id === stalled?.id && data.epoch === stalled.epoch) {
        if (data.stage === "write")
          await new Promise((resolve) => {
            release = resolve;
          });
        if (data.stage === "committed") committed++;
        if (data.stage === "fenced") fenced++;
      }
      res.writeHead(204).end();
    } catch {
      res.writeHead(400).end();
    }
  });
  return {
    server,
    start: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      }),
    pause: (id, epoch) => {
      stalled = { id, epoch };
    },
    held: () => !!release,
    unblock: () => release?.(),
    refused: () => fenced === 1 && committed === 0,
  };
}
function networkDriver(env, original) {
  const ranges = new Map();
  const states = new Set();
  const record = (key, value) => {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 999)
      states.add(key + value);
  };
  const prefix = `10.${253 - Math.floor(env.block / 256)}.${env.block % 256}`;
  return {
    ...original,
    summary: () => [...states].join(", "),
    async hijack(path, body) {
      try {
        return await original.hijack(path, body);
      } catch (e) {
        states.add(path.startsWith("/exec/") ? "exec refused" : "attach refused");
        throw e;
      }
    },
    async request(method, path, data, options) {
      if (method === "POST" && path === "/networks/create") {
        ensure(own(data.Labels, env.ns));
        if (!ranges.has(data.Name)) ranges.set(data.Name, 32 + 16 * ranges.size);
        ensure(ranges.get(data.Name) < 224);
        // The proxy also stays offline. Use private space reserved to this run when Docker's pools are full.
        data = {
          ...data,
          Internal: true,
          IPAM: { Config: [{ Subnet: `${prefix}.${ranges.get(data.Name)}/28` }] },
          Options: { ...data.Options, "com.docker.network.bridge.gateway_mode_ipv4": "isolated" },
        };
      }
      const response = await original.request(method, path, data, options);
      if (path.endsWith("/exec")) record("exec ", response.status);
      if (path.startsWith("/exec/") && path.endsWith("/json")) record("exec exit ", response.body?.ExitCode);
      if (path.startsWith("/containers/") && path.endsWith("/json") && response.body?.State) {
        const state = response.body.State;
        if (state.Status === "exited") record("worker exit ", state.ExitCode);
        if (state.OOMKilled) states.add("memory");
      }
      return response;
    },
  };
}
async function inspect(d, ns, id) {
  const name = `ocw-${ns}-wa-${id}`;
  const r = await d.request("GET", "/containers/" + name + "/json");
  const c = r.body;
  ensure(r.status === 200 && c.State.Running && c.Config.User === "10003:10003" && own(c.Config.Labels, ns));
  const meta = c.Config.Labels;
  ensure(
    meta["ocw.messaging"] === "1" &&
      meta["ocw.kind"] === "messaging" &&
      meta["ocw.link"] === id &&
      meta["ocw.org"] &&
      Number(meta["ocw.epoch"]) > 0,
  );
  ensure(!Object.keys(meta).some((k) => /secret|token|credential|auth|key/i.test(k)));
  ensure(!c.Config.Env.some((s) => /TOKEN|PASSWORD|SECRET|OCW_|KEY/.test(s.split("=")[0])));
  const h = c.HostConfig;
  ensure(
    h.ReadonlyRootfs &&
      !h.Privileged &&
      h.CapDrop.length === 1 &&
      h.CapDrop[0] === "ALL" &&
      h.Memory === 384 * 1024 * 1024 &&
      h.MemorySwap === h.Memory &&
      h.NanoCpus === 750000000 &&
      h.PidsLimit === 64 &&
      h.LogConfig.Type === "none" &&
      h.SecurityOpt.some((x) => x.startsWith("no-new-privileges")) &&
      !h.PublishAllPorts &&
      !Object.keys(h.PortBindings ?? {}).length &&
      !Object.keys(c.NetworkSettings.Ports ?? {}).length &&
      c.Mounts.every((m) => m.Type === "tmpfs" && m.Destination === "/tmp") &&
      Object.keys(c.NetworkSettings.Networks).length === 1,
  );
  const network = h.NetworkMode;
  const networkInfo = (await d.request("GET", "/networks/" + network)).body;
  ensure(
    network === name + "-net" &&
      networkInfo.Internal &&
      own(networkInfo.Labels, ns) &&
      Object.keys(networkInfo.Containers).length === 2 &&
      networkInfo.Options["com.docker.network.bridge.gateway_mode_ipv4"] === "isolated",
  );
  const endpoint = c.NetworkSettings.Networks[network];
  ensure(endpoint.IPAddress && endpoint.NetworkID === networkInfo.Id);
  const proxy = Object.entries(networkInfo.Containers)
    .find(([key]) => key !== c.Id)?.[1]
    ?.IPv4Address.split("/")[0];
  ensure(proxy);
  return {
    name,
    ip: endpoint.IPAddress,
    proxy,
    network,
    epoch: Number(meta["ocw.epoch"]),
    org: meta["ocw.org"],
  };
}
async function networkProof(a, b) {
  const probe = `const net=require("node:net");const socket=net.connect(+process.argv[2],process.argv[1]);socket.on("connect",()=>{socket.destroy();process.stdout.write("reachable")});socket.on("error",()=>process.stdout.write("closed"));socket.setTimeout(1600,()=>{socket.destroy();process.stdout.write("closed")})`;
  const reaches = (from, to, port) =>
    docker("exec", from.name, "node", "-e", probe, to, String(port)) === "reachable";
  // A positive local control on B makes the negative inter-worker assertion meaningful.
  docker(
    "exec",
    "-d",
    b.name,
    "node",
    "-e",
    'require("node:net").createServer(s=>s.end()).listen(9857,"0.0.0.0");setTimeout(()=>process.exit(0),12000)',
  );
  await waitUntil(() => reaches(b, b.ip, 9857));
  ensure(!reaches(a, b.ip, 9857));
  ensure(!reaches(a, a.proxy, 443) && !reaches(a, b.proxy, 3128));
  const forbidden = `const http=require("node:http"); const run=host=>new Promise((resolve,reject)=>{
 const req=http.request({hostname:process.argv[1],port:3128,path:host+":443",method:"CONNECT",agent:false});
 req.on("connect",(r,s)=>{s.destroy();r.statusCode===403?resolve():reject()});req.on("error",reject);req.end();
 }); (async()=>{for(const h of ["api","sandboxd","169.254.169.254","mirror.mmg.whatsapp.net","web.whatsapp.com.example",process.argv[2]])await run(h);process.stdout.write("denied")})().catch(()=>process.exit(1));`;
  ensure(docker("exec", a.name, "node", "-e", forbidden, a.proxy, b.ip) === "denied");
}
function startOrigin(container, tls) {
  const start = `const s=require("node:net").connect(9885,"127.0.0.1");s.on("connect",()=>process.stdin.pipe(s));s.pipe(process.stdout);s.on("error",()=>process.exit(1))`;
  const answer = cli("docker", ["exec", "-i", container, "node", "-e", start], {
    input: JSON.stringify(tls),
    timeout: 5000,
  });
  ensure(answer === "ok");
}
async function stored(env, id) {
  const r = await env.asSuperuser(
    `select l.epoch, l.key_revision as revision,
 (select count(*)::int from app.messaging_credentials c where c.link_id=l.id) as sealed
 from app.messaging_links l where l.id=$1`,
    [id],
  );
  return r.rows[0];
}
async function orphan(d, broker, ns, org) {
  const id = randomUUID(),
    network = "ocw-" + ns + "-wa-" + id + "-net";
  const result = await d.request("POST", "/networks/create", {
    Name: network,
    Driver: "bridge",
    Labels: {
      "ocw.namespace": ns,
      "ocw.kind": "messaging",
      "ocw.messaging": "1",
      "ocw.link": id,
      "ocw.epoch": "3",
      "ocw.org": org,
    },
  });
  ensure(result.status === 201);
  await broker.sweep();
  ensure((await d.request("GET", "/networks/" + network)).status === 404);
}
async function clean(d, ns) {
  for (const id of list(ns)) {
    const c = (await d.request("GET", "/containers/" + id + "/json")).body;
    ensure(own(c.Config.Labels, ns));
    if (c.State.Running) await d.request("POST", "/containers/" + id + "/stop?t=3");
    await d.request("DELETE", "/containers/" + id);
  }
  for (const id of list(ns, "network")) {
    const n = (await d.request("GET", "/networks/" + id)).body;
    ensure(own(n.Labels, ns));
    await d.request("DELETE", "/networks/" + id);
  }
  ensure(!list(ns).length && !list(ns, "network").length);
}
export async function runBrokerSmoke() {
  const env = await smokeEnv();
  const { admin, ns, token } = env;
  ensure(process.env.OCW_E2E_MESSAGING_BROKER === "1");
  let step = "local prerequisites";
  let d, broker, egress, observerLink;
  const links = [];
  try {
    ensure(!list(ns).length && !list(ns, "network").length);
    ensure(Number(docker("version", "--format", "{{.Server.Version}}").split(".")[0]) >= 26);
    const { createDocker } = await sandbox("docker");
    const { createMessagingBroker, registerMessagingBroker } = await sandbox("messaging");
    const { createEgress } = await sandbox("egress-attach");
    const { egressNames } = await sandbox("spec");
    const { ephemeralCertificate } = await load("./tls-fixture.ts");
    const tls = ephemeralCertificate();
    step = "offline image assembly";
    const { image, proxy } = await images(env, tls.cert);
    d = networkDriver(env, createDocker({ socketPath: env.socketPath }));
    let logs = 0;
    egress = createEgress({
      docker: d,
      ns,
      messaging: true,
      image: proxy,
      onEvent: () => {
        logs++;
      },
    });
    broker = createMessagingBroker({ docker: d, ns, token, image, egress, runtime: async () => "runc" });
    observerLink = observer(env, broker);
    registerMessagingBroker(observerLink.server, broker);
    step = "broker startup";
    await observerLink.start();
    step = "egress startup";
    await egress.ensure();
    step = "local TLS bootstrap";
    startOrigin(egressNames(ns).container, tls);
    step = "first worker handshake";
    const a = await makeLink(admin);
    links.push(a);
    await change(admin, a, "pair", { acknowledgeRisk: true });
    const initial = await waitLink(admin, a, "connected");
    const saved = await stored(env, a);
    ensure(initial.masked && saved.sealed >= 2);
    const first = await inspect(d, ns, a);
    step = "second worker handshake";
    const b = await makeLink(admin);
    links.push(b);
    await change(admin, b, "pair", { acknowledgeRisk: true });
    await waitLink(admin, b, "connected");
    const second = await inspect(d, ns, b);
    ensure(
      first.network !== second.network &&
        first.ip !== second.ip &&
        list(ns).length === 3 &&
        egress.entries().length === 2,
    );
    step = "network isolation and local TLS";
    await networkProof(first, second);
    ensure(!logs);
    step = "orphaned network cleanup";
    await orphan(d, broker, ns, first.org);
    step = "fenced credential update";
    observerLink.pause(a, first.epoch);
    ensure((await d.request("POST", `/containers/${first.name}/kill?signal=USR2`)).status === 204);
    await waitUntil(observerLink.held, 5000);
    const disconnect = change(admin, a, "disconnect", { revoke: false });
    await waitUntil(async () => (await stored(env, a)).epoch > first.epoch, 6000);
    observerLink.unblock();
    await disconnect;
    await waitUntil(observerLink.refused, 6000);
    const stale = await stored(env, a);
    ensure(stale.sealed === saved.sealed && stale.revision === saved.revision);
    await waitUntil(async () => (await d.request("GET", "/networks/" + first.network)).status === 404);
    step = "durable reconnect";
    await change(admin, a, "reconnect");
    const restarted = await waitLink(admin, a, "connected");
    ensure(restarted.masked === initial.masked && (await inspect(d, ns, a)).epoch > first.epoch);
    ensure((await inspect(d, ns, b)).epoch === second.epoch);
    step = "local revocation";
    await change(admin, a, "disconnect", { revoke: true });
    await waitLink(admin, a, "disconnected");
    ensure((await stored(env, a)).sealed === 0 && !(await findLink(admin, a)).canReconnect);
    step = "controller loss";
    await broker.close();
    await waitLink(admin, b, "attention");
    ensure(list(ns).length === 1 && !egress.entries().length);
    await change(admin, b, "disconnect", { revoke: true });
    ensure((await stored(env, b)).sealed === 0 && !logs);
    step = "cleanup";
  } catch (error) {
    // Never print dynamic Docker errors, provider data or runner output.
    const fixed = new Set([
      "cannot create the egress proxy",
      "cannot start the egress proxy",
      "cannot create the egress network",
      "cannot inspect the egress network",
      "cannot follow the egress proxy",
      "cannot signal the egress proxy",
      "cannot write the egress policy",
      "the egress proxy did not reload its policy",
      "the egress proxy refused its policy",
      "cannot list bot networks",
      "the Docker daemon is unavailable",
    ]);
    throw Error(
      "Messaging broker proof failed during " +
        step +
        (fixed.has(error.message) ? " (" + error.message + ")" : "") +
        " [" +
        (d?.summary() ?? "") +
        "]",
    );
  } finally {
    observerLink?.unblock();
    for (const id of links) {
      const current = await findLink(admin, id).catch(() => null);
      if (current && current.status !== "disconnected")
        await change(admin, id, "disconnect", { revoke: true }).catch(() => {});
    }
    await broker?.close().catch(() => {});
    observerLink?.server.closeAllConnections();
    observerLink?.server.close();
    egress?.close();
    await admin.dispose();
    if (d) await clean(d, ns);
  }
  const proof = {
    accounts: 2,
    controllers: 2,
    scopedNetworks: 2,
    inspected: true,
    productionImage: true,
    pinnedOffline: true,
    recovered: true,
    pendingWriteFenced: true,
    localRevocation: true,
    orphanCleaned: true,
    controllerLost: true,
    controlTls: true,
    deniedDirect: true,
    deniedRedirect: true,
    deniedSibling: true,
    deniedPlatform: true,
    deniedAlternate: true,
    noDecisionLog: true,
    noWorkers: true,
  };
  await saveProof("broker", proof);
  return proof;
}
