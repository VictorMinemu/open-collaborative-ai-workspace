import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import { type AppBridgeHost, CHANGES_EVERY_MS, createAppBridge, MAX_WAITING } from "./app-bridge";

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
    upload: vi.fn(
      async (_path: string, _bytes: Blob): Promise<unknown> => ({
        ...{ id: ROW, name: "a.png", type: "image/png", size: 3 },
        ...{ image: true, width: 1, height: 1 },
      }),
    ),
    save: vi.fn(async () => {}),
    open: vi.fn(async () => {}),
    openWork: vi.fn(),
    download: vi.fn(async () => {}),
    allowService: vi.fn(async () => true),
    confirmCall: vi.fn(async () => true),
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

  it("opens the session of a row it was given, and no other", async () => {
    const { say, request, sent, host } = setup();
    const session = "44444444-4444-4444-8444-444444444444";
    await say({ id: 1, op: "work", args: { id: session } });
    expect(sent).toEqual([{ id: 1, error: expect.objectContaining({ code: "invalid_call" }) }]);
    request.mockResolvedValueOnce({ rows: [{ work: null }, { work: { state: "in_progress", session } }] });
    await say({ id: 2, op: "list", args: { collection: "issues" } });
    await say({ id: 3, op: "work", args: { id: session } });
    await say({ id: 4, op: "work", args: { id: ROW } });
    expect(host.openWork).toHaveBeenCalledExactlyOnceWith(session);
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

  it("sends a file, shows a picture and saves the original under the name the API gave it", async () => {
    const { say, host, sent, request } = setup();
    const base = `/api/v1/apps/${APP}/files`;
    await say({ id: 1, op: "upload", args: { name: "../a b.png", data: new Uint8Array(3).buffer } });
    expect(host.upload).toHaveBeenCalledWith(`${base}?name=a+b.png`, expect.any(Blob));
    await say({ id: 2, op: "picture", args: { id: ROW, size: "large" } });
    await say({ id: 3, op: "picture", args: { id: ROW, size: "../x" } });
    expect(request.mock.calls).toEqual([
      ["GET", `${base}/${ROW}/picture?size=large`],
      ["GET", `${base}/${ROW}/picture?size=thumb`],
    ]);
    await say({ id: 4, op: "save", args: { id: ROW, name: "evil.exe" } });
    expect(host.save).toHaveBeenCalledWith({ path: `${base}/${ROW}/download`, name: "a.png" });
    for (const [op, args] of [
      ["upload", { name: "x", data: "text" }],
      ["upload", { name: "x", data: new ArrayBuffer(0) }],
      ["picture", { id: "../../me" }],
      ["save", { id: null }],
    ] as const) {
      await say({ id: 5, op, args });
      expect(sent.at(-1)).toMatchObject({ id: 5, error: { code: "invalid_call" } });
    }
    expect(host.upload).toHaveBeenCalledOnce();
  });

  it("tells of other people's changes at once, then at most once a second", () => {
    vi.useFakeTimers();
    try {
      const { bridge, sent } = setup();
      bridge.changed(["a"]);
      expect(sent).toEqual([{ changed: ["a"] }]);
      for (let i = 0; i < 50; i++) bridge.changed(["a", "b"]);
      expect(sent).toHaveLength(1);
      vi.advanceTimersByTime(CHANGES_EVERY_MS);
      expect(sent.slice(1)).toEqual([{ changed: ["a", "b"] }]);
      vi.advanceTimersByTime(CHANGES_EVERY_MS * 3);
      expect(sent).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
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

  describe("a connected service", () => {
    const HASH = "a".repeat(64);
    const confirm = {
      hash: HASH,
      service: "CRM",
      action: "Create record",
      account: "ben",
      fields: [{ label: "title", value: "Truck 7" }],
      cut: false,
      notices: { hiddenCharacters: false, maskedSecret: false },
      json: "{}",
    };
    const ask = {
      id: 1,
      op: "service",
      args: { key: "crm", tool: "create_record", args: { title: "Truck 7" } },
    };
    const path = `/api/v1/apps/${APP}/services/crm/call`;
    const body = { tool: "create_record", arguments: { title: "Truck 7" } };

    it("asks the person first, and only then sends what they saw", async () => {
      const { say, request, sent, host } = setup();
      request
        .mockResolvedValueOnce({ status: "allow" })
        .mockResolvedValueOnce({ status: "confirm", confirm })
        .mockResolvedValueOnce({ status: "ok", text: '{"id":7}' });
      await say(ask);
      expect(host.allowService).toHaveBeenCalledExactlyOnceWith("crm");
      expect(host.confirmCall).toHaveBeenCalledExactlyOnceWith(confirm);
      expect(request.mock.calls).toEqual([
        ["POST", path, body],
        ["POST", path, body],
        ["POST", path, { ...body, confirm: HASH }],
      ]);
      expect(sent).toEqual([{ id: 1, value: { text: '{"id":7}', truncated: false } }]);
      expect(JSON.stringify(sent)).not.toContain(HASH);
    });

    it("sends nothing without a yes, whatever the app says about it", async () => {
      for (const [status, host, code] of [
        ["allow", { allowService: async () => false }, "not_allowed"],
        ["confirm", { confirmCall: async () => false }, "cancelled"],
      ] as const) {
        const { say, request, sent } = setup(host);
        request.mockResolvedValue({ status, confirm });
        await say({ ...ask, args: { ...ask.args, confirm: HASH, hash: HASH } });
        expect(request.mock.calls).toEqual([["POST", path, body]]);
        expect(sent).toEqual([{ id: 1, error: expect.objectContaining({ code }) }]);
      }
    });

    it("gives up on a call that never stays the same", async () => {
      const { say, request, sent } = setup();
      request.mockResolvedValue({ status: "confirm", confirm });
      await say(ask);
      expect(request).toHaveBeenCalledTimes(4);
      expect(sent).toEqual([{ id: 1, error: expect.objectContaining({ code: "refused" }) }]);
    });

    it("passes on a refusal and an error of the service as one the app can catch", async () => {
      const { say, request, sent } = setup();
      request
        .mockResolvedValueOnce({ status: "refused", code: "not_available", message: "No." })
        .mockResolvedValueOnce({ status: "ok", isError: true, text: "No such record" });
      await say(ask);
      await say(ask);
      expect(sent).toEqual([
        { id: 1, error: { code: "not_available", message: "No." } },
        { id: 1, error: { code: "service_error", message: "No such record" } },
      ]);
      for (const args of [{ key: "../me", tool: "x" }, { key: "crm" }, {}])
        await say({ id: 2, op: "service", args });
      expect(request).toHaveBeenCalledTimes(2);
    });
  });
});
