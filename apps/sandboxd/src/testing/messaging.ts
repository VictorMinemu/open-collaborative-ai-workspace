import { randomBytes, randomUUID } from "node:crypto";
import { duplexPair } from "node:stream";
import { readBootstrap } from "@ocw/contracts/messaging-wire";
import type { Docker } from "../docker";
import type { MessagingConfig } from "../messaging";

export const secret = randomBytes(32).toString("hex");
export const scope = () => ({
  organizationId: randomUUID(),
  writer: randomUUID(),
  linkId: randomUUID(),
  epoch: 1,
});
type Item = {
  Id: string;
  Name: string;
  Labels: Record<string, string>;
  User?: string;
  HostConfig?: unknown;
  State?: { Running: boolean };
};
export function brokerFixture() {
  const nodes = new Map<string, Item>(),
    networks = new Map<string, Item>();
  const steps: string[] = [];
  let block = false;
  const docker: Docker = {
    async request(method, path, body) {
      const url = new URL(path, "http://test");
      const [, area, id, action] = url.pathname.split("/");
      const list = area === "containers" ? nodes : networks;
      const match = [...list.values()].find((v) => v.Id === id || v.Name.replace(/^\//, "") === id);
      if (method === "GET" && (!id || id === "json")) return { status: 200, body: [...list.values()] };
      if (method === "GET")
        return match
          ? { status: 200, body: { ...match, Config: { Labels: match.Labels } } }
          : { status: 404, body: null };
      if (method === "DELETE" && match) {
        list.delete(match.Name.replace(/^\//, ""));
        return { status: 204, body: null };
      }
      if (id === "create") {
        const spec = body as Item;
        const name = url.searchParams.get("name") ?? spec.Name;
        if (list.has(name)) return { status: 409, body: null };
        const item = {
          ...spec,
          Id: randomBytes(32).toString("hex"),
          Name: list === nodes ? "/" + name : name,
          State: { Running: false },
        };
        list.set(name, item);
        return { status: 201, body: { Id: item.Id } };
      }
      if (match?.State && action === "start") {
        steps.push("start");
        match.State.Running = true;
        return { status: 204, body: null };
      }
      if (match?.State && action === "stop") {
        steps.push("stop");
        if (!block) match.State.Running = false;
        return { status: block ? 500 : 204, body: null };
      }
      return { status: 404, body: null };
    },
    async hijack() {
      steps.push("attach");
      const [a, b] = duplexPair();
      void readBootstrap(b).catch(() => {});
      return a;
    },
    async stream() {
      throw new Error("No stream");
    },
  };
  const config: MessagingConfig = {
    docker,
    ns: "unit-msg",
    image: "ocw-messaging-whatsapp:unit",
    token: secret,
    runtime: async () => "runc",
    egress: {
      attach: async () => {
        steps.push("grant");
        return "172.23.0.2";
      },
      detachNetwork: async () => {
        steps.push("detach");
      },
    },
  };
  return {
    config,
    nodes,
    networks,
    steps,
    holdStop(value: boolean) {
      block = value;
    },
  };
}
