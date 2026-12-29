import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import {
  applySidebarUpdated,
  createSidebarLocal,
  createSidebarSync,
  type GroupChange,
  groupsAfter,
  moveTarget,
  ordersNow,
  sectionIsOpen,
  sidebarKeys,
} from "./sidebar-state";

/**
 * ADR-0159: the browser's side of a person's sidebar. The server's choice wins; a change shows at once and is kept in
 * the browser until the server has it; what older versions kept in localStorage is sent once, only where the server has
 * no choice.
 */

const OWNER = "org-1:user-1";
const U = "01a11635-d6e7-7c87-9f17-0000000000e1";

function memory(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
}
const offline = () => new ApiRequestError(0, "network", "offline");

let storage: ReturnType<typeof memory>;
let server: Record<string, boolean>;
let qc: QueryClient;
let send: ReturnType<typeof vi.fn>;
let serverOrders: Record<string, string[]>;
let sendOrders: ReturnType<typeof vi.fn>;

function setup(initial: Record<string, string> = {}) {
  storage = memory(initial);
  server = {};
  qc = new QueryClient();
  send = vi.fn(async (body: { open: Record<string, boolean>; onlyMissing?: boolean }) => {
    server = body.onlyMissing ? { ...body.open, ...server } : { ...server, ...body.open };
    return { sections: { ...server } };
  });
  serverOrders = {};
  sendOrders = vi.fn(async (orders: Record<string, string[]>) => {
    serverOrders = Object.fromEntries(
      Object.entries({ ...serverOrders, ...orders }).filter(([, items]) => items.length > 0),
    );
    return { orders: { ...serverOrders } };
  });
  return make();
}
const make = () => {
  const local = createSidebarLocal(
    () => storage,
    () => () => {},
  );
  return { local, sync: createSidebarSync(local, send as never, sendOrders as never) };
};

beforeEach(() => void setup());

describe("which sections are open", () => {
  it("this browser's unsent change, then the server, then the last known, then the default", () => {
    const at = (key: string, s: Partial<Parameters<typeof sectionIsOpen>[1]>) =>
      sectionIsOpen(key, { pending: {}, server: undefined, cached: null, legacy: {}, ...s });
    expect(at("wz:personal", {})).toBe(false);
    expect(at("chat:org", {})).toBe(true);
    expect(at("wz:personal", { legacy: { "wz:personal": true } })).toBe(true);
    expect(at("wz:personal", { cached: { "wz:personal": true } })).toBe(true);
    // Once the server answered, what it does not hold is a default again (not a stale copy).
    expect(at("wz:personal", { cached: { "wz:personal": true }, server: {} })).toBe(false);
    expect(at("wz:personal", { pending: { "wz:personal": true }, server: { "wz:personal": false } })).toBe(
      true,
    );
  });
});

describe("keeping changes", () => {
  it("sends a change and forgets it once the server has it", async () => {
    const { local, sync } = setup();
    local.choose(OWNER, "wz:personal", true);
    await sync(qc, OWNER);
    expect(send).toHaveBeenCalledExactlyOnceWith({ open: { "wz:personal": true } });
    expect(local.read(OWNER)).toMatchObject({ pending: {}, sections: { "wz:personal": true } });
  });

  it("offline, the change survives a reload and goes out later", async () => {
    const { local, sync } = setup();
    send.mockRejectedValueOnce(offline());
    local.choose(OWNER, "wz:personal", true);
    await sync(qc, OWNER);
    const reloaded = make();
    expect(reloaded.local.read(OWNER).pending).toEqual({ "wz:personal": true });
    await reloaded.sync(qc, OWNER);
    expect(server).toEqual({ "wz:personal": true });
    expect(reloaded.local.read(OWNER).pending).toEqual({});
  });

  it("a change made while another is on its way is sent after it, never lost", async () => {
    const { local, sync } = setup();
    let release = () => {};
    send.mockImplementationOnce(
      (body: { open: Record<string, boolean> }) =>
        new Promise((resolve) => {
          release = () => resolve({ sections: body.open });
        }),
    );
    local.choose(OWNER, "wz:personal", true);
    const first = sync(qc, OWNER);
    local.choose(OWNER, "wz:personal", false);
    void sync(qc, OWNER);
    release();
    await first;
    expect(send).toHaveBeenCalledTimes(2);
    expect(server).toEqual({ "wz:personal": false });
    expect(local.read(OWNER).pending).toEqual({});
  });

  it("keeps it for an API that does not know the route yet, drops what the API refuses for good", async () => {
    const { local, sync } = setup();
    local.choose(OWNER, "wz:personal", true);
    send.mockRejectedValueOnce(new ApiRequestError(404, "not_found", "Not found"));
    await sync(qc, OWNER);
    expect(local.read(OWNER).pending).toEqual({ "wz:personal": true });
    send.mockRejectedValueOnce(new ApiRequestError(400, "validation_error", "no"));
    await sync(qc, OWNER);
    expect(local.read(OWNER).pending).toEqual({});
  });

  it("updates the query the sidebars read", async () => {
    const { local, sync } = setup();
    qc.setQueryData(sidebarKeys.state(OWNER), { sections: {}, groups: [] });
    local.choose(OWNER, "chat:org", false);
    await sync(qc, OWNER);
    expect(qc.getQueryData(sidebarKeys.state(OWNER))).toEqual({
      sections: { "chat:org": false },
      groups: [],
    });
  });
});

describe("the person's own order (ADR-0174)", () => {
  const [A, B, C] = ["a", "b", "c"].map((x) => `01a11635-d6e7-7c87-9f17-0000000000${x}1`) as [
    string,
    string,
    string,
  ];
  const KEY = `wz:project:${U}`;

  it("this browser's unsent order wins over the server's; an API without orders uses the last copy", () => {
    const at = (server: Record<string, string[]> | undefined, pendingOrders = {}, orders = {}) =>
      ordersNow(server, { orders, pendingOrders });
    expect(at({ [KEY]: [A, B] }, { [KEY]: [B, A] })).toEqual({ [KEY]: [B, A] });
    expect(at({ [KEY]: [A, B] }, { [KEY]: [] })).toEqual({});
    expect(at({}, {}, { [KEY]: [A] })).toEqual({});
    expect(at(undefined, {}, { [KEY]: [A] })).toEqual({ [KEY]: [A] });
  });

  it("offline, it survives a reload and is sent again; the last order of a list wins", async () => {
    const { local, sync } = setup();
    sendOrders.mockRejectedValueOnce(offline());
    local.reorder(OWNER, KEY, [A, B, C]);
    await sync(qc, OWNER);
    local.reorder(OWNER, KEY, [C, A, B]);
    const reloaded = make();
    expect(reloaded.local.read(OWNER).pendingOrders).toEqual({ [KEY]: [C, A, B] });
    await reloaded.sync(qc, OWNER);
    expect(serverOrders).toEqual({ [KEY]: [C, A, B] });
    expect(reloaded.local.read(OWNER)).toMatchObject({ pendingOrders: {}, orders: { [KEY]: [C, A, B] } });
  });

  it("an order given while another is on its way is sent after it", async () => {
    const { local, sync } = setup();
    let release = () => {};
    sendOrders.mockImplementationOnce(
      (orders) => new Promise((resolve) => (release = () => resolve({ orders }))),
    );
    local.reorder(OWNER, KEY, [A, B]);
    const first = sync(qc, OWNER);
    await vi.waitFor(() => expect(sendOrders).toHaveBeenCalled());
    local.reorder(OWNER, KEY, [B, A]);
    release();
    await first;
    expect(sendOrders).toHaveBeenCalledTimes(2);
    expect(serverOrders).toEqual({ [KEY]: [B, A] });
    expect(local.read(OWNER).pendingOrders).toEqual({});
  });

  it("an API that does not know orders keeps them here and still saves the open sections", async () => {
    const { local, sync } = setup();
    sendOrders.mockRejectedValue(new ApiRequestError(404, "not_found", "Not found"));
    local.reorder(OWNER, KEY, [A]);
    local.choose(OWNER, "wz:personal", true);
    await sync(qc, OWNER);
    expect(server).toEqual({ "wz:personal": true });
    expect(local.read(OWNER)).toMatchObject({ pending: {}, pendingOrders: { [KEY]: [A] } });
  });

  it("what the API refuses for good is dropped, and what storage holds is checked", async () => {
    const { local, sync } = setup();
    sendOrders.mockRejectedValueOnce(new ApiRequestError(400, "validation_error", "no"));
    local.reorder(OWNER, KEY, [A]);
    await sync(qc, OWNER);
    expect(local.read(OWNER).pendingOrders).toEqual({});
    const odd = setup({
      [`ocw.sidebar.v1:${OWNER}`]: JSON.stringify({ orders: { [KEY]: ["Secret name"] } }),
    });
    expect(odd.local.read(OWNER).orders).toEqual({});
  });

  it("the answer reaches the query without touching the rest", async () => {
    const { local, sync } = setup();
    qc.setQueryData(sidebarKeys.state(OWNER), { sections: { "chat:org": false }, groups: [] });
    local.reorder(OWNER, KEY, [A]);
    await sync(qc, OWNER);
    expect(qc.getQueryData(sidebarKeys.state(OWNER))).toEqual({
      sections: { "chat:org": false },
      groups: [],
      orders: { [KEY]: [A] },
    });
  });

  it("an answer that says nothing new writes nothing", () => {
    const { local } = setup();
    const orders = { [KEY]: [A] };
    local.update(OWNER, { orders });
    const before = local.read(OWNER);
    local.update(OWNER, { orders });
    expect(local.read(OWNER)).toBe(before);
  });
});

describe("the first read of the sidebar", () => {
  it("starts again when a change answers before it, so the groups still arrive", async () => {
    const { local, sync } = setup();
    const answers: Array<(v: unknown) => void> = [];
    const queryFn = vi.fn(({ signal: _ }: { signal: AbortSignal }) => new Promise((r) => answers.push(r)));
    const observer = new QueryObserver(qc, { queryKey: sidebarKeys.state(OWNER), queryFn });
    const stop = observer.subscribe(() => {});
    expect(queryFn).toHaveBeenCalledTimes(1);
    local.choose(OWNER, `wz:unit:${U}`, true);
    await sync(qc, OWNER);
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    answers[1]?.({ sections: server, groups: [] });
    await vi.waitFor(() =>
      expect(observer.getCurrentResult().data).toEqual({ sections: server, groups: [] }),
    );
    stop();
  });
});

describe("sidebar.updated while this browser is changing groups", () => {
  it("does not read an answer that would undo what is drawn; afterwards it does", async () => {
    setup();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const { promise, resolve: done } = Promise.withResolvers<void>();
    const change = new MutationObserver(qc, {
      mutationFn: () => promise,
      scope: { id: "sidebar-groups" },
    }).mutate();
    applySidebarUpdated(qc);
    expect(invalidate).not.toHaveBeenCalled();
    done();
    await change;
    applySidebarUpdated(qc);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: sidebarKeys.all });
  });
});

describe("the state of older versions", () => {
  const old = {
    "ocw.workzone.sidebar.v1": JSON.stringify({ personal: false, [U]: true }),
    "ocw.chat.sections.collapsed": JSON.stringify(["org"]),
  };

  it("is sent once per person, only where the server has no choice, and stays in the browser", async () => {
    const { local, sync } = setup(old);
    server = { "wz:personal": false };
    expect(local.legacy(OWNER)).toEqual({
      "wz:personal": true,
      [`wz:unit:${U}`]: false,
      "chat:org": false,
    });
    await sync(qc, OWNER);
    await sync(qc, OWNER);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ onlyMissing: true });
    expect(server).toEqual({ "wz:personal": false, [`wz:unit:${U}`]: false, "chat:org": false });
    expect(local.legacy(OWNER)).toEqual({});
    expect(storage.data.get("ocw.workzone.sidebar.v1")).toBe(old["ocw.workzone.sidebar.v1"]);
    // Another person on the same browser starts from the same old state, as they did before.
    await sync(qc, "org-1:user-2");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("offline, it is tried again", async () => {
    const { local, sync } = setup(old);
    send.mockRejectedValueOnce(offline());
    await sync(qc, OWNER);
    expect(local.legacy(OWNER)).not.toEqual({});
    await sync(qc, OWNER);
    expect(server["chat:org"]).toBe(false);
  });

  it("nothing old: no request", async () => {
    const { sync } = setup();
    await sync(qc, OWNER);
    expect(send).not.toHaveBeenCalled();
  });
});

it("a storage that refuses reads and writes keeps the choice on this page", () => {
  const local = createSidebarLocal(
    () => {
      throw new Error("denied");
    },
    () => () => {},
  );
  local.choose(OWNER, "wz:personal", true);
  expect(local.read(OWNER).pending).toEqual({ "wz:personal": true });
});

describe("changing groups", () => {
  const g = (id: string, conversationIds: string[] = [], agentId: string | null = null) => ({
    id,
    area: agentId ? ("agent" as const) : ("chats" as const),
    agentId,
    name: id,
    conversationIds,
  });
  const after = (change: GroupChange) =>
    groupsAfter([g("a", ["1", "2"]), g("b", ["3"]), g("x", ["9"], "bot"), g("c")], change).map(
      (x) => `${x.name}:${x.conversationIds}`,
    );

  it("moves a chat to one group only, renames, orders and deletes", () => {
    expect(after({ type: "place", chatId: "1", groupId: "b" })).toEqual(["a:2", "b:3,1", "x:9", "c:"]);
    expect(after({ type: "place", chatId: "1", groupId: "a" })).toEqual(["a:1,2", "b:3", "x:9", "c:"]);
    expect(after({ type: "place", chatId: "1", groupId: null })).toEqual(["a:2", "b:3", "x:9", "c:"]);
    expect(after({ type: "rename", id: "b", name: "Bee" })).toEqual(["a:1,2", "Bee:3", "x:9", "c:"]);
    expect(after({ type: "move", id: "c", beforeId: "a" })).toEqual(["c:", "a:1,2", "b:3", "x:9"]);
    expect(after({ type: "move", id: "a", beforeId: null })).toEqual(["b:3", "x:9", "c:", "a:1,2"]);
    expect(after({ type: "delete", id: "a" })).toEqual(["b:3", "x:9", "c:"]);
  });

  it("up, down and dropped on another group become a place before one", () => {
    const list = ["a", "b", "c"].map((id) => g(id));
    expect(moveTarget(list, "b", "up")).toEqual({ beforeId: "a" });
    expect(moveTarget(list, "a", "up")).toBeNull();
    expect(moveTarget(list, "a", "down")).toEqual({ beforeId: "c" });
    expect(moveTarget(list, "b", "down")).toEqual({ beforeId: null });
    expect(moveTarget(list, "c", "down")).toBeNull();
    expect(moveTarget(list, "a", { onto: "c" })).toEqual({ beforeId: null });
    expect(moveTarget(list, "c", { onto: "a" })).toEqual({ beforeId: "a" });
    expect(moveTarget(list, "a", { onto: "a" })).toBeNull();
  });
});
