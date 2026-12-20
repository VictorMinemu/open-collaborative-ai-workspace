// Node-only, same-device transport. FD 3 is an anonymous duplex pipe inherited
// by the supervised child alone. There is no endpoint in the control socket.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Duplex } from "node:stream";
import { z } from "zod";
import { FolderAuthorityReply, FolderAuthorityRequest } from "./folder-native";
import { FolderSha256 } from "./folder-policy";
import { canonicalJson } from "./tool-approvals";

const windowMs = 5_000;
const envelope = { launch: z.uuid(), id: z.uuid(), digest: FolderSha256 };
const challenge = { ...envelope, nonce: FolderSha256, deadline: z.int().positive() };
const Challenge = z.strictObject(challenge);
type Challenge = z.infer<typeof Challenge>;
const Request = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("begin"), ...envelope, tag: FolderSha256 }),
  z.strictObject({
    type: z.literal("authorize"),
    ...challenge,
    body: FolderAuthorityRequest,
    tag: FolderSha256,
  }),
]);
const Response = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("challenge"), ...challenge, tag: FolderSha256 }),
  z.strictObject({ type: z.literal("reply"), ...challenge, body: FolderAuthorityReply, tag: FolderSha256 }),
]);
export function folderDigest(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}
function sign(token: string, data: { launch: string }) {
  const key = createHmac("sha256", token)
    .update("ocw.local-folder.launch.v1\0" + data.launch)
    .digest();
  try {
    return createHmac("sha256", key)
      .update("ocw.local-folder.pipe.v1\0" + canonicalJson(data))
      .digest("hex");
  } finally {
    key.fill(0);
  }
}
function verify(token: string, input: { launch: string; tag: string }) {
  const { tag, ...data } = input;
  if (!timingSafeEqual(Buffer.from(tag, "hex"), Buffer.from(sign(token, data), "hex"))) throw unavailable();
}
function send<T extends { launch: string }>(pipe: Duplex, token: string, data: T) {
  const message = JSON.stringify({ ...data, tag: sign(token, data) }) + "\n";
  if (pipe.destroyed || Buffer.byteLength(message) > 8 * 1024 * 1024) throw unavailable();
  pipe.write(message);
}
function unavailable() {
  return new Error("Folder channel unavailable");
}
function listen(pipe: Duplex, read: (v: unknown) => void, close: () => void) {
  let buffer = "";
  pipe.setEncoding("utf8");
  pipe.on("data", (chunk: string) => {
    try {
      buffer += chunk;
      if (buffer.length > 8 * 1024 * 1024) throw unavailable();
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        read(JSON.parse(line));
      }
    } catch {
      pipe.destroy();
    }
  });
  pipe.on("error", () => pipe.destroy());
  pipe.once("close", close);
  pipe.once("end", () => pipe.destroy());
}
function fields(v: Challenge): Challenge {
  const { launch, id, nonce, digest, deadline } = v;
  return Challenge.parse({ launch, id, nonce, digest, deadline });
}
export function serveFolderChannel(
  pipe: Duplex,
  token: string,
  handle: (input: FolderAuthorityRequest) => Promise<FolderAuthorityReply>,
  closed: () => void = () => {},
) {
  let launch: string | undefined;
  const open = new Map<string, Challenge>();
  listen(
    pipe,
    (raw) => {
      const message = Request.parse(raw);
      verify(token, message);
      launch ??= message.launch;
      if (message.launch !== launch) throw unavailable();
      const { id, digest } = message;
      if (message.type === "begin") {
        for (const [key, v] of open) if (Date.now() > v.deadline) open.delete(key);
        if (open.has(id) || open.size >= 8) throw unavailable();
        const current = {
          launch,
          id,
          digest,
          nonce: randomBytes(32).toString("hex"),
          deadline: Date.now() + windowMs,
        };
        open.set(id, current);
        send(pipe, token, { type: "challenge", ...current });
        return;
      }
      const expected = open.get(id);
      open.delete(id);
      if (
        !expected ||
        Date.now() > expected.deadline ||
        folderDigest(expected) !== folderDigest(fields(message)) ||
        folderDigest(message.body) !== digest
      )
        throw unavailable();
      void handle(message.body)
        .then((body) =>
          send(pipe, token, { type: "reply", ...expected, body: FolderAuthorityReply.parse(body) }),
        )
        .catch(() => {
          if (!pipe.destroyed)
            send(pipe, token, { type: "reply", ...expected, body: { kind: "refused", code: "unavailable" } });
        })
        .catch(() => pipe.destroy());
    },
    () => {
      open.clear();
      closed();
    },
  );
  return () => pipe.destroy();
}
export type FolderChannel = ReturnType<typeof folderChannel>;
export function folderChannel(pipe: Duplex, token: string) {
  const launch = randomUUID();
  type Pending = {
    resolve: (r: FolderAuthorityReply) => void;
    reject: () => void;
    body: FolderAuthorityRequest;
    trusted: () => boolean;
    proof?: Challenge;
  };
  const pending = new Map<string, Pending>();
  listen(
    pipe,
    (raw) => {
      const message = Response.parse(raw);
      verify(token, message);
      const p = pending.get(message.id);
      if (!p || message.launch !== launch || message.digest !== folderDigest(p.body)) throw unavailable();
      if (!p.trusted()) {
        p.reject();
        return;
      }
      if (message.type === "challenge") {
        if (p.proof || Date.now() > message.deadline || message.deadline > Date.now() + windowMs)
          throw unavailable();
        p.proof = fields(message);
        send(pipe, token, { type: "authorize", ...p.proof, body: p.body });
        return;
      }
      if (!p.proof || folderDigest(p.proof) !== folderDigest(fields(message))) throw unavailable();
      p.resolve(message.body);
    },
    () => {
      for (const p of pending.values()) p.reject();
      pending.clear();
    },
  );
  return {
    close: () => pipe.destroy(),
    request(input: FolderAuthorityRequest, trusted: () => boolean): Promise<FolderAuthorityReply> {
      return new Promise((resolve, reject) => {
        if (pipe.destroyed || !trusted() || pending.size >= 8) throw unavailable();
        const body = FolderAuthorityRequest.parse(input);
        const id = randomUUID(),
          digest = folderDigest(body);
        const timer = setTimeout(() => {
          pending.get(id)?.reject();
        }, 120_000);
        function done() {
          pending.delete(id);
          clearTimeout(timer);
        }
        pending.set(id, {
          body,
          trusted,
          resolve: (r) => {
            done();
            resolve(r);
          },
          reject: () => {
            done();
            reject(unavailable());
          },
        });
        try {
          send(pipe, token, { type: "begin", launch, id, digest });
        } catch {
          pending.get(id)?.reject();
        }
      });
    },
  };
}
