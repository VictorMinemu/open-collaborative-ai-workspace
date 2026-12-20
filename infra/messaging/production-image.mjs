// The deployment image and the synthetic peer are distinct. This proof starts
// the unmodified entrypoint on a read-only, network-disabled Docker runtime.
// It never authorizes a start frame, creates auth material or opens a socket.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { globSync, readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { verifyPinnedRelease } from "./package-review.mjs";
import { cli, ensure, load } from "./smoke-env.mjs";

const dockerfile = "apps/messaging-whatsapp/Dockerfile";
const imageName = (id) => "ocw-messaging-whatsapp:review-" + id;
export function imageIdentity() {
  const hash = createHash("sha256");
  const paths = readFileSync(dockerfile + ".dockerignore", "utf8")
    .trim()
    .split("\n");
  const exclude = paths.filter((line) => line !== "**" && !line.startsWith("!"));
  const sources = [
    dockerfile,
    dockerfile + ".dockerignore",
    ...paths.filter((line) => line.startsWith("!")).flatMap((line) => globSync(line.slice(1), { exclude })),
  ];
  for (const file of [...new Set(sources)].sort()) {
    hash.update(file).update("\0").update(readFileSync(file)).update("\0");
  }
  return hash.digest("hex");
}
export function runtimeMatches(config, id) {
  return (
    config.User === "10003:10003" &&
    config.WorkingDir === "/app" &&
    isDeepStrictEqual(config.Entrypoint, ["node", "/app/worker.mjs"]) &&
    config.Labels?.["ocw.messaging.review"] === id &&
    config.Env?.includes("NODE_ENV=production") === true &&
    config.Env.every((s) => /^(PATH|NODE_VERSION|YARN_VERSION|NODE_ENV)=/.test(s)) &&
    !config.Cmd?.length &&
    !Object.keys(config.Volumes ?? {}).length &&
    !Object.keys(config.ExposedPorts ?? {}).length
  );
}
export function imageCheckArgs(id) {
  return [
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=384m",
    "--memory-swap=384m",
    "--cpus=0.75",
    "--pids-limit=64",
    "--log-driver=none",
    "-i",
    imageName(id),
  ];
}
async function startup(id, bootstrap) {
  const { answerGrant, brokerGrant, sendBootstrap, wire } = await load(
    "../../packages/contracts/src/messaging-wire.ts",
  );
  const child = spawn("docker", imageCheckArgs(id), { stdio: "pipe", timeout: 25000 });
  let output = 0,
    errors = 0,
    installed = 0;
  const exit = once(child, "close");
  child.stderr.on("data", (b) => {
    errors += b.length;
  });
  try {
    if (bootstrap) {
      const io = Duplex.from({ readable: child.stdout, writable: child.stdin });
      const lease = { organizationId: randomUUID(), linkId: randomUUID(), writer: randomUUID(), epoch: 1 };
      const key = randomBytes(32).toString("hex");
      const { boot } = answerGrant(
        key,
        brokerGrant(key, "open", lease, Date.now() + 45000),
        "http://172.24.0.2:3128",
      );
      await sendBootstrap(io, boot);
      const controller = wire(io, boot, "controller");
      controller.handle(async (frame) => {
        if (frame.kind === "ready" && frame.available) installed++;
        else errors++;
        return { kind: "ack" };
      });
    } else {
      child.stdout.on("data", (b) => {
        output += b.length;
      });
      child.stdin.end();
    }
    const [code] = await exit;
    ensure(code === 1 && installed === Number(bootstrap) && output === 0 && errors === 0);
  } finally {
    if (child.exitCode === null) child.kill();
  }
}
export async function productionImage(build = false) {
  verifyPinnedRelease();
  const id = imageIdentity();
  const image = imageName(id);
  if (build) {
    const node = /^FROM (node:24\.[\w.-]+@sha256:[0-9a-f]{64}) AS runtime$/m.exec(
      readFileSync(dockerfile, "utf8"),
    )?.[1];
    ensure(node);
    cli("docker", ["image", "inspect", node, "--format", "{{.Id}}"]);
    cli(
      "docker",
      ["build", "--pull=false", "--label", "ocw.messaging.review=" + id, "-t", image, "-f", dockerfile, "."],
      { timeout: 300000 },
    );
  }
  const config = JSON.parse(cli("docker", ["image", "inspect", image, "--format", "{{json .Config}}"]));
  ensure(runtimeMatches(config, id));
  await startup(id, false);
  await startup(id, true);
  return image;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  ensure(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === "--build"));
  await productionImage(process.argv[2] === "--build");
  console.log("Production image passed both offline startup controls.");
}
