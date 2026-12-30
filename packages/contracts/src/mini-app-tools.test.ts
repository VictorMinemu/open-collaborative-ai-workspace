import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  BUILTIN_TOOLS,
  TURN_CATALOG_TOOLS_MAX,
  TURN_PLATFORM_RESERVE,
  TURN_TOOLS_MAX,
} from "./bot-capabilities";
import { inspectionExample, sampleVisit } from "./mini-app-examples";
import { miniAppLimits as limits } from "./mini-app-limits";
import {
  AgentChannelMiniAppChange,
  AgentChannelMiniAppDraft,
  AgentChannelMiniAppDraftResponse,
  AgentChannelMiniAppQuery,
  AgentChannelMiniAppQueryResponse,
  MINI_APP_SENTENCES,
  MINI_APP_TOOL_NAMES,
} from "./mini-app-tools";
import { isApprovableTool, ToolPattern } from "./tool-approvals";

const eventId = randomUUID();
const scope = { appId: randomUUID(), releaseId: randomUUID(), generation: 2, digest: "a".repeat(64) };
const draft = { eventId, kind: "draft", ...inspectionExample };
const read = {
  eventId,
  scope,
  call: { op: "ocw.db.query", alias: "visits", query: { fields: ["site"], count: true } },
};
const update = {
  eventId,
  scope,
  call: {
    op: "ocw.db.update",
    alias: "visits",
    id: randomUUID(),
    version: 5,
    values: { report: "Ready" },
    unset: [],
  },
};
it("reserves only the three mini app tools, preserving the actual integrated catalog ceiling", () => {
  expect(MINI_APP_TOOL_NAMES).toEqual(["ocw_app_draft", "ocw_app_query", "ocw_app_change"]);
  expect(MINI_APP_TOOL_NAMES).toEqual([
    BUILTIN_TOOLS.appDraft,
    BUILTIN_TOOLS.appQuery,
    BUILTIN_TOOLS.appChange,
  ]);
  // API drafting takes a platform slot alongside the two connection tools; 07.45 (D-36) ocw_skill_find takes one more;
  // ADR-0150, ADR-0151 and ADR-0161 three more; Phase 34 (D-03) the two personal WhatsApp tools take two more;
  // ADR-0173 the two for made apps; ADR-0185 one for ocw_computer; ADR-0198 one for ocw_pulse.
  expect(TURN_PLATFORM_RESERVE).toBe(66 + MINI_APP_TOOL_NAMES.length + 3 + 2 + 2 + 1 + 1);
  expect(TURN_CATALOG_TOOLS_MAX + TURN_PLATFORM_RESERVE).toBe(TURN_TOOLS_MAX);
  expect(TURN_TOOLS_MAX).toBe(128);
  for (const name of MINI_APP_TOOL_NAMES) expect(isApprovableTool(name)).toBe(name === "ocw_app_change");
  expect(ToolPattern.safeParse("ocw_app_change").success).toBe(true);
});
it("admits bounded inert input or one exact released reference, never both or an arbitrary URL", () => {
  expect(AgentChannelMiniAppDraft.parse(draft)).toEqual(draft);
  const reference = { eventId, kind: "reference", scope };
  expect(AgentChannelMiniAppDraft.parse(reference)).toEqual(reference);
  const file = { eventId, kind: "draft", manifest: draft.manifest, attachmentId: randomUUID() };
  expect(AgentChannelMiniAppDraft.parse(file)).toEqual(file);
  for (const candidate of [
    { ...draft, attachmentId: file.attachmentId },
    { ...draft, source: "x".repeat(limits.sourceBytes + 1) },
    { ...draft, appId: scope.appId },
    { ...file, attachmentId: "not-an-id" },
    { ...file, url: "https://invalid.example" },
    { ...reference, scope: { ...scope, generation: 0 } },
    { ...reference, source: "<p>test</p>" },
    { ...reference, kind: "publish" },
  ])
    expect(AgentChannelMiniAppDraft.safeParse(candidate).success).toBe(false);
});
it("binds each operation to a real event and immutable release, with no client-supplied actor or privileged fields", () => {
  for (const [schema, body] of [
    [AgentChannelMiniAppDraft, draft],
    [AgentChannelMiniAppQuery, read],
    [AgentChannelMiniAppChange, update],
  ] as const) {
    expect(schema.parse(body)).toEqual(body);
    for (const extra of [
      { eventId: "missing" },
      { userId: randomUUID() },
      { agentId: randomUUID() },
      { approved: true },
      { approvalId: randomUUID() },
      { tool: "ocw_http_request" },
      { turnId: randomUUID() },
      { mountId: randomUUID() },
      { destination: randomUUID() },
    ]) {
      expect(schema.safeParse({ ...body, ...extra }).success).toBe(false);
    }
  }
  for (const call of [
    { ...update.call, version: 0 },
    { ...update.call, version: undefined },
    { ...update.call, alias: "invalid.alias" },
    { ...update.call, values: { report: "x".repeat(limits.requestBytes) } },
    read.call,
    { op: "ocw.db.export", alias: "visits" },
  ]) {
    expect(AgentChannelMiniAppChange.safeParse({ ...update, call }).success).toBe(false);
  }
  expect(AgentChannelMiniAppQuery.safeParse(update).success).toBe(false);
  expect(AgentChannelMiniAppQuery.safeParse({ ...read, scope: { ...scope, digest: "bad" } }).success).toBe(
    false,
  );
});
it("withholds titles and host paths, requires untrusted rows and uses the fixed refusal sentence", () => {
  const receipt = {
    ok: true,
    kind: "draft",
    messageId: randomUUID(),
    versionId: randomUUID(),
    appId: randomUUID(),
  };
  expect(AgentChannelMiniAppDraftResponse.parse(receipt)).toEqual(receipt);
  expect(AgentChannelMiniAppDraftResponse.safeParse({ ...receipt, title: "Private" }).success).toBe(false);
  const row = {
    id: randomUUID(),
    version: 3,
    values: sampleVisit,
    untrusted: true,
    own: false,
    editable: false,
  };
  const result = { ok: true, page: { kind: "page", rows: [row] } };
  expect(AgentChannelMiniAppQueryResponse.parse(result)).toEqual(result);
  expect(
    AgentChannelMiniAppQueryResponse.safeParse({
      ...result,
      page: { kind: "page", rows: [{ ...row, untrusted: false }] },
    }).success,
  ).toBe(false);
  const refusal = { ok: false, code: "app_unavailable", sentence: MINI_APP_SENTENCES.app_unavailable };
  expect(AgentChannelMiniAppQueryResponse.parse(refusal)).toEqual(refusal);
  expect(
    AgentChannelMiniAppQueryResponse.safeParse({ ...refusal, sentence: "Private details" }).success,
  ).toBe(false);
});
