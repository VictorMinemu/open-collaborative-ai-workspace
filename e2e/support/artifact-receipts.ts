// A single short-lived local pipe for each private proof. Only the runner
// holds the database connection. The test worker exchanges IDs and counts.
import { once } from "node:events";
import { chmodSync, existsSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { assertArtifactProof } from "./artifact-proof.ts";

const ids = {
  counts: ["sessionId", "operationId", "transferId", "artifactId", "ownerId", "recipientId"],
  chat: ["conversationId", "ownerId", "viewerId"],
  transfers: ["sessionId"],
  generations: ["conversationId", "requesterId"],
  isolate: ["userId", "tag"],
  release: ["userId", "tag"],
  expire: ["admissionId", "requesterId", "sessionId"],
} as const;
type Kind = keyof typeof ids;
type Params<K extends Kind> = Record<(typeof ids)[K][number], string>;
type Command = { [K in Kind]: { kind: K } & Params<K> }[Kind];
const counters = ["published", "created", "shared", "audit", "unsafe"] as const;
type Counts = Record<(typeof counters)[number], number>;
const chatCounters = ["generations", "queued", "usage"] as const;
type ChatCounts = Record<(typeof chatCounters)[number], number>;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Artifact observation failed");
}
function shape(input: unknown, names: readonly string[]): input is Record<string, unknown> {
  return (
    !!input &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.keys(input).length === names.length &&
    names.every((key) => Object.hasOwn(input, key))
  );
}
function command(input: unknown): asserts input is Command {
  check(
    input &&
      typeof input === "object" &&
      "kind" in input &&
      typeof input.kind === "string" &&
      Object.hasOwn(ids, input.kind),
  );
  const names = ids[input.kind as Kind];
  check(shape(input, ["kind", ...names]));
  const fields: Record<string, unknown> = input;
  for (const key of names) {
    const id = fields[key];
    check(typeof id === "string" && id.length === 36 && uuid.test(id));
  }
}
type Profile = "web" | "compose";
function profileOf(env: NodeJS.ProcessEnv): Profile {
  const profile = env.OCW_ART_PROFILE;
  check(profile === "web" || profile === "compose");
  return profile;
}
function allowed(profile: Profile, input: Command) {
  if (input.kind === "counts") return check(input.ownerId !== input.recipientId);
  if (input.kind === "chat") return check(profile === "compose" && input.ownerId !== input.viewerId);
  check(profile === "web");
}

function receipt(kind: Kind, value: unknown) {
  if (kind === "counts" || kind === "transfers" || kind === "generations" || kind === "chat") {
    const names = kind === "counts" ? counters : kind === "chat" ? chatCounters : ["count"];
    check(shape(value, names));
    for (const key of names) {
      const n = value[key];
      check(typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
    }
  } else check(shape(value, ["ok"]) && value.ok === true);
  return value;
}

function endpoint(root: string) {
  const path = join(root, "proof", "obs");
  check(Buffer.byteLength(path) < 104);
  return path;
}
async function read(socket: Socket): Promise<unknown> {
  socket.setTimeout(6000, () => socket.destroy());
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of socket) {
    bytes += chunk.length;
    check(bytes <= 1024);
    chunks.push(chunk);
  }
  check(socket.readableEnded);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function withArtifactObserver<T>(
  env: NodeJS.ProcessEnv,
  observe: (input: Command) => Promise<unknown>,
  run: () => Promise<T>,
) {
  const profile = profileOf(env);
  const proof = assertArtifactProof(profile, env);
  const path = endpoint(proof.root);
  check(!existsSync(path));
  const pending = new Set<Promise<void>>();
  const sockets = new Set<Socket>();
  async function serve(socket: Socket) {
    try {
      const message = await read(socket);
      check(
        shape(message, ["run", "input"]) &&
          message.run === proof.run &&
          assertArtifactProof(profile, env).run === proof.run,
      );
      command(message.input);
      allowed(profile, message.input);
      const result = receipt(message.input.kind, await observe(message.input));
      socket.end(JSON.stringify(result));
    } catch {
      socket.destroy();
    }
  }
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    const task = serve(socket);
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  server.listen(path);
  await once(server, "listening");
  try {
    chmodSync(path, 0o600);
    return await run();
  } finally {
    const closed = once(server, "close");
    server.close();
    for (const socket of sockets) socket.destroy();
    await Promise.all([closed, ...pending]);
  }
}

async function ask(kind: Kind, params: object) {
  const profile = profileOf(process.env);
  const proof = assertArtifactProof(profile);
  const input = { ...params, kind };
  command(input);
  allowed(profile, input);
  const socket = connect(endpoint(proof.root));
  try {
    socket.end(JSON.stringify({ run: proof.run, input }));
    return receipt(kind, await read(socket));
  } catch {
    throw new Error("Artifact observation failed");
  } finally {
    socket.destroy();
  }
}
export async function artifactChatCounts(ref: Params<"chat">): Promise<ChatCounts> {
  return (await ask("chat", ref)) as ChatCounts;
}
export async function artifactCounts(ref: Params<"counts">): Promise<Counts> {
  return (await ask("counts", ref)) as Counts;
}
export async function artifactGenerationCount(conversationId: string, requesterId: string): Promise<number> {
  return (await ask("generations", { conversationId, requesterId })).count as number;
}
export async function artifactTransferCount(sessionId: string): Promise<number> {
  return (await ask("transfers", { sessionId })).count as number;
}
export async function isolateArtifactActor(userId: string, tag: string) {
  await ask("isolate", { userId, tag });
}
export async function releaseArtifactActor(userId: string, tag: string) {
  await ask("release", { userId, tag });
}
export async function expireArtifactAdmission(ref: Params<"expire">) {
  await ask("expire", ref);
}
