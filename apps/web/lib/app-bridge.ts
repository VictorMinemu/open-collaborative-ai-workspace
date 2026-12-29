import { AppKey, type AppPerson, Id } from "@ocw/contracts";
import { ApiRequestError } from "./api";

/**
 * ADR-0173: the host end of the one port a made app has. The app is somebody's code in a sealed frame, so nothing it
 * sends is trusted: it names one of these operations, every path is built here from checked ids, and the API decides
 * each request as the person who has the app open.
 */

export interface AppBridgeHost {
  appId: string;
  versionId: string;
  request(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<unknown>;
  people(): Promise<AppPerson[]>;
  /** Asks the person before it opens anything. */
  open(url: string): Promise<void>;
  download(file: { name: string; text: string; type: string }): Promise<void>;
  ready(): void;
  problem(report: { message: string; line?: number }): void;
}

type Port = Pick<MessagePort, "onmessage" | "postMessage" | "close">;

/** Calls an app may have in flight. */
export const MAX_WAITING = 64;
const MAX_PROBLEMS = 10;
const MAX_DOWNLOAD = 5 * 1024 * 1024;
const TYPES = ["text/csv", "text/plain", "application/json"];

type Args = Record<string, unknown>;
class Refused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
const bad = (message: string) => new Refused("invalid_call", message);
const idOf = (value: unknown) => {
  const id = Id.safeParse(value);
  if (!id.success) throw bad("This needs the id of a row.");
  return id.data;
};
function webAddress(value: unknown): string {
  const url = typeof value === "string" && value.length <= 4000 ? URL.parse(value) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password)
    throw bad("Only web addresses can be opened.");
  return url.href;
}
function textFile({ name, text, type }: Args) {
  if (typeof text !== "string" || text.length > MAX_DOWNLOAD) throw bad("The file is empty or too large.");
  const clean = String(name ?? "")
    .replace(/[/\\:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/^[. ]+/, "")
    .trim()
    .slice(0, 120);
  return {
    name: clean || "file.txt",
    text,
    type: TYPES.includes(String(type)) ? String(type) : "text/plain",
  };
}

/** The person's light or dark and accent, as CSS colours. */
export type AppLook = { theme: "light" | "dark"; accent?: string; onAccent?: string };

export function createAppBridge(port: Port, host: AppBridgeHost) {
  const base = `/api/v1/apps/${Id.parse(host.appId)}`;
  let closed = false;
  let waiting = 0;
  const problems = new Set<string>();
  const send = (value: unknown) => {
    if (!closed) port.postMessage(value);
  };

  // A Map, so no inherited name is ever an operation.
  const operations = new Map<string, { writes?: true; run: (args: Args) => Promise<unknown> }>([
    ["list", { run: (args) => host.request("POST", `${base}/query`, args) }],
    ["summary", { run: (args) => host.request("POST", `${base}/summary`, args) }],
    [
      "get",
      {
        run: async ({ collection, id }) => {
          const key = AppKey.safeParse(collection);
          if (!key.success) throw bad("This needs the name of a collection.");
          return host.request("GET", `${base}/rows/${key.data}/${idOf(id)}`);
        },
      },
    ],
    ["add", { writes: true, run: (args) => host.request("POST", `${base}/rows`, args) }],
    [
      "update",
      {
        writes: true,
        run: async ({ id, version, values }) =>
          host.request("PATCH", `${base}/rows/${idOf(id)}`, { version, values }),
      },
    ],
    [
      "remove",
      {
        writes: true,
        run: async ({ id, version }) => host.request("POST", `${base}/rows/${idOf(id)}/remove`, { version }),
      },
    ],
    ["people", { run: async () => ({ people: await host.people() }) }],
    ["open", { run: async ({ url }) => host.open(webAddress(url)) }],
    ["download", { run: async (args) => host.download(textFile(args)) }],
  ]);

  function report(args: Args) {
    const message = typeof args.message === "string" ? args.message.trim().slice(0, 500) : "";
    if (!message || problems.has(message) || problems.size >= MAX_PROBLEMS) return;
    problems.add(message);
    const { line } = args;
    host.problem({ message, ...(Number.isInteger(line) && Number(line) > 0 ? { line: Number(line) } : {}) });
  }

  async function answer(id: number, op: string, args: Args) {
    const operation = operations.get(op);
    if (!operation) return send({ id, error: { code: "invalid_call", message: "Unknown operation." } });
    if (waiting >= MAX_WAITING)
      return send({ id, error: { code: "too_many_calls", message: "The app asks for too much at once." } });
    waiting++;
    try {
      const value = await operation.run(args);
      send({ id, value: value ?? null });
      if (operation.writes) send({ changed: ["*"] });
    } catch (error) {
      send({ id, error: refusal(error) });
    } finally {
      waiting--;
    }
  }

  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (closed || typeof data !== "object" || data === null) return;
    const { id, op, args } = data as { id?: unknown; op?: unknown; args?: unknown };
    if (!Number.isInteger(id) || typeof op !== "string") return;
    const given = typeof args === "object" && args !== null ? (args as Args) : {};
    if (op === "ready") return host.ready();
    if (op === "problem") return report(given);
    void answer(id as number, op, given);
  };

  return {
    /** `*` is every collection. */
    changed: (collections: string[]) => send({ changed: collections }),
    theme: (look: AppLook) => send(look),
    close() {
      if (closed) return;
      closed = true;
      port.onmessage = null;
      port.close();
    },
  };
}
export type AppBridge = ReturnType<typeof createAppBridge>;

function refusal(error: unknown) {
  if (error instanceof Refused) return { code: error.code, message: error.message };
  if (!(error instanceof ApiRequestError))
    return { code: "failed", message: "That did not work. Try again." };
  const list = (error.details as { problems?: unknown } | undefined)?.problems;
  const problems = Array.isArray(list) ? list.filter((p) => typeof p === "string") : [];
  return { code: error.code, message: error.message, ...(problems.length ? { problems } : {}) };
}
