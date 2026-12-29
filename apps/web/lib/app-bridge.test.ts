import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import { type AppBridgeHost, createAppBridge, MAX_WAITING } from "./app-bridge";

const APP = "11111111-1111-4111-8111-111111111111";
const ROW = "22222222-2222-4222-8222-222222222222";
const VERSION = "33333333-3333-4333-8333-333333333333";

function setup(host: Partial<AppBridgeHost> = {}) {
  const sent: unknown[] = [];
  const port = {
    onmessage: null as ((event: { data: unknown }) => void) | null,
    postMessage: (value: unknown) => sent.push(value),
    close: vi.fn(),
  };
  const request = vi.fn(async (_method: string, _path: string, _body?: unknown): Promise<unknown> => ({}));
  const all = {
    appId: APP,
    versionId: VERSION,
    request,
    people: vi.fn(async () => [{ id: "u", name: "Ana", avatarUrl: null }]),
    open: vi.fn(async () => {}),
    download: vi.fn(async () => {}),
    ready: vi.fn(),
    problem: vi.fn(),
    ...host,
  };
  const bridge = createAppBridge(port as unknown as MessagePort, all);
  const say = async (data: unknown) => {
    port.onmessage?.({ data });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { bridge, port, sent, request, say, host: all };
}

describe("the bridge between an app and Tandem", () => {
  it("turns each call into one request on this app and answers it", async () => {
    const { say, request, sent } = setup();
    const values = { title: "x" };
    for (const [op, args] of [
      ["list", { collection: "issues", where: [] }],
      ["get", { collection: "issues", id: ROW }],
      ["add", { collection: "issues", values }],
      ["update", { id: ROW, version: 2, values }],
      ["remove", { id: ROW, version: 3 }],
      ["summary", { collection: "issues", by: "status" }],
    ] as const)
      await say({ id: 7, op, args });
    const base = `/api/v1/apps/${APP}`;
    expect(request.mock.calls).toEqual([
      ["POST", `${base}/query`, { collection: "issues", where: [] }],
      ["GET", `${base}/rows/issues/${ROW}`],
      ["POST", `${base}/rows`, { collection: "issues", values }],
      ["PATCH", `${base}/rows/${ROW}`, { version: 2, values }],
      ["POST", `${base}/rows/${ROW}/remove`, { version: 3 }],
      ["POST", `${base}/summary`, { collection: "issues", by: "status" }],
    ]);
    expect(sent.filter((m) => (m as { id?: number }).id === 7)).toHaveLength(6);
  });

  it("says what changed after a write, so lists on screen refresh", async () => {
    const { say, sent } = setup();
    await say({ id: 1, op: "list", args: { collection: "issues" } });
    expect(sent).toEqual([{ id: 1, value: {} }]);
    await say({ id: 2, op: "remove", args: { id: ROW, version: 1 } });
    expect(sent.slice(1)).toEqual([{ id: 2, value: {} }, { changed: ["*"] }]);
  });

  it("never lets a value choose another address", async () => {
    const { say, request, sent } = setup();
    for (const args of [
      { collection: "issues", id: "../../../me" },
      { collection: "../../me", id: ROW },
      { collection: "a/b", id: ROW },
      { id: ROW },
      null,
    ])
      await say({ id: 1, op: "get", args });
    await say({ id: 1, op: "update", args: { id: `${ROW}/restore`, version: 1, values: {} } });
    expect(request).not.toHaveBeenCalled();
    expect(sent).toHaveLength(6);
    for (const reply of sent) expect(reply).toMatchObject({ id: 1, error: { code: "invalid_call" } });
  });

  it("ignores anything that is not a call", async () => {
    const { say, sent, request } = setup();
    for (const data of [
      null,
      "x",
      1,
      [],
      {},
      { id: "1", op: "list" },
      { id: 1.5, op: "list" },
      { op: "list" },
    ])
      await say(data);
    expect(sent).toEqual([]);
    await say({ id: 1, op: "constructor", args: {} });
    await say({ id: 2, op: "__proto__", args: {} });
    expect(sent).toHaveLength(2);
    expect(request).not.toHaveBeenCalled();
  });

  it("passes on what the API refused, with every problem", async () => {
    const { say, sent } = setup({
      request: async () => {
        throw new ApiRequestError(422, "app_invalid", "a\nb", { problems: ["a", "b"] });
      },
    });
    await say({ id: 1, op: "list", args: { collection: "issues" } });
    expect(sent).toEqual([{ id: 1, error: { code: "app_invalid", message: "a\nb", problems: ["a", "b"] } }]);
  });

  it("opens only web addresses and saves only text, both through the host", async () => {
    const { say, host, sent } = setup();
    await say({ id: 1, op: "open", args: { url: "https://example.com/a?b=1" } });
    expect(host.open).toHaveBeenCalledWith("https://example.com/a?b=1");
    for (const url of ["javascript:alert(1)", "file:///etc/hosts", "https://u:p@example.com", "/me", 5])
      await say({ id: 2, op: "open", args: { url } });
    expect(host.open).toHaveBeenCalledOnce();
    await say({ id: 3, op: "download", args: { name: "../a/b\\c:d.csv", text: "x", type: "text/html" } });
    expect(host.download).toHaveBeenCalledWith({ name: "a b c d.csv", text: "x", type: "text/plain" });
    expect(sent.at(-1)).toEqual({ id: 3, value: null });
  });

  it("reports readiness and problems without answering, and only so many problems", async () => {
    const { say, host, sent } = setup();
    await say({ id: 0, op: "ready" });
    expect(host.ready).toHaveBeenCalledOnce();
    for (let i = 0; i < 40; i++) await say({ id: 0, op: "problem", args: { message: `m${i}`, line: 3 } });
    await say({ id: 0, op: "problem", args: { message: "m1" } });
    expect(host.problem).toHaveBeenCalledTimes(10);
    expect(host.problem).toHaveBeenCalledWith({ message: "m0", line: 3 });
    expect(sent).toEqual([]);
  });

  it("does not let a loop in an app fill the browser with requests", async () => {
    const request = vi.fn(() => new Promise<unknown>(() => {}));
    const { say, sent } = setup({ request });
    for (let i = 1; i <= MAX_WAITING + 5; i++) await say({ id: i, op: "list", args: { collection: "a" } });
    expect(request).toHaveBeenCalledTimes(MAX_WAITING);
    expect(sent).toHaveLength(5);
    expect(sent[0]).toMatchObject({ error: { code: "too_many_calls" } });
  });

  it("is silent once closed", async () => {
    const { bridge, say, sent, port, request } = setup();
    bridge.theme({ theme: "dark" });
    expect(sent).toEqual([{ theme: "dark" }]);
    const waiting = say({ id: 1, op: "list", args: { collection: "a" } });
    bridge.close();
    await waiting;
    bridge.changed(["a"]);
    await say({ id: 2, op: "list", args: { collection: "a" } });
    expect(sent).toHaveLength(1);
    expect(request).toHaveBeenCalledOnce();
    expect(port.close).toHaveBeenCalledOnce();
  });
});
