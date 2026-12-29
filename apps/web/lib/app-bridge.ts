import {
  APP_LIMITS,
  AppKey,
  type AppRow,
  AppRowPage,
  AppServiceReply,
  AppServiceTool,
  Id,
} from "@ocw/contracts";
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
  upload(path: string, bytes: Blob): Promise<unknown>;
  /** Asks the person before it saves an original. */
  save(file: { path: string; name: string }): Promise<void>;
  /** Asks the person before it opens anything. */
  open(url: string): Promise<void>;
  openWork(sessionId: string): void;
  download(file: { name: string; text: string; type: string }): Promise<void>;
  /** Asks the person whether the app may use a connected service with an account of theirs. */
  allowService(key: string): Promise<boolean>;
  /** Shows the person exactly what is sent. */
  confirmCall(call: ServiceCall): Promise<boolean>;
  ready(): void;
  problem(report: { message: string; line?: number }): void;
}

export type ServiceCall = NonNullable<AppServiceReply["confirm"]>;

type Port = Pick<MessagePort, "onmessage" | "postMessage" | "close">;

/** Calls an app may have in flight. */
export const MAX_WAITING = 64;
const MAX_PROBLEMS = 10;
/** Allow, confirm, and once more for something that changed meanwhile. */
const MAX_ASKED = 4;
export const CHANGES_EVERY_MS = 1000;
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
const Replied = AppRowPage.pick({ files: true });

const idOf = (value: unknown, what = "row") => {
  const id = Id.safeParse(value);
  if (!id.success) throw bad(`This needs the id of a ${what}.`);
  return id.data;
};
const fileOf = (value: unknown) => idOf(value, "file");
function webAddress(value: unknown): string {
  const url = typeof value === "string" && value.length <= 4000 ? URL.parse(value) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password)
    throw bad("Only web addresses can be opened.");
  return url.href;
}
const fileName = (name: unknown) =>
  String(name ?? "")
    .replace(/[/\\:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/^[. ]+/, "")
    .trim()
    .slice(0, 120);
function textFile({ name, text, type }: Args) {
  if (typeof text !== "string" || text.length > MAX_DOWNLOAD) throw bad("The file is empty or too large.");
  return {
    name: fileName(name) || "file.txt",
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
  // The names the API gave, so what is saved never takes one the app made up.
  const names = new Map<string, string>();
  // The sessions it gave, the only ones an app can open.
  const sessions = new Set<string>();
  const known = (value: unknown) => {
    const found = Replied.safeParse(value);
    if (found.success) for (const { id, name } of found.data.files) names.set(id, name);
    const { rows, row } = value as { rows?: unknown; row?: unknown };
    for (const r of Array.isArray(rows) ? rows : [row]) {
      const session = Id.safeParse((r as Partial<AppRow> | undefined)?.work?.session);
      if (session.success) sessions.add(session.data);
    }
    return value;
  };
  const send = (value: unknown) => {
    if (!closed) port.postMessage(value);
  };

  /**
   * ADR-0173: what needs the person's word is asked by this page, and only it knows the hash that says yes: the frame
   * never hears of it, and nothing the frame sends is passed on as one.
   */
  async function callService({ key, tool, args }: Args) {
    const name = AppKey.safeParse(key);
    const called = AppServiceTool.safeParse(tool);
    if (!name.success || !called.success) throw bad("This needs a service of the app and one of its tools.");
    let confirm: string | undefined;
    for (let asked = 0; asked < MAX_ASKED; asked++) {
      const reply = AppServiceReply.parse(
        await host.request("POST", `${base}/services/${name.data}/call`, {
          tool: called.data,
          arguments: args ?? {},
          ...(confirm ? { confirm } : {}),
        }),
      );
      if (reply.status === "ok") {
        if (reply.isError)
          throw new Refused("service_error", reply.text.slice(0, 1000) || "The service failed.");
        return { text: reply.text, truncated: reply.truncated };
      }
      if (reply.status === "allow") {
        if (await host.allowService(name.data)) continue;
        throw new Refused("not_allowed", "You have not let this app use that service.");
      }
      if (reply.status !== "confirm" || !reply.confirm)
        throw new Refused(reply.code ?? "refused", reply.message || "The service cannot be used here.");
      if (!(await host.confirmCall(reply.confirm))) throw new Refused("cancelled", "Nothing was sent.");
      confirm = reply.confirm.hash;
    }
    throw new Refused("refused", "This changed while you looked at it. Try again.");
  }

  // A Map, so no inherited name is ever an operation.
  const operations = new Map<string, { writes?: true; run: (args: Args) => Promise<unknown> }>([
    ["list", { run: async (args) => known(await host.request("POST", `${base}/query`, args)) }],
    ["summary", { run: (args) => host.request("POST", `${base}/summary`, args) }],
    [
      "get",
      {
        run: async ({ collection, id }) => {
          const key = AppKey.safeParse(collection);
          if (!key.success) throw bad("This needs the name of a collection.");
          return known(await host.request("GET", `${base}/rows/${key.data}/${idOf(id)}`));
        },
      },
    ],
    ["add", { writes: true, run: async (args) => known(await host.request("POST", `${base}/rows`, args)) }],
    [
      "update",
      {
        writes: true,
        run: async ({ id, version, values }) =>
          known(await host.request("PATCH", `${base}/rows/${idOf(id)}`, { version, values })),
      },
    ],
    [
      "remove",
      {
        writes: true,
        run: async ({ id, version }) => host.request("POST", `${base}/rows/${idOf(id)}/remove`, { version }),
      },
    ],
    ["people", { run: async () => host.request("GET", `${base}/people`) }],
    [
      "upload",
      {
        run: async ({ name, data }) => {
          if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > APP_LIMITS.fileBytes)
            throw bad("A file can have up to 25 MB.");
          const query = new URLSearchParams({ name: fileName(name) || "file" });
          const stored = await host.upload(`${base}/files?${query}`, new Blob([data]));
          known({ files: [stored] });
          return stored;
        },
      },
    ],
    [
      "picture",
      {
        run: async ({ id, size }) =>
          host.request(
            "GET",
            `${base}/files/${fileOf(id)}/picture?size=${size === "large" ? "large" : "thumb"}`,
          ),
      },
    ],
    [
      "save",
      {
        run: async ({ id }) => {
          const file = fileOf(id);
          return host.save({ path: `${base}/files/${file}/download`, name: names.get(file) ?? "file" });
        },
      },
    ],
    ["open", { run: async ({ url }) => host.open(webAddress(url)) }],
    [
      "work",
      {
        run: async ({ id }) => {
          const session = idOf(id, "session");
          if (!sessions.has(session)) throw bad("This row has no session you can open.");
          host.openWork(session);
        },
      },
    ],
    ["service", { run: callService }],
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

  // What other people do arrives at most once a second: a busy app must not ask all day long.
  const heard = new Set<string>();
  let pause: ReturnType<typeof setTimeout> | undefined;
  const tell = () => {
    pause = undefined;
    if (!heard.size) return;
    send({ changed: [...heard] });
    heard.clear();
    pause = setTimeout(tell, CHANGES_EVERY_MS);
  };

  return {
    /** Rows of these collections changed; `*` is every collection. */
    changed(collections: string[]) {
      for (const c of collections) heard.add(c);
      if (!pause) tell();
    },
    theme: (look: AppLook) => send(look),
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(pause);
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
