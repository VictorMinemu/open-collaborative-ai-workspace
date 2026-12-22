import { KEY_IMPORT_RECEIPT, KEY_IMPORT_SELECTION, Ok, type WorkspaceBridge } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as config from "./config";
import { privateRequest } from "./private-actions";

const viewer = {
  userId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  organizationId: crypto.randomUUID(),
};
const proof = "P".repeat(43);
const Result = {
  parse(data: unknown) {
    const value = data as { id?: unknown } | null;
    if (typeof value?.id !== "string" || Object.keys(value).length !== 1) throw new Error("Unexpected");
    return value as { id: string };
  },
};

function installed() {
  const request = vi.fn<WorkspaceBridge["request"]>();
  const workspace: WorkspaceBridge = { request, socket: vi.fn(), subscribe: vi.fn(), viewer };
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(config, "getRuntimeConfig").mockReturnValue({
    apiUrl: "ocw-app://workspace",
    wsUrl: "ocw-app://workspace/ws",
    workspace,
  });
  return { request, fetch };
}
function web() {
  const fetch = vi.fn(async () => Response.json({ id: "web" }));
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(config, "getRuntimeConfig").mockReturnValue({
    apiUrl: "https://api.example.test",
    wsUrl: "wss://api.example.test/ws",
  });
  return { fetch };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("installed private actions (ADR-0116)", () => {
  it("sends a JSON private action through the bridge with its proof and no raw fetch", async () => {
    const { request, fetch } = installed();
    request.mockResolvedValueOnce({ status: 201, data: { id: "k" } });
    const body = { name: "Key" };
    await expect(privateRequest("/api/v1/keychain", Result, { body, proof })).resolves.toEqual({ id: "k" });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      method: "POST",
      path: "/api/v1/keychain",
      viewer,
      contentType: "application/json",
      body,
      confirmation: proof,
    });
    request.mockResolvedValueOnce({ status: 200, data: { id: "r" } });
    await privateRequest("/api/v1/files/shares/choices", Result, { method: "GET" });
    expect(request.mock.calls[1]?.[0]).toEqual({
      method: "GET",
      path: "/api/v1/files/shares/choices",
      viewer,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("maps refusals to the same private action messages as the web", async () => {
    const { request } = installed();
    for (const [status, message] of [
      [409, "This changed. Review the latest version."],
      [403, "Unable to verify this change. Confirm it again."],
      [500, "The change could not be completed."],
    ] as const) {
      request.mockResolvedValueOnce({ status, data: { error: { code: "x", message: "API text" } } });
      await expect(privateRequest("/api/v1/keychain", Result, { body: {}, proof })).rejects.toMatchObject({
        status,
        code: "private_action_failed",
        message,
      });
    }
    request.mockResolvedValueOnce({ status: 200, data: { unexpected: true } });
    await expect(privateRequest("/api/v1/keychain", Result, { body: {}, proof })).rejects.toThrow(
      "Unable to confirm the result. Check the current status.",
    );
  });
  it("sends the key import file through the byte transfer with its proof and fixed headers", async () => {
    const { request, fetch } = installed();
    request
      .mockResolvedValueOnce({ status: 200, data: null })
      .mockResolvedValueOnce({ status: 200, data: null })
      .mockResolvedValueOnce({ status: 200, data: { ok: true } });
    const receipt = crypto.randomUUID();
    const selection = crypto.randomUUID();
    const file = new Blob([new Uint8Array([7, 8])], { type: "application/octet-stream" });
    await expect(
      privateRequest("/api/v1/keychain/import/confirm", Ok, {
        file,
        proof,
        headers: { [KEY_IMPORT_RECEIPT]: receipt, [KEY_IMPORT_SELECTION]: selection },
      }),
    ).resolves.toEqual({ ok: true });
    const open = (request.mock.calls[0]![0] as { body: Record<string, unknown> }).body;
    expect(open).toMatchObject({
      op: "open",
      method: "POST",
      path: "/api/v1/keychain/import/confirm",
      size: 2,
      contentType: "application/octet-stream",
      confirmation: proof,
      headers: { [KEY_IMPORT_RECEIPT]: receipt, [KEY_IMPORT_SELECTION]: selection },
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("refuses custom headers without a file, and a file on a route without a raw upload", async () => {
    const { request } = installed();
    await expect(
      privateRequest("/api/v1/keychain", Result, { body: {}, headers: { "x-ocw-other": "1" } }),
    ).rejects.toMatchObject({ code: "unsupported_workspace_operation" });
    await expect(
      privateRequest("/api/v1/keychain", Result, { file: new Blob([new Uint8Array([1])]) }),
    ).rejects.toMatchObject({ code: "unsupported_workspace_operation" });
    expect(request).not.toHaveBeenCalled();
  });
  it("keeps the personal export branches exactly as before", async () => {
    const { request } = installed();
    await expect(privateRequest("/api/v1/me/exports", Result, { proof })).rejects.toThrow(
      "Unsupported export operation",
    );
    request.mockResolvedValueOnce({ status: 200, data: { id: "e" } });
    await privateRequest("/api/v1/me/exports", Result, { method: "GET" });
    expect(request.mock.calls[0]?.[0]).toMatchObject({ method: "GET", path: "/api/v1/me/exports" });
  });
});

describe("web private actions", () => {
  it("keeps the raw fetch with the proof header and no redirects or caching", async () => {
    const { fetch } = web();
    await expect(privateRequest("/api/v1/keychain", Result, { body: { a: 1 }, proof })).resolves.toEqual({
      id: "web",
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.example.test/api/v1/keychain", {
      method: "POST",
      headers: { "x-ocw-confirmation": proof, "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }),
      signal: undefined,
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      credentials: "include",
    });
  });
});
