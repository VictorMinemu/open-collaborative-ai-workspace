import { request } from "node:http";
import { type BrokerGrant, brokerGrant, verifyAnswer, type Wire, wire } from "@ocw/contracts/messaging-wire";
import type { Env } from "../../config/env";
import type { SecretReference, SecretStore } from "../../lib/secret-store";
import type { Lease } from "./leases";

const reference: SecretReference = { provider: "env", key: "OCW_MESSAGING_TOKEN" };
type Broker = { url: string; token: string };
export function resolveBroker(env: Pick<Env, "OCW_MESSAGING_URL">, store: SecretStore): Broker | null {
  if (!env.OCW_MESSAGING_URL) return null;
  const token = store.resolveSync(reference);
  if (env.OCW_MESSAGING_URL !== "http://sandboxd:8090" || token.length < 32)
    throw new Error("Messaging broker is unavailable");
  return { url: env.OCW_MESSAGING_URL, token };
}
export type WorkerLink = { wire: Wire; renew: (until: number) => Promise<void> };
export type ConnectWorker = (lease: Lease, until: number) => Promise<WorkerLink>;
function connect(b: Broker, g: BrokerGrant, previous?: Wire) {
  return new Promise<Wire>((resolve, reject) => {
    const op = previous ? "renew" : "open";
    const req = request(`${b.url}/messaging/${op}`, {
      method: "POST",
      agent: false,
      headers: {
        "X-OCW-Grant": Buffer.from(JSON.stringify(g)).toString("base64url"),
        ...(!previous ? { Connection: "Upgrade", Upgrade: "ocw-messaging-v1" } : {}),
        "Content-Length": "0",
      },
    });
    function fail() {
      clearTimeout(timeout);
      req.destroy();
      previous?.close();
      reject(new Error("Worker link unavailable"));
    }
    const timeout = setTimeout(fail, 20000).unref();
    const verify = (header: unknown) => {
      if (typeof header !== "string" || header.length > 2048) throw new Error("Missing broker proof");
      return verifyAnswer(b.token, g, JSON.parse(Buffer.from(header, "base64url").toString("utf8")));
    };
    req.once("upgrade", (response, socket, head) => {
      try {
        if (previous || response.statusCode !== 101 || response.headers.upgrade !== "ocw-messaging-v1")
          throw new Error();
        const boot = verify(response.headers["x-ocw-answer"]);
        clearTimeout(timeout);
        if (head.length) socket.unshift(head);
        resolve(wire(socket, boot, "controller"));
      } catch {
        socket.destroy();
        fail();
      }
    });
    req.once("response", (response) => {
      response.resume();
      try {
        if (!previous || response.statusCode !== 204) throw new Error();
        verify(response.headers["x-ocw-answer"]);
        previous.renew(g.until);
        clearTimeout(timeout);
        resolve(previous);
      } catch {
        fail();
      }
    });
    req.once("error", fail);
    req.end();
  });
}
export function workerConnector(b: Broker): ConnectWorker {
  return async (lease, until) => {
    const socket = await connect(b, brokerGrant(b.token, "open", lease, until));
    return {
      wire: socket,
      renew: async (next) => {
        await connect(b, brokerGrant(b.token, "renew", lease, next), socket);
      },
    };
  };
}
