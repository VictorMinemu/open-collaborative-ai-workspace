import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  base,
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
async function installedImage({ run, ns }) {
  const file = await readFile("infra/openclaw/Dockerfile", "utf8");
  const pin = /^ARG OPENCLAW_IMAGE=(ghcr.io\/openclaw\/openclaw:2026\.9\.7-slim@sha256:[0-9a-f]{64})/m.exec(
    file,
  )?.[1];
  ensure(pin);
  const prebuilt = "ocw-openclaw:local";
  const layers = (tag) => JSON.parse(docker("image", "inspect", tag, "--format", "{{json .RootFS.Layers}}"));
  const baseLayers = layers(pin),
    installed = layers(prebuilt);
  ensure(installed.length > baseLayers.length && baseLayers.every((digest, i) => installed[i] === digest));
  const dir = join(run, "isolated-cell");
  await mkdir(dir, { mode: 0o700 });
  cli(
    "pnpm",
    [
      "--filter",
      "@ocw/openclaw-channel",
      "exec",
      "tsc",
      "-p",
      "tsconfig.build.json",
      "--outDir",
      join(dir, "plugin/dist"),
    ],
    { env: { PATH: process.env.PATH, HOME: process.env.HOME, GOMAXPROCS: "2" } },
  );
  for (const name of ["package.json", "openclaw.plugin.json"])
    await cp("apps/openclaw-channel/" + name, join(dir, "plugin", name));
  for (const name of ["entrypoint.mjs", "render-config.mjs", "install-policy.mjs"])
    await cp("infra/openclaw/" + name, join(dir, name));
  await cp("infra/messaging/cell-entry.mjs", join(dir, "cell-entry.mjs"));
  const image = "ocw-openclaw:" + ns;
  cli(
    "docker",
    [
      "build",
      "--pull=false",
      "--network=none",
      "-q",
      "-t",
      image,
      "--label",
      "ocw.namespace=" + ns,
      "-f",
      "-",
      dir,
    ],
    {
      input: `FROM ${prebuilt}
# The host runner can compile with umask 077. The unprivileged node user
# needs to traverse the plugin tree and read the compiled files.
COPY --chown=root:root --chmod=u=rwX,go=rX plugin /opt/ocw/openclaw-channel
COPY --chown=root:root --chmod=0644 *.mjs /opt/ocw/
ENTRYPOINT ["node","/opt/ocw/cell-entry.mjs"]
`,
    },
  );
  const result = layers(image);
  ensure(installed.every((digest, i) => result[i] === digest));
  return image;
}

function runningCell({ ns }, image) {
  const name = ns + "-cell";
  const values = { api: Number(process.env.OCW_E2E_API_PORT), model: Number(process.env.OCW_E2E_FAKE_PORT) };
  const sockets = new Map(),
    counts = new Map(),
    sessions = [];
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--pull=never",
      "--network=none",
      "--log-driver=none",
      "--name",
      name,
      "--label",
      "ocw.namespace=" + ns,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--user",
      "node",
      "--init",
      "--tmpfs",
      "/home/node/.openclaw:uid=1000,gid=1000,mode=0700,size=160m",
      "--tmpfs",
      "/home/node/.cache:uid=1000,gid=1000,mode=0700,size=96m",
      "--tmpfs",
      "/home/node/.config:uid=1000,gid=1000,mode=0700,size=16m",
      "--tmpfs",
      "/tmp:uid=1000,gid=1000,mode=0700,size=224m",
      "--read-only",
      "--cpus=2",
      "--memory=2200m",
      image,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  const event = (key) => counts.set(key, (counts.get(key) ?? 0) + 1);
  const send = (data) => child.stdin.write(JSON.stringify(data) + "\n");
  child.once("exit", () => event("exit"));
  child.once("error", () => event("exit"));
  child.stdin.on("error", () => event("exit"));
  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => {
    try {
      const frame = JSON.parse(line);
      if (typeof frame.state === "string") {
        event(frame.state);
        return;
      }
      if (Number.isSafeInteger(frame.sessions)) {
        sessions.push(frame.sessions);
        return;
      }
      const id = frame.id;
      ensure(Number.isSafeInteger(id) && id > 0);
      if (frame.service) {
        ensure(
          (frame.service === "api" || frame.service === "model") && !sockets.has(id) && sockets.size < 48,
        );
        const socket = createConnection(values[frame.service], "127.0.0.1");
        sockets.set(id, socket);
        socket.on("data", (data) => {
          if (!send({ id, data: data.toString("base64") })) {
            socket.pause();
            child.stdin.once("drain", () => socket.resume());
          }
        });
        socket.once("error", () => socket.destroy());
        socket.once("close", () => {
          sockets.delete(id);
          send({ id, end: true });
        });
      } else if (frame.data) sockets.get(id)?.write(Buffer.from(frame.data, "base64"));
      else if (frame.end) sockets.get(id)?.end();
    } catch {
      event("invalid");
    }
  });
  send({ bootstrap: process.env.OCW_CELL_TOKEN });
  const count = (key) => counts.get(key) ?? 0;
  const wait = (key, n = 1, ms = 15000) =>
    waitUntil(() => {
      ensure(!count("exit") && !count("invalid"));
      return count(key) >= n;
    }, ms);
  const command = async (mode) => {
    const expected = count("accepted") + 1;
    send({ mode });
    await wait("accepted", expected);
  };
  return {
    count,
    wait,
    command,
    async sessions() {
      const n = sessions.length + 1;
      await command("sessions");
      ensure(sessions.length === n);
      return sessions.at(-1);
    },
    async inspect() {
      await wait("installed", 1, 15000);
      const info = JSON.parse(
        docker(
          "inspect",
          name,
          "--format",
          "[{{json .HostConfig.NetworkMode}},{{json .HostConfig.LogConfig.Type}},{{json .HostConfig.PortBindings}},{{json .Mounts}},{{json .Config.User}},{{json .HostConfig.ReadonlyRootfs}}]",
        ),
      );
      ensure(
        info[0] === "none" &&
          info[1] === "none" &&
          Object.keys(info[2] ?? {}).length === 0 &&
          info[3].every((m) => m.Type === "tmpfs") &&
          info[4] === "node" &&
          info[5] === true,
      );
    },
    summary() {
      return [
        "readOnly",
        "space",
        "permissions",
        "dependency",
        "config",
        "listening",
        "tokenMissing",
        "policy",
        "exception",
        "bootUnavailable",
        "refused",
        "cache",
        "memory",
        "signal",
        "exitOne",
        "exited",
        "installed",
        "authenticated",
        "stream",
        "connected",
        "internal",
        "canary",
        "post",
        "pluginFailure",
        "invalidConfig",
        "invalid",
        "exit",
        "claim",
        "generate",
        "replay",
        "lost",
        "privileged",
      ]
        .filter((k) => count(k) > 0)
        .join(", ");
    },
    async close() {
      child.stdin.end();
      for (const socket of sockets.values()) socket.destroy();
      if (child.exitCode === null) {
        await waitUntil(() => child.exitCode !== null, 5000).catch(() => {
          if (docker("ps", "-q", "--filter", "label=ocw.namespace=" + ns))
            docker("stop", "--time", "2", name);
        });
      }
      ensure(!docker("ps", "-q", "--filter", "label=ocw.namespace=" + ns));
    },
  };
}

async function createBot(admin) {
  const created = await admin.post("/api/v1/agents", {
    data: {
      name: "Service " + randomUUID().slice(0, 10),
      description: "Ticket desk",
      instructions: "PRIVATE_CANARY",
      modelProvider: "mock",
      modelId: "mock-1",
    },
  });
  ensure(created.ok());
  return (await created.json()).id;
}
async function internalFootprint(env, agent) {
  const result = await env.asSuperuser(
    `select count(*)::int as turns,
 count(*) filter(where done_at is not null)::int as completed,
 coalesce(sum(tool_calls),0)::int as tools,
 (select count(*)::int from app.work_sessions) as work,
 (select count(*)::int from app.agent_turns t join app.messaging_generations g on g.event_id=t.event_id where g.agent_id=$1) as overlaps
 from app.agent_turns where agent_id=$1`,
    [agent],
  );
  ensure(result.rows.length === 1);
  return result.rows[0];
}
async function internalControl(env, agentId, cell) {
  const { admin } = env;
  await waitUntil(async () => {
    const r = await admin.get("/api/v1/agents");
    return r.ok() && (await r.json()).agents.some((a) => a.id === agentId && a.status === "ready");
  }, 60000);
  const dm = await admin.post(`/api/v1/agents/${agentId}/dm`);
  ensure(dm.ok());
  const { dmId } = await dm.json();
  ensure(
    (
      await admin.post(`/api/v1/conversations/${dmId}/messages`, {
        data: { body: "Check reception availability" },
      })
    ).ok(),
  );
  await cell.wait("canary", 1, 85000);
  await cell.wait("post", 1, 60000);
  await waitUntil(async () => (await internalFootprint(env, agentId)).completed === 1, 30000);
}
async function enable(admin, id, token, agentId) {
  const url = base + "/" + id;
  const rev = async () => (await findLink(admin, id)).revision;
  const response = await admin.post(url + "/telegram", { data: { token, expectedRevision: await rev() } });
  ensure(response.ok());
  await waitLink(admin, id, "connected");
  const scope = {
    name: "Reception",
    purpose: "Ticket information",
    instructions: "Ticket information is available at reception.",
    languages: ["en"],
    topics: ["ticket", "tickets"],
    model: { provider: "mock", backend: "mock", modelId: "mock-1" },
    zone: "UTC",
    windows: Array.from({ length: 7 }, (_, day) => ({ day, start: "00:00", end: "24:00" })),
    contactLimit: 3,
    accountLimit: 12,
    contactMicroEur: 1000,
    accountMicroEur: 2000,
  };
  const profile = await admin.post(url + "/profiles", {
    data: { agentId, expectedRevision: await rev(), scope },
  });
  ensure(profile.ok());
  ensure(
    (
      await admin.patch(url + "/automatic", { data: { expectedRevision: await rev(), automatic: true } })
    ).ok(),
  );
}

export async function runCellSmoke() {
  let step = "preflight",
    admin,
    cell,
    id;
  try {
    const env = await smokeEnv();
    admin = env.admin;
    ensure(
      process.env.OCW_BUNDLED_PLUGINS === "none" &&
        process.env.OCW_MOCK_MODEL_BASE_URL === "http://127.0.0.1:18999/v1",
    );
    const { peer } = await load("../../e2e/support/messaging-control.ts");
    const { ledger } = await load("../../e2e/support/messaging-ledger.ts");
    step = "local pinned plugin";
    const image = await installedImage(env);
    step = "synthetic profile";
    const agent = await createBot(admin);
    step = "network isolation";
    cell = runningCell(env, image);
    await cell.inspect();
    step = "gateway subscription";
    // The network-isolated image cold-starts the entire gateway on two CPUs.
    // Keep the operation, replay, and stopped-turn deadlines separate from that startup.
    await cell.wait("authenticated", 1, 210000);
    await cell.wait("stream", 1, 30000);
    step = "internal positive control";
    await internalControl(env, agent, cell);
    step = "internal session baseline";
    const baseline = await internalFootprint(env, agent);
    ensure(baseline.turns === 1 && baseline.completed === 1 && baseline.overlaps === 0);
    const initial = await cell.sessions();
    const internal = cell.count("internal");
    step = "public profile";
    const bot = await peer.bot();
    id = await makeLink(admin, "telegram");
    await enable(admin, id, bot.token, agent);
    await cell.command("public");
    step = "stop before admission and generation";
    for (const [slot, mode] of ["claim", "generate"].entries()) {
      const n = cell.count("paused") + 1;
      await cell.command(mode);
      await peer.events(bot.id, ["ticket"], slot + 1);
      await cell.wait("paused", n);
      await peer.events(bot.id, ["baja"], slot + 1);
      await waitUntil(async () => (await ledger(id)).suppressed === n);
      await cell.command("release");
      await waitUntil(async () => {
        const r = await ledger(id);
        return r.stopped === n && r.held === 0;
      });
    }
    ensure((await peer.modelStats()).calls === 0 && (await peer.stats(bot.id)).sends === 0);
    step = "offline claim";
    const retries = cell.count("replay"),
      streams = cell.count("stream");
    await cell.command("outage");
    await peer.events(bot.id, ["ticket"], 3);
    await cell.wait("outage");
    await cell.command("lose");
    step = "replay and dropped response";
    await cell.wait("lost", 1, 30000);
    await cell.wait("stream", streams + 2, 30000);
    await cell.wait("replay", retries + 2, 30000);
    await waitUntil(async () => (await ledger(id)).submitted === 1);
    step = "independent counts";
    const r = await ledger(id),
      model = await peer.modelStats(),
      transport = await peer.stats(bot.id);
    ensure(
      model.calls === 1 &&
        model.leaks === 0 &&
        model.held === 0 &&
        r.charged === 1 &&
        r.attempted === 1 &&
        r.submitted === 1 &&
        r.queued === 0 &&
        r.unsafeAudits === 0 &&
        r.held === 0,
    );
    ensure(
      transport.sends === 1 && transport.disclosures === 1 && r.modelAudits === 1 && r.deliveryAudits === 1,
    );
    step = "session isolation";
    const after = await internalFootprint(env, agent);
    ensure(
      after.turns === baseline.turns &&
        after.completed === 1 &&
        after.overlaps === 0 &&
        after.work === baseline.work &&
        after.tools === baseline.tools,
    );
    ensure(
      cell.count("privileged") === 0 &&
        cell.count("internal") === internal &&
        (await cell.sessions()) === initial,
    );
    const proof = {
      isolated: true,
      installed: true,
      authenticated: true,
      internalCanary: true,
      publicLeaks: model.leaks,
      calls: model.calls,
      usage: r.charged,
      submissions: transport.sends,
      replay: true,
      stopped: true,
      offline: true,
      lostResponse: true,
      noTools: true,
      noSession: true,
    };
    await change(admin, id, "disconnect", { revoke: true });
    id = null;
    await cell.close();
    cell = null;
    await saveProof("cell", proof);
    return proof;
  } catch {
    throw Error(`Messaging cell proof failed during ${step} (${cell?.summary() ?? "preparation"})`);
  } finally {
    if (id) await change(admin, id, "disconnect", { revoke: true }).catch(() => {});
    if (cell) await cell.close();
    if (admin) await admin.dispose();
  }
}
