import { execFileSync } from "node:child_process";
import { createCipheriv, generateKeyPairSync, randomBytes, randomFillSync, randomUUID } from "node:crypto";
import { request as forward } from "node:http";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { open, type Sealed, seal } from "./lib/crypto";
import { createEnvFileSecretStore } from "./lib/secret-store";
import { createObjectStorage, type ObjectStorageEnv } from "./modules/artifact/storage";
import { startTestStorage, TEST_BUCKET } from "./testing-storage";

// A one-day loopback leaf, trusted only by this synthetic host. No TLS material on disk.
function certificate() {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  });
  const cert = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-new",
      "-key",
      "/dev/stdin",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { input: key, stdio: ["pipe", "pipe", "ignore"] },
  );
  return { key, cert };
}

/** Model the Compose proxy. Preserve the signed public Host and only forward object bytes.
 * The internal connection is HTTP. Refuse customer key headers before that hop. */
export async function startArtifactStorage() {
  if (process.env.NODE_ENV !== "test") throw Error("Test process required");
  const tls = certificate();
  const garage = await startTestStorage();
  const upstream = new URL(garage.endpoint);
  const counts = { puts: 0, refused: 0, unexpectedHeaders: 0 };
  let hold: { reached: PromiseWithResolvers<void>; resume: PromiseWithResolvers<void> } | undefined;
  const server = createServer(tls, (incoming, outgoing) => {
    const unexpected = Object.keys(incoming.headers).filter(
      (name) => !["host", "content-length", "content-type", "connection"].includes(name),
    );
    counts.unexpectedHeaders += unexpected.length;
    if (incoming.method !== "PUT" || !incoming.url?.startsWith(`/${TEST_BUCKET}/`) || unexpected.length > 0) {
      counts.refused++;
      outgoing.writeHead(403).end();
      return;
    }
    counts.puts++;
    const put = forward(
      upstream,
      {
        method: "PUT",
        path: incoming.url,
        headers: {
          host: incoming.headers.host,
          "content-length": incoming.headers["content-length"],
          "content-type": incoming.headers["content-type"],
        },
      },
      (reply) => {
        reply.resume();
        outgoing.writeHead(reply.statusCode ?? 502).end();
      },
    );
    put.on("error", () => outgoing.writeHead(502).end());
    incoming.on("aborted", () => put.destroy());
    const gate = hold;
    hold = undefined;
    if (gate) {
      gate.reached.resolve();
      void gate.resume.promise.then(() => incoming.pipe(put));
    } else {
      incoming.pipe(put);
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch {
    await garage.stop();
    throw Error("Unable to bind artifact test proxy");
  }
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env: ObjectStorageEnv = {
    OCW_S3_ENDPOINT: garage.endpoint,
    OCW_S3_PUBLIC_URL: origin,
    OCW_S3_BUCKET: TEST_BUCKET,
    OCW_S3_REGION: "garage",
    OCW_S3_ACCESS_KEY_ID: garage.env.OCW_S3_ACCESS_KEY_ID!,
  };
  const secrets = createEnvFileSecretStore(garage.env);
  return {
    env,
    secrets,
    counts,
    origin,
    ca: Buffer.from(tls.cert),
    objects: () => createObjectStorage(env, secrets)!,
    // A real signed request has reached the proxy. Delay only its body so a cleanup pass can run.
    holdNextPut() {
      if (hold) throw Error("PUT already held");
      hold = { reached: Promise.withResolvers<void>(), resume: Promise.withResolvers<void>() };
      return { reached: hold.reached.promise, resume: hold.resume.resolve };
    },
    put(url: string, bytes: Uint8Array, type: string, trusted = true) {
      if (new URL(url).origin !== origin) throw Error("Unexpected upload origin");
      return new Promise<number>((resolve, reject) => {
        const req = request(
          url,
          {
            method: "PUT",
            agent: false,
            ca: trusted ? tls.cert : [],
            headers: { "content-type": type, "content-length": bytes.byteLength },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", () => reject(Error("Protected upload failed")));
        req.end(bytes);
      });
    },
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await garage.stop();
    },
  };
}

/** Synthetic custody only. Drop the root to simulate a lost key. No plaintext key is persisted. */
export function fixtureArtifactKeys() {
  const root = randomBytes(32);
  const records = new Map<string, Sealed>();
  return {
    async put(aad: string, key: Buffer) {
      const id = randomUUID();
      records.set(id, seal(root, key.toString("base64"), aad));
      return id;
    },
    async get(aad: string, id: string) {
      const entry = records.get(id);
      if (!entry) throw Error("Key unavailable");
      return Buffer.from(open(root, entry, aad), "base64");
    },
    async remove(id: string) {
      records.delete(id);
    },
    rotate() {
      randomFillSync(root);
    },
    destroy() {
      root.fill(0);
      records.clear();
    },
  };
}

/** Independent synthetic host encoder for the ADR-0095 wire format. */
export function encryptArtifact(key: Buffer, aad: string, bytes: Uint8Array) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([Buffer.of(1), nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}
