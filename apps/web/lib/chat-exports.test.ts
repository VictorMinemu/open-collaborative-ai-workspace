import { randomUUID } from "node:crypto";
import { EXPORT_LIMITS } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api";
import { exportConversation, exportError } from "./chat-exports";

vi.mock("./config", () => ({ getRuntimeConfig: () => ({ apiUrl: "https://workspace.invalid" }) }));
afterEach(() => vi.unstubAllGlobals());
const id = randomUUID();
const query = { format: "markdown", destination: "download" } as const;
const controller = new AbortController();
it("sends only the selected format and destination and accepts a checked download", async () => {
  const send = vi
    .fn()
    .mockResolvedValue(
      new Response("# Conversation", { headers: { "content-type": "text/markdown; charset=utf-8" } }),
    );
  vi.stubGlobal("fetch", send);
  const r = await exportConversation(id, query, controller.signal);
  expect(send.mock.calls).toEqual([
    [
      `https://workspace.invalid/api/v1/conversations/${id}/export`,
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
        body: JSON.stringify(query),
      }),
    ],
  ]);
  expect(r.destination === "download" && (await r.blob.text())).toBe("# Conversation");
});
it("refuses unexpected destinations, oversize results, untrusted MIME and late responses", async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response("<h1>bad</h1>", { headers: { "content-type": "text/html" } }))
    .mockResolvedValueOnce(
      new Response("too large", {
        headers: { "content-type": "text/markdown", "content-length": String(EXPORT_LIMITS.bytes + 1) },
      }),
    )
    .mockResolvedValueOnce(Response.json({ savedFileId: randomUUID(), url: "https://other.invalid" }));
  vi.stubGlobal("fetch", send);
  await expect(exportConversation("../", query, controller.signal)).rejects.toThrow();
  await expect(exportConversation(id, { ...query, owner: id } as never, controller.signal)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++)
    await expect(exportConversation(id, query, controller.signal)).rejects.toThrow();
  await expect(
    exportConversation(
      id,
      { format: "markdown", destination: "saved", requestId: randomUUID(), name: "New.md" },
      controller.signal,
    ),
  ).rejects.toThrow();
  const abort = new AbortController();
  send.mockImplementationOnce(async () => {
    abort.abort();
    return new Response("late", { headers: { "content-type": "text/markdown" } });
  });
  await expect(exportConversation(id, query, abort.signal)).rejects.toThrow();
});
it("a private save carries the caller's key once and returns only an ID", async () => {
  const result = { savedFileId: randomUUID() };
  const send = vi.fn().mockResolvedValue(Response.json(result));
  vi.stubGlobal("fetch", send);
  const request = { destination: "saved", format: "pdf", name: "Work.pdf", requestId: randomUUID() } as const;
  expect(await exportConversation(id, request, controller.signal)).toEqual({
    destination: "saved",
    ...result,
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(send.mock.calls[0]?.[1].body)).toEqual(request);
});
it("shows fixed actions for the different recovery paths and never reflects error text", () => {
  const codes = [
    "saved_name_taken",
    "secret_detected",
    "saved_files_full_bytes",
    "export_active",
    "export_timeout",
    "export_too_large",
    "export_font_unavailable",
    "export_changed",
    "not_found",
    "unexpected",
  ];
  const results = codes.map((code) => exportError(new ApiRequestError(409, code, "PRIVATEERROR")));
  expect(new Set(results).size).toBe(codes.length);
  expect(results.join(" ")).not.toContain("PRIVATEERROR");
  expect(results[7]).toBe("This conversation changed. Review it and try again.");
});
