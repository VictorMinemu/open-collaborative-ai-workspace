import {
  miniAppLimits as limits,
  type MiniAppCall,
  MiniAppClose,
  MiniAppHello,
  MiniAppInit,
  MiniAppInvalidate,
  type MiniAppPage,
  type MiniAppProjection,
  MiniAppReply,
  MiniAppRequest,
  type MiniAppResult,
  matchesAppField,
  sameAppScope,
} from "@ocw/contracts";

type Handshake = Pick<MessageEvent<unknown>, "source" | "origin" | "data" | "ports">;
export type ChannelEnd = "close" | "failed";
export type AppDispatch = (request: MiniAppRequest, signal: AbortSignal) => Promise<MiniAppResult>;
type ChannelOptions = Omit<MiniAppInit, "kind" | "abi"> & {
  source: () => Window | null;
  dispatch?: AppDispatch;
  ready?: () => void;
  closed: (end: ChannelEnd) => void;
};
export function callable(c: MiniAppProjection, call: MiniAppCall) {
  const has = (field: string) => c.fields.some((f) => f.id === field);
  const field = (id: string) => c.fields.find((f) => f.id === id);
  switch (call.op) {
    case "ocw.db.subscribe":
    case "ocw.db.unsubscribe":
      return c.operations.includes("subscribe");
    case "ocw.db.get":
      return c.operations.includes("get") && (!call.fields || call.fields.every(has));
    case "ocw.db.query": {
      const { sort, count, fields, where } = call.query;
      return (
        c.operations.includes("query") &&
        (!fields || fields.every(has)) &&
        (!count || c.operations.includes("count")) &&
        (!sort || has(sort.field)) &&
        (!where ||
          where.every((p) => {
            const f = field(p.field);
            return (
              !!f &&
              (p.op === "missing" || (p.op === "month" ? f.type === "date" : matchesAppField(f, p.value)))
            );
          }))
      );
    }
    case "ocw.db.delete":
      return c.operations.includes("delete");
    case "ocw.db.create":
    case "ocw.db.update": {
      if (!c.operations.includes(call.op === "ocw.db.create" ? "create" : "update")) return false;
      if (
        call.op === "ocw.db.update" &&
        !call.unset.every((key) => field(key)?.writable && !field(key)?.required)
      )
        return false;
      return Object.entries(call.values).every(([key, value]) => {
        const f = field(key);
        return f?.writable && matchesAppField(f, value);
      });
    }
  }
}
function safePage(c: MiniAppProjection, page: MiniAppPage, fields?: string[]) {
  return (
    (page.count === undefined || c.operations.includes("count")) &&
    page.rows.every((row) =>
      Object.entries(row.values).every(([name, value]) => {
        const f = c.fields.find((item) => item.id === name);
        return f && (!fields || fields.includes(name)) && matchesAppField(f, value);
      }),
    )
  );
}
export function compatible(c: MiniAppProjection, call: MiniAppCall, result: MiniAppResult) {
  if (result.kind === "error") return true;
  switch (call.op) {
    case "ocw.db.subscribe":
    case "ocw.db.unsubscribe":
      return result.kind === "subscription" && result.active === (call.op === "ocw.db.subscribe");
    case "ocw.db.get":
      return (
        result.kind === "page" &&
        result.rows.length <= 1 &&
        result.rows.every((row) => row.id === call.id) &&
        safePage(c, result, call.fields)
      );
    case "ocw.db.query":
      return (
        result.kind === "page" &&
        (!call.query.limit || result.rows.length <= call.query.limit) &&
        (result.count === undefined || !!call.query.count) &&
        safePage(c, result, call.query.fields)
      );
    default:
      return result.kind === "saved" && (call.op === "ocw.db.create" || result.id === call.id);
  }
}

/** Each instance owns precisely one frame navigation. Retire synchronously before any caller cleanup. */
export function createMiniAppChannel(options: ChannelOptions) {
  const { correlation, mode, snapshot, theme } = options;
  const { scope } = snapshot;
  const header = { abi: 1, correlation, scope } as const;
  const abort = new AbortController();
  const lifetime = abort.signal;
  let port: MessagePort | undefined,
    loaded = false,
    started = false,
    seq = 0,
    calls = 0;
  let recent: number[] = [];
  const timer = setTimeout(fail, limits.handshakeMs);
  function retire(end?: ChannelEnd) {
    if (lifetime.aborted) return;
    abort.abort();
    clearTimeout(timer);
    if (port) {
      port.onmessage = null;
      port.onmessageerror = null;
      port.close();
      port = undefined;
    }
    if (end) options.closed(end);
  }
  function fail() {
    retire("failed");
  }
  function active(data: { correlation: string; scope: typeof scope }) {
    return data.correlation === correlation && sameAppScope(scope, data.scope);
  }
  async function receive(event: MessageEvent<unknown>) {
    if (lifetime.aborted) return;
    if (event.ports.length > 0) {
      for (const transfer of event.ports) transfer.close();
      return fail();
    }
    if (!started || !port) return fail();
    const close = MiniAppClose.safeParse(event.data);
    if (close.success && active(close.data)) return retire("close");
    const message = MiniAppRequest.safeParse(event.data);
    if (
      !message.success ||
      !active(message.data) ||
      message.data.seq !== seq + 1 ||
      !options.dispatch ||
      mode !== "live"
    )
      return fail();
    const request = message.data;
    const c = snapshot.collections.find((item) => item.alias === request.call.alias);
    const now = Date.now();
    recent = recent.filter((t) => t > now - 60_000);
    if (!c || !callable(c, request.call) || calls >= limits.calls || recent.length >= limits.startsPerMinute)
      return fail();
    calls++;
    seq++;
    recent.push(now);
    const sender = port;
    try {
      const result = await options.dispatch(request, lifetime);
      if (lifetime.aborted || sender !== port) return;
      const reply = MiniAppReply.safeParse({ ...header, kind: "reply", seq: request.seq, result });
      if (!reply.success || !compatible(c, request.call, reply.data.result)) return fail();
      sender.postMessage(reply.data);
    } catch {
      fail();
    } finally {
      calls--;
    }
  }
  function begin() {
    if (!port || !loaded || started || lifetime.aborted) return;
    const init = MiniAppInit.safeParse({ abi: 1, kind: "init", correlation, snapshot, theme, mode });
    if (
      !init.success ||
      mode === "submit" ||
      mode === "copy" ||
      !Object.entries(snapshot.pages).every(([alias, page]) => {
        const c = snapshot.collections.find((item) => item.alias === alias);
        return c && safePage(c, page);
      })
    )
      return fail();
    clearTimeout(timer);
    started = true;
    try {
      port.onmessageerror = fail;
      port.onmessage = receive;
      port.start();
      port.postMessage(init.data);
      options.ready?.();
    } catch {
      fail();
    }
  }
  return {
    loaded() {
      if (loaded) return fail();
      loaded = true;
      begin();
    },
    greet(event: Handshake) {
      if (!event.source || event.source !== options.source()) return;
      const hello = MiniAppHello.safeParse(event.data);
      if (
        lifetime.aborted ||
        port ||
        event.origin !== "null" ||
        !hello.success ||
        hello.data.correlation !== correlation ||
        event.ports.length !== 1 ||
        !event.ports[0]
      ) {
        for (const transfer of event.ports) transfer.close();
        return fail();
      }
      port = event.ports[0];
      begin();
    },
    invalidate(aliases: string[]) {
      if (!started || !port || lifetime.aborted || mode !== "live") return;
      const message = MiniAppInvalidate.safeParse({ ...header, kind: "invalidate", aliases });
      if (
        !message.success ||
        !aliases.every((a) =>
          snapshot.collections.some((c) => c.alias === a && c.operations.includes("subscribe")),
        )
      )
        return fail();
      try {
        port.postMessage(message.data);
      } catch {
        fail();
      }
    },
    close: () => retire(),
  };
}
