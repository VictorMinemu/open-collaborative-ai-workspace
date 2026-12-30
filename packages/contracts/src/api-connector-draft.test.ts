import { describe, expect, it } from "vitest";
import { HTTP_TOOL_LIMITS } from "./agent-channel";
import { API_CONNECTOR_LIMITS } from "./api-connector";
import {
  AgentChannelApiDraft,
  AgentChannelApiDraftResponse,
  API_DRAFT_LIMITS,
  API_DRAFT_REFUSAL_SENTENCES,
  ApiDraftRefusal,
  apiOperationKey,
  ConnectApiPreview,
} from "./api-connector-draft";
import { AgentChannelConnectResponse, ConnectCardView, ConnectOutcome } from "./connect";

const id = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const url = "https://api.example.com/openapi.json";
const target = { eventId: id, agentId: id, request: id };
const index = { kind: "openapi", mode: "index", url };
const key = "GET /v1/items";
const include = { ...index, mode: "include", include: [key], keyCheck: key, names: { [key]: "list_items" } };
const preview = {
  service: "Stock",
  host: "api.example.com",
  auth: "header_key",
  actions: [{ title: "List items", method: "GET", path: "/items", changesData: false }],
  outsideContent: true,
  sourceHost: "docs.example.com",
  warnings: ["invisible_unicode"],
};
const audience = { kind: "me", names: [], more: 0, people: null };
const asker = {
  viewerIsAsker: true,
  requestId: id,
  service: "Stock",
  language: "en",
  state: "idle",
  expiresAt: null,
  actionHash: "1".repeat(64),
  api: preview,
  label: "Work",
};
describe("the API drafting boundary", () => {
  it("binds each draft to exactly one target and keeps the current read for edits", () => {
    expect(apiOperationKey("get", "/v1/items")).toEqual(key);
    expect(API_DRAFT_LIMITS).toEqual({
      stagedPerTurn: 3,
      perDay: 30,
      indexCallsPerTurn: 8,
      indexRows: 500,
      indexBytes: 32768,
      areas: 60,
      signIns: 8,
      include: 200,
      callsPerTurn: 16,
      droppedListed: 40,
      specBytes: 16777216,
      specMs: 20000,
      files: 120,
      fileBytes: 2097152,
      fileHosts: 3,
      fileRounds: 5,
      filesAtOnce: 4,
      filesMs: 20000,
      fileMs: 4000,
      fileRetryMs: 500,
      documentsAtOnce: 3,
      draftTtlDays: 14,
    });
    for (const source of [index, include, { kind: "definition", definition: { unknown: true } }]) {
      expect(AgentChannelApiDraft.safeParse({ ...target, source }).success).toBe(true);
      for (const bad of [{ request: undefined }, { connector: "m12345678" }, { extra: 1 }])
        expect(AgentChannelApiDraft.safeParse({ ...target, source, ...bad }).success).toBe(false);
    }
    const current = { ...target, source: { kind: "current" } };
    expect(AgentChannelApiDraft.safeParse(current).success).toBe(false);
    expect(
      AgentChannelApiDraft.safeParse({ ...current, request: undefined, connector: "m12345678" }).success,
    ).toBe(true);
  });
  it("takes the whole document, and what only the documentation says: sign-in, address and version header", () => {
    const source = {
      ...include,
      include: "all",
      exclude: ["DELETE /items"],
      auth: { kind: "api_key_header", header: "api_access_token" },
      baseUrl: "https://support.example.com",
      headers: { "Api-Version": "2026-01-01" },
    };
    expect(AgentChannelApiDraft.safeParse({ ...target, source }).success).toBe(true);
  });
  it("refuses model-supplied addresses and operations, bad keys and excessive data", () => {
    for (const source of [
      ...["host", "baseUrl", "path", "method", "auth"].map((k) => ({ ...include, [k]: "outside" })),
      { ...include, headers: { "Bad Name": "x" } },
      { ...include, include: "every" },
      { ...index, url: "ftp://example.com" },
      { ...index, url: "https://x:y@example.com" },
      { ...index, url: url + "#fragment" },
      { ...index, filter: "a".repeat(101) },
      { ...include, keyCheck: "GET /other" },
      { ...include, include: [] },
      { ...include, include: ["GET /" + "x".repeat(601)] },
      { ...include, include: Array.from({ length: 201 }, (_, i) => `GET /items/${i}`) },
      { ...include, names: { "GET /unlisted": "bad" } },
      { ...include, descriptions: { [key]: "x".repeat(1025) } },
      { kind: "definition", definition: "ñ".repeat(131072) },
      { kind: "definition" },
    ]) {
      expect(AgentChannelApiDraft.safeParse({ ...target, source }).success).toBe(false);
    }
  });
  it("limits index rows and payload bytes, keeps fixed refusal words and restricts redirect hints", () => {
    const row = { key, summary: "List items", readOnlyCandidate: true };
    const response = { status: "index", operations: [row], total: 1, truncated: false };
    expect(AgentChannelApiDraftResponse.safeParse(response).success).toBe(true);
    for (const operations of [
      Array(501).fill(row),
      [{ ...row, summary: "start\nend" }],
      Array(180).fill({ ...row, summary: "x".repeat(200) }),
    ])
      expect(AgentChannelApiDraftResponse.safeParse({ ...response, operations }).success).toBe(false);
    for (const code of ApiDraftRefusal.options) {
      const sentence = API_DRAFT_REFUSAL_SENTENCES[code];
      expect(sentence).not.toContain("://");
      const refusal = { status: "refused", code, sentence };
      expect(AgentChannelApiDraftResponse.safeParse(refusal).success).toBe(true);
      for (const redirectHost of ["example.com", "https://example.com/path", "EXAMPLE.COM"])
        expect(AgentChannelApiDraftResponse.safeParse({ ...refusal, redirectHost }).success).toBe(
          code === "spec_unreachable" && redirectHost === "example.com",
        );
    }
  });
  it("exposes only a request id and sentence when the service has an API", () => {
    expect(ConnectOutcome.options).toContain("has_api_not_yet");
    const response = { ok: true, outcome: "has_api", requestId: id, sentence: "Draft from documentation." };
    expect(AgentChannelConnectResponse.safeParse(response).success).toBe(true);
    for (const bad of [
      { requestId: undefined },
      { sentence: undefined },
      { service: "Stock" },
      { outcome: "not_found" },
    ])
      expect(AgentChannelConnectResponse.safeParse({ ...response, ...bad }).success).toBe(false);
  });
  it("exposes previews only to askers and requires changes for updates", () => {
    expect(ConnectApiPreview.safeParse(preview).success).toBe(true);
    expect(API_CONNECTOR_LIMITS.urlChars).toBe(HTTP_TOOL_LIMITS.urlChars);
    for (const bad of [
      { host: "https://example.com" },
      { host: "example.com:80" },
      { warnings: ["secret"] },
      { actions: [] },
      { actions: [{ ...preview.actions[0], title: "bad\u0000" }] },
    ])
      expect(ConnectApiPreview.safeParse({ ...preview, ...bad }).success).toBe(false);
    for (const widget of [
      { widget: "sign_in", labelKind: "account", previousLabel: null, audience },
      { widget: "secret", fieldLabel: "service_key", hint: null, audience },
    ])
      expect(ConnectCardView.safeParse({ ...asker, ...widget }).success).toBe(true);
    const reader = {
      viewerIsAsker: false,
      widget: "secret",
      askerName: "Iris",
      service: "Stock",
      state: "idle",
    };
    expect(ConnectCardView.safeParse(reader).success).toBe(true);
    expect(ConnectCardView.safeParse({ ...reader, api: preview }).success).toBe(false);
    const confirm = {
      ...asker,
      widget: "confirm",
      change: "update",
      target: audience,
      before: audience,
      after: audience,
    };
    expect(ConnectCardView.safeParse(confirm).success).toBe(false);
    expect(
      ConnectCardView.safeParse({
        ...confirm,
        api: {
          ...preview,
          changes: { added: ["New"], removed: [], changed: [] },
          accounts: { own: 1, managed: [] },
        },
      }).success,
    ).toBe(true);
  });
});
