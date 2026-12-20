import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { checkArtifactArgs } from "./artifact-proof.ts";

const original = {
  chatId: randomUUID(),
  ownerId: randomUUID(),
  viewerId: randomUUID(),
  organizationId: randomUUID(),
};
const { chatId: conversationId, ownerId, viewerId, organizationId } = original;
const speakers = [ownerId, viewerId, ownerId];
const replies = [
  "Hi there! [tools: 0]",
  "Hi Alex Kim! (participants: Alex Kim, Víctor Ruiz) Echo: But we need multi-tenancy",
  "Hi Víctor Ruiz! (participants: Alex Kim, Víctor Ruiz) Echo: What about cost?",
] as const;
const prompts = ["Propose an architecture", "But we need multi-tenancy", "What about cost?"];
const turns = speakers.flatMap((userId, i) => {
  const shared = { organizationId, conversationId, threadId: null };
  return [
    {
      ...shared,
      id: randomUUID(),
      seq: 2 * i + 1,
      authorId: userId,
      authorKind: "user",
      status: "sent",
      body: prompts[i]!,
      generation: undefined,
    },
    {
      ...shared,
      id: randomUUID(),
      seq: 2 * i + 2,
      authorId: null,
      authorKind: "agent",
      status: "completed",
      body: replies[i]!,
      generation: {
        id: randomUUID(),
        requesterUserId: userId,
        status: "completed",
        backend: "mock",
        provider: "mock",
        modelId: "mock-1",
        attempt: 1,
      },
    },
  ] as const;
});

const share = {
  id: randomUUID(),
  organizationId,
  conversationId,
  threadId: null,
  seq: 3,
  authorKind: "system",
  authorId: null,
  status: "sent",
  mentions: [{ kind: "user", id: viewerId }],
  body: "Víctor Ruiz shared this chat with Alex Kim · Can chat",
  generation: undefined,
};
const rows = [...turns.slice(0, 2), share, ...turns.slice(2).map((row) => ({ ...row, seq: row.seq + 1 }))];
describe("the same Scenario B", () => {
  it("keeps ordinary discovery and rejects direct B5 selection or a missing Compose receipt", async () => {
    const scenarioBProfile = await registerScenario();
    await expect(scenarioBProfile({}, [])).resolves.toBeUndefined();
    expect(checkArtifactArgs("compose", {}, ["e2e/compose/scenario-b.spec.ts"])).toBe(false);
    for (const args of [
      ["--grep", "B5"],
      ["--grep", "AI return"],
      ["--grep", "return"],
    ])
      await expect(scenarioBProfile({}, args)).rejects.toThrow();
    for (const env of [
      { OCW_ART_PROOF: "0" },
      { OCW_ART_RUN: randomUUID() },
      { OCW_ART_PROFILE: "compose" },
      { OCW_ART_PROOF: "1", OCW_ART_PROFILE: "compose", OCW_MODEL_PROVIDER: "mock" },
    ])
      await expect(scenarioBProfile(env, [])).rejects.toThrow();
  });

  it("requires a single unbroken chat with three attributed mock replies before B5", async () => {
    const { checkConversation } = await import("./scenario-b.ts");
    const valid = checkConversation(original, rows, replies);
    expect(valid.ids).toEqual(turns.map((r) => r.id));
    expect(valid.notice).toBe(share.id);
    expect(() => checkConversation(original, turns, replies)).toThrow();
    for (const wrong of [
      { ...share, mentions: [{ kind: "user", id: ownerId }] },
      { ...share, body: "Wrong audience" },
    ])
      expect(() =>
        checkConversation(original, [...rows.slice(0, 2), wrong, ...rows.slice(3)], replies),
      ).toThrow();
    expect(valid.answers).toEqual(rows.flatMap((r) => (r.generation ? [r.generation.id] : [])));
    expect(valid.proposal).toBe(
      "Propose an architecture\nHi there!\nBut we need multi-tenancy\nHi Alex Kim!\nWhat about cost?\nHi Víctor Ruiz!",
    );
    for (const change of [
      { chatId: randomUUID() },
      { viewerId: randomUUID() },
      { ownerId: viewerId },
      { organizationId: randomUUID() },
    ])
      expect(() => checkConversation({ ...original, ...change }, rows, replies)).toThrow();
    const answer = rows[1]!;
    for (const wrong of [
      { ...answer, body: "A different answer" },
      { ...answer, id: rows[0]!.id },
      { ...answer, conversationId: randomUUID() },
      { ...answer, seq: rows[0]!.seq },
      { ...answer, generation: { ...answer.generation!, requesterUserId: viewerId } },
      { ...answer, generation: { ...answer.generation!, backend: "org_key" } },
      { ...answer, generation: { ...answer.generation!, id: rows[4]!.generation!.id } },
    ])
      expect(() => checkConversation(original, [rows[0]!, wrong, ...rows.slice(2)], replies)).toThrow();
    expect(() => checkConversation(original, rows.slice(0, 4), replies)).toThrow();
    expect(() => checkConversation(original, [...rows, ...rows.slice(-2)], replies)).toThrow();
  });
  it("rejects a new generation, queued turn or changed usage even when the visible transcript matches", async () => {
    const { checkCounts } = await import("./scenario-b.ts");
    const baseline = { generations: 3, queued: 0, usage: 4 };
    expect(checkCounts(baseline, baseline)).toBe(3);
    for (const change of [{ generations: 2 }, { generations: 4 }, { queued: 1 }, { usage: 5 }, { usage: 2 }])
      expect(() => checkCounts(baseline, { ...baseline, ...change })).toThrow();
  });
});

// Only replace test registration. No request, response, browser or service is simulated.
async function registerScenario() {
  const register = Object.assign(vi.fn(), {
    describe: { configure: vi.fn() },
    beforeAll: vi.fn(),
    afterAll: vi.fn(),
  });
  vi.stubEnv("OCW_KEYS_PRIVATE", "1");
  vi.doMock("@playwright/test", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@playwright/test")>()),
    test: register,
  }));
  try {
    await import("../compose/scenario-b.spec.ts");
    expect(register.beforeAll).toHaveBeenCalledTimes(2);
    const guard: () => Promise<void> = register.beforeAll.mock.calls[0]![0];
    return async (env: NodeJS.ProcessEnv, args: string[]) => {
      const previous = process.argv;
      try {
        process.argv = ["node", "playwright", "test", ...args];
        for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
        await guard();
      } finally {
        process.argv = previous;
        vi.unstubAllEnvs();
      }
    };
  } finally {
    vi.doUnmock("@playwright/test");
    vi.unstubAllEnvs();
    vi.resetModules();
  }
}

it("binds both original readers to one launch and only the creator to the exact result bytes", async () => {
  const { checkReturn } = await import("./scenario-b.ts");
  const identity = { chatId: conversationId, ownerId, viewerId };
  const launch = { ...identity, sourceMessageId: randomUUID(), sessionId: randomUUID() };
  const publication = { artifactId: randomUUID(), version: 3, digest: "f".repeat(64) };
  const returned = {
    ...publication,
    chatId: conversationId,
    viewerId,
    sessionId: launch.sessionId,
    sourceMessageId: launch.sourceMessageId,
    downloadedBy: ownerId,
  };
  const current = {
    original: identity,
    launch,
    publication,
    returned,
    viewerStatus: 404,
    revocationStatus: 404,
    revokedBytes: 0,
  };
  expect(checkReturn(current)).toEqual(current);
  for (const change of [
    { chatId: randomUUID() },
    { sessionId: randomUUID() },
    { sourceMessageId: randomUUID() },
    { viewerId: ownerId },
    { downloadedBy: viewerId },
    { artifactId: randomUUID() },
    { version: 4 },
    { digest: "1".repeat(64) },
  ])
    expect(() => checkReturn({ ...current, returned: { ...returned, ...change } })).toThrow();
  for (const change of [
    { viewerStatus: 200 },
    { revocationStatus: 302 },
    { revokedBytes: 1 },
    { launch: { ...launch, ownerId: viewerId } },
    { publication: { ...publication, version: 2 } },
  ])
    expect(() => checkReturn({ ...current, ...change })).toThrow();
});

it("refuses any retained access to a launch after a grant replacement, even for the host", async () => {
  const { checkRetiredSession } = await import("./scenario-b.ts");
  const id = randomUUID();
  const denied = {
    session: 404,
    transcript: 404,
    origin: 404,
    follow: 404,
    artifacts: 404,
    sessions: [{ id: randomUUID() }],
  };
  checkRetiredSession(id, denied);
  for (const key of ["session", "transcript", "origin", "follow", "artifacts"]) {
    for (const status of [200, 204, 403, 503])
      expect(() => checkRetiredSession(id, { ...denied, [key]: status })).toThrow();
  }
  expect(() => checkRetiredSession(id, { ...denied, sessions: [...denied.sessions, { id }] })).toThrow();
});

it("accepts the exact project manager rule only for this creator", async () => {
  const { verifyManagement } = await import("./scenario-b.ts");
  const unitId = randomUUID();
  const rule = {
    id: randomUUID(),
    subjectKind: "user",
    subjectId: ownerId,
    scopeUnitId: unitId,
    permission: "work_session.full_control",
    effect: "allow",
    pathPrefix: null,
    tool: null,
  };
  expect(() => verifyManagement(ownerId, unitId, rule)).not.toThrow();
  for (const change of [
    { subjectId: viewerId },
    { scopeUnitId: null },
    { scopeUnitId: randomUUID() },
    { permission: "work_session.*" },
    { effect: "deny" },
    { subjectKind: "unit" },
    { tool: "Write" },
    { pathPrefix: "notes" },
  ])
    expect(() => verifyManagement(ownerId, unitId, { ...rule, ...change })).toThrow();
});

it("follows only the launch from this chat for the original grantee", async () => {
  const { followGeneration } = await import("./scenario-b.ts");
  const sessionId = randomUUID(),
    messageId = randomUUID(),
    generation = randomUUID();
  const expected = { ...original, sessionId, messageId };
  const binding = { kind: "launch", generation, sessionId, initiatorId: ownerId };
  const source = {
    id: messageId,
    conversationId,
    organizationId,
    threadId: null,
    card: { workCard: binding },
  };
  expect(followGeneration(expected, viewerId, source)).toBe(generation);
  expect(() => followGeneration(expected, ownerId, source)).toThrow();
  for (const wrong of [
    { ...source, id: randomUUID() },
    { ...source, threadId: randomUUID() },
    { ...source, conversationId: randomUUID() },
    { ...source, organizationId: randomUUID() },
    ...[{ kind: "result" }, { initiatorId: viewerId }, { sessionId: randomUUID() }, { generation: "" }].map(
      (change) => ({
        ...source,
        card: { workCard: { ...binding, ...change } },
      }),
    ),
  ])
    expect(() => followGeneration(expected, viewerId, wrong)).toThrow();
});
