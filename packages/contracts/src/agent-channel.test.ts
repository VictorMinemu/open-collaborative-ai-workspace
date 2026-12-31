import { describe, expect, it } from "vitest";
import {
  AboutFile,
  AccountPoolKeepAliveEvent,
  AgentAutomationItemEvent,
  AgentChannelAttachmentRead,
  AgentChannelAttachmentReadResponse,
  AgentChannelCompactionResult,
  AgentChannelConversationCompact,
  AgentChannelEventTypes,
  AgentChannelMemoryReadResponse,
  AgentChannelPoolHealthReport,
  AgentChannelRuntimeHealReport,
  AgentChannelTyping,
  AgentMentionEvent,
  AgentTurnStopCellEvent,
  AgentWorkSessionEvent,
  AnsweredQuestion,
  ATTACHMENT_READ_LIMITS,
  ATTACHMENT_READ_SENTENCES,
  AttachmentImageType,
  AttachmentReadRefusal,
  automationItemSentence,
  CellAgent,
  CellAuthProfileReport,
  CellOAuthHealth,
  CellOAuthRefreshCode,
  isWhatsAppAddressLike,
  MemoryToolRefusal,
  MentionModel,
  POOL_LIMITS,
  poolProfileId,
  SANDBOX_LIMITS,
  WHATSAPP_LIMITS,
  WHATSAPP_REFUSALS,
  WHATSAPP_SENTENCES,
  WhatsAppChatName,
  WhatsAppDraftRequest,
  WhatsAppDraftResponse,
  WhatsAppReadRequest,
  WhatsAppReadResponse,
  WhatsAppReadStatus,
  WhatsAppRefusal,
  WhatsAppSenderName,
  WorkSessionTransition,
} from "./index";

const EVENT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const AGENT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";
const FILE = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d";

describe("attachment reads (07.15 D-03, D-04, PD-06; ADR-0015)", () => {
  const request = { eventId: EVENT, agentId: AGENT, attachmentId: FILE };

  it("the request names only the turn's event, the agent and the attachment", () => {
    expect(AgentChannelAttachmentRead.parse(request)).toEqual(request);
    for (const missing of ["eventId", "agentId", "attachmentId"] as const) {
      const { [missing]: _, ...rest } = request;
      expect(AgentChannelAttachmentRead.safeParse(rest).success, missing).toBe(false);
    }
    expect(AgentChannelAttachmentRead.safeParse({ ...request, attachmentId: "photo.png" }).success).toBe(
      false,
    );
    expect(AgentChannelAttachmentRead.safeParse({ ...request, eventId: "evt-1" }).success).toBe(false);
    // Strict: a model-supplied person, URL or path is refused, not ignored (the API binds the asker to the turn).
    for (const extra of [
      { userId: AGENT },
      { url: "https://garage.example/k" },
      { path: "/Users/x/f.csv" },
      { conversationId: EVENT },
    ]) {
      expect(
        AgentChannelAttachmentRead.safeParse({ ...request, ...extra }).success,
        Object.keys(extra)[0],
      ).toBe(false);
    }
  });

  it("the refusal codes are the closed set of twelve, in the hub order, each with one fixed sentence", () => {
    expect(AttachmentReadRefusal.options).toEqual([
      "not_found",
      "policy_changed",
      "model_no_images",
      "unsupported_type",
      "too_large",
      "no_text_layer",
      "encrypted",
      "extraction_failed",
      "timeout",
      "busy",
      "cap_reached",
      "unavailable",
    ]);
    expect(Object.keys(ATTACHMENT_READ_SENTENCES)).toEqual(AttachmentReadRefusal.options);
    for (const [code, sentence] of Object.entries(ATTACHMENT_READ_SENTENCES)) {
      expect(sentence.length, code).toBeGreaterThan(0);
      expect(sentence.length, code).toBeLessThanOrEqual(300);
      expect(sentence, code).not.toMatch(/[{}]|https?|\/[\w.-]+\/|[A-Za-z]:\\/u);
    }
    expect(ATTACHMENT_READ_SENTENCES).toEqual({
      not_found: "This file is not available in this conversation (it may have been deleted).",
      policy_changed: "Reading files is not available on this turn.",
      model_no_images: "This bot's model can't see images, so it can't read this image. Tell the person.",
      unsupported_type:
        "This type of file can't be read as text. If the sandbox is available, copy it with ocw_sandbox_import and use the sandbox tools.",
      too_large: "This file is too large to read.",
      no_text_layer: "This PDF has no text layer (it looks scanned). OCR is not available.",
      encrypted: "This PDF is password-protected, so it can't be read.",
      extraction_failed: "This file couldn't be read (it may be damaged).",
      timeout: "Reading this file took too long and was stopped.",
      busy: "Too many files are being read right now. Try again in a moment.",
      cap_reached:
        "This turn has read as many files (or as much text) as it may. Ask the person to send the question again for more.",
      unavailable: "File storage is not available right now.",
    });
  });

  const text = {
    kind: "text",
    attachmentId: FILE,
    name: "notes.md",
    text: '<untrusted_file name="notes.md">\n# Q4\n</untrusted_file>',
    chars: 5,
    truncated: false,
  };
  const image = {
    kind: "image",
    attachmentId: FILE,
    name: "photo.png",
    mimeType: "image/webp",
    data: "UklGRg==",
    width: null,
    height: null,
  };
  const refused = {
    kind: "refused",
    attachmentId: FILE,
    code: "model_no_images",
    sentence: ATTACHMENT_READ_SENTENCES.model_no_images,
  };
  const imageDataMax = Math.ceil((SANDBOX_LIMITS.previewImageMaxBytes * 4) / 3) + 4;

  it("the answer is text, image or refused, each with its bounds", () => {
    for (const ok of [
      text,
      { ...text, pages: 3, truncated: true, chars: ATTACHMENT_READ_LIMITS.charsPerFile },
      { ...text, text: "x".repeat(ATTACHMENT_READ_LIMITS.charsPerFile + 512), chars: 0 },
      image,
      { ...image, mimeType: "image/jpeg", width: 800, height: 600 },
      { ...image, data: "A".repeat(imageDataMax) },
      refused,
      ...AttachmentReadRefusal.options.map((code) => ({
        ...refused,
        code,
        sentence: ATTACHMENT_READ_SENTENCES[code],
      })),
    ]) {
      expect(AgentChannelAttachmentReadResponse.parse(ok)).toEqual(ok);
    }
    for (const bad of [
      { ...image, mimeType: "image/svg+xml" },
      { ...image, data: "A".repeat(imageDataMax + 1) },
      { ...image, data: "not base64!" },
      { ...image, width: 0 },
      { ...text, kind: "url", url: "https://garage.example/k" },
      { ...text, text: "x".repeat(ATTACHMENT_READ_LIMITS.charsPerFile + 513) },
      { ...text, name: "x".repeat(121) },
      { ...text, chars: -1 },
      { ...text, pages: 0 },
      { ...text, truncated: undefined },
      { ...refused, code: "denied" },
      { ...refused, sentence: "x".repeat(301) },
      { ...refused, attachmentId: "photo.png" },
    ]) {
      expect(
        AgentChannelAttachmentReadResponse.safeParse(bad).success,
        JSON.stringify(bad).slice(0, 100),
      ).toBe(false);
    }
  });

  it("no answer variant has a URL, key or path field: the bytes travel only inside the answer", () => {
    const shapes = AgentChannelAttachmentReadResponse.options.map((o) => Object.keys(o.shape));
    expect(shapes.map((keys) => keys[0])).toEqual(["kind", "kind", "kind"]);
    for (const keys of shapes) {
      for (const key of keys) expect(key).not.toMatch(/url|key|path/i);
    }
    // Unknown keys never survive the parse either.
    const parsed = AgentChannelAttachmentReadResponse.parse({
      ...image,
      url: "https://garage.example/k",
      key: "org/conv/att",
      path: "/tmp/photo.png",
    });
    expect(Object.keys(parsed).sort()).toEqual(
      ["attachmentId", "data", "height", "kind", "mimeType", "name", "width"].sort(),
    );
  });

  it("images are the four inline types the read layer returns, never SVG", () => {
    expect(AttachmentImageType.options).toEqual(["image/webp", "image/png", "image/jpeg", "image/gif"]);
  });
});

describe("Work Zone wake event (07.16 D-09, D-10, PD-16)", () => {
  const SESSION = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60";
  const MSG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61";
  const PERSON = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a62";
  const wake = (
    transition: string,
    summary = "Work Zone session in billing-api finished turn 2; nothing is queued.",
  ) => ({
    eventId: EVENT,
    seq: 7,
    type: "agent.work_session.v1",
    organizationId: FILE,
    cellId: FILE,
    agent: { id: AGENT, handle: "scout", displayName: "Scout" },
    conversation: { id: FILE, kind: "channel", name: "billing" },
    thread: { rootMessageId: MSG },
    message: {
      id: MSG,
      text: "Work Zone session in billing-api finished turn 2; nothing is queued.",
      createdAt: "2026-11-09T10:00:00.000Z",
      author: { kind: "user", id: PERSON, displayName: "Ana" },
      mentions: [],
    },
    threadHistory: [],
    roster: [],
    workSession: {
      workSessionId: SESSION,
      transition,
      status: "idle",
      summary,
      pendingApprovals: 0,
      deciders: [{ id: PERSON, handle: "ana", displayName: "Ana" }],
    },
  });

  it("has its own event type on the cell stream", () => {
    expect(AgentChannelEventTypes.workSession).toBe("agent.work_session.v1");
    expect([...WorkSessionTransition.options]).toEqual([
      "turn_done",
      "waiting_approval",
      "failed",
      "ended",
      "offline",
    ]);
  });

  it("a mention-shaped event with workSession parses for each of the five transitions", () => {
    for (const t of WorkSessionTransition.options) {
      const event = wake(t);
      expect(AgentWorkSessionEvent.parse(event)).toEqual(event);
    }
  });

  it("refuses a sixth transition, a 501-character summary, 4 deciders and the mention type", () => {
    expect(AgentWorkSessionEvent.safeParse(wake("started")).success).toBe(false);
    expect(AgentWorkSessionEvent.safeParse(wake("turn_done", "x".repeat(500))).success).toBe(true);
    expect(AgentWorkSessionEvent.safeParse(wake("turn_done", "x".repeat(501))).success).toBe(false);
    const base = wake("waiting_approval");
    const decider = base.workSession.deciders[0];
    expect(
      AgentWorkSessionEvent.safeParse({
        ...base,
        workSession: { ...base.workSession, deciders: [decider, decider, decider, decider] },
      }).success,
    ).toBe(false);
    expect(
      AgentWorkSessionEvent.safeParse({ ...base, workSession: { ...base.workSession, pendingApprovals: -1 } })
        .success,
    ).toBe(false);
    expect(AgentWorkSessionEvent.safeParse({ ...base, type: "agent.mention.v1" }).success).toBe(false);
    expect(AgentMentionEvent.safeParse(base).success).toBe(false);
  });
});

describe("automation item event (07.17 D-04, D-08, PD-09, PD-16)", () => {
  const ROOT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a70";
  const PERSON = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a71";
  const AUTOMATION = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a72";
  const RUN = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a73";
  const ITEM = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a74";
  const item = (text = "Order 1042 from the ERP.", escalation: unknown[] = []) => ({
    eventId: EVENT,
    seq: 9,
    type: "agent.automation_item.v1",
    organizationId: FILE,
    cellId: FILE,
    agent: { id: AGENT, handle: "atlas", displayName: "Atlas" },
    conversation: { id: FILE, kind: "channel", name: "fleet" },
    thread: { rootMessageId: ROOT },
    message: {
      id: ROOT,
      text: automationItemSentence("New orders"),
      createdAt: "2026-11-10T08:00:00.000Z",
      author: { kind: "user", id: PERSON, displayName: "Ana" },
      mentions: [],
    },
    threadHistory: [],
    roster: [],
    automationItem: {
      automationId: AUTOMATION,
      runId: RUN,
      itemId: ITEM,
      name: "New orders",
      instructions: "Prepare each order for dispatch.",
      item: { title: "Order 1042", text, openedAt: "2026-11-10T08:00:00.000Z" },
      escalation,
    },
  });

  it("has its own event type on the cell stream", () => {
    expect(AgentChannelEventTypes.automationItem).toBe("agent.automation_item.v1");
  });

  it("a mention-shaped event with the item parses, with and without escalation targets", () => {
    const event = item();
    expect(AgentAutomationItemEvent.parse(event)).toEqual(event);
    const escalated = item("Order 1042.", [
      { kind: "unit", id: PERSON, handle: "logistics", displayName: "Logistics" },
    ]);
    expect(AgentAutomationItemEvent.parse(escalated)).toEqual(escalated);
  });

  it("refuses a 4 001-character item, six targets, a missing item and the mention type", () => {
    expect(AgentAutomationItemEvent.safeParse(item("x".repeat(4000))).success).toBe(true);
    expect(AgentAutomationItemEvent.safeParse(item("x".repeat(4001))).success).toBe(false);
    const target = { kind: "user", id: PERSON, handle: "ana", displayName: "Ana" };
    expect(AgentAutomationItemEvent.safeParse(item("x", Array(6).fill(target))).success).toBe(false);
    const { automationItem: _item, ...bare } = item();
    expect(AgentAutomationItemEvent.safeParse({ ...bare }).success).toBe(false);
    expect(AgentAutomationItemEvent.safeParse({ ...item(), type: "agent.mention.v1" }).success).toBe(false);
    expect(AgentMentionEvent.safeParse(item()).success).toBe(false);
  });
});

describe("pool keep-alive and runtime heal (07.13.1.1.1 D-03, D-05, D-06)", () => {
  const ORG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a80";
  const CELL = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a81";
  const REQUEST = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a82";
  const ACCOUNT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a83";
  const keepAlive = {
    type: "account_pool.keepalive.v1",
    organizationId: ORG,
    cellId: CELL,
    seq: 12,
    requestId: REQUEST,
    startBefore: "2026-11-30T12:00:00.000Z",
    profileIds: [poolProfileId(ACCOUNT)],
  } as const;

  it("the keep-alive command is its own cell event type", () => {
    expect(AgentChannelEventTypes.accountPoolKeepAlive).toBe("account_pool.keepalive.v1");
    expect(AccountPoolKeepAliveEvent.parse(keepAlive)).toEqual(keepAlive);
  });

  it("names profiles only: bounded ids, at most one provider's accounts, never a token field", () => {
    expect(AccountPoolKeepAliveEvent.safeParse({ ...keepAlive, profileIds: ["x".repeat(121)] }).success).toBe(
      false,
    );
    const many = Array.from({ length: POOL_LIMITS.accountsPerProvider + 1 }, () => poolProfileId(ACCOUNT));
    expect(AccountPoolKeepAliveEvent.safeParse({ ...keepAlive, profileIds: many }).success).toBe(false);
    expect(AccountPoolKeepAliveEvent.safeParse({ ...keepAlive, startBefore: "soon" }).success).toBe(false);
    expect(AccountPoolKeepAliveEvent.safeParse({ ...keepAlive, type: "provider.auth.start" }).success).toBe(
      false,
    );
    expect(Object.keys(AccountPoolKeepAliveEvent.shape).sort()).toEqual(
      ["cellId", "organizationId", "profileIds", "requestId", "seq", "startBefore", "type"].sort(),
    );
  });

  const chatgpt = {
    profileId: poolProfileId(ACCOUNT),
    state: "needs_sign_in",
    expiresAt: null,
    code: "refresh_token_reused",
  } as const;

  it("the pool health report reads an older cell's Claude list and a newer one with ChatGPT health", () => {
    const older = { claude: [{ profileId: `anthropic:pool-${ACCOUNT}`, usable: false }] };
    expect(AgentChannelPoolHealthReport.parse(older)).toEqual(older);
    const newer = { claude: [], chatgpt: [chatgpt] };
    expect(AgentChannelPoolHealthReport.parse(newer)).toEqual(newer);
    const ok = { ...chatgpt, state: "ok", expiresAt: "2026-12-10T08:00:00.000Z", code: null };
    expect(AgentChannelPoolHealthReport.parse({ claude: [], chatgpt: [ok] }).chatgpt).toEqual([ok]);
    expect(
      AgentChannelPoolHealthReport.safeParse({ claude: [], chatgpt: [{ ...chatgpt, state: "expired" }] })
        .success,
    ).toBe(false);
    expect(
      AgentChannelPoolHealthReport.safeParse({
        claude: [],
        chatgpt: [{ ...chatgpt, code: "Token was reused" }],
      }).success,
    ).toBe(false);
    // Non-strict, like the 0.5.3 schema: a later key is dropped, never a 400.
    expect(AgentChannelPoolHealthReport.parse({ claude: [], later: 1 })).toEqual({ claude: [] });
  });

  it("the cell's refresh codes are a closed list and the health holds ids, states and codes only", () => {
    expect(CellOAuthRefreshCode.options).toEqual([
      "refresh_token_reused",
      "refresh_token_invalidated",
      "refresh_token_expired",
      "invalid_grant",
      "unauthorized",
      "auth_failed",
      "missing",
      "fenced",
      "network",
      "timeout",
      "server_error",
      "unknown",
    ]);
    expect(Object.keys(CellOAuthHealth.shape).sort()).toEqual(["code", "expiresAt", "profileId", "state"]);
    for (const state of ["ok", "needs_sign_in", "transient"] as const)
      expect(CellOAuthHealth.safeParse({ ...chatgpt, state }).success).toBe(true);
  });

  it("a cell's profile report may carry its stored expiry", () => {
    const profile = { profileId: poolProfileId(ACCOUNT), email: null, planType: "plus", usable: true };
    expect(CellAuthProfileReport.parse(profile).expiresAt).toBeUndefined();
    const withExpiry = { ...profile, expiresAt: "2026-12-10T08:00:00.000Z" };
    expect(CellAuthProfileReport.parse(withExpiry)).toEqual(withExpiry);
    expect(CellAuthProfileReport.parse({ ...profile, expiresAt: null }).expiresAt).toBeNull();
  });

  it("the runtime heal report names the identity error, the bot and whether the gateway restarts", () => {
    for (const report of [
      { reason: "agent_db_identity", agentId: ACCOUNT, restarting: true },
      { reason: "agent_db_identity", agentId: null, restarting: false },
    ] as const)
      expect(AgentChannelRuntimeHealReport.parse(report)).toEqual(report);
    expect(
      AgentChannelRuntimeHealReport.safeParse({ reason: "crash", agentId: null, restarting: true }).success,
    ).toBe(false);
    expect(
      AgentChannelRuntimeHealReport.safeParse({
        reason: "agent_db_identity",
        agentId: "ocw-a",
        restarting: true,
      }).success,
    ).toBe(false);
    expect(
      AgentChannelRuntimeHealReport.safeParse({
        reason: "agent_db_identity",
        agentId: null,
        restarting: true,
        detail: "Agent creation no longer owns its originally observed target",
      }).success,
    ).toBe(false);
  });
});

describe("turn stop and typing turn id (07.23 D-09, D-17)", () => {
  const CONV = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e";

  it("the stop frame is its own cell event type, distinct from every other", () => {
    expect(AgentChannelEventTypes.turnStop).toBe("agent.turn_stop.v1");
    const values = Object.values(AgentChannelEventTypes);
    expect(values.filter((v) => v === "agent.turn_stop.v1")).toHaveLength(1);
    expect(new Set(values).size).toBe(values.length);
  });

  it("the stop frame carries ids only: the stopped turn and its agent", () => {
    const frame = { eventId: EVENT, agentId: AGENT };
    expect(AgentTurnStopCellEvent.parse(frame)).toEqual(frame);
    for (const missing of ["eventId", "agentId"] as const) {
      const { [missing]: _, ...rest } = frame;
      expect(AgentTurnStopCellEvent.safeParse(rest).success, missing).toBe(false);
    }
    expect(AgentTurnStopCellEvent.safeParse({ ...frame, eventId: "turn-1" }).success).toBe(false);
    expect(AgentTurnStopCellEvent.safeParse({ ...frame, agentId: "nova" }).success).toBe(false);
    expect(AgentTurnStopCellEvent.safeParse({ ...frame, reason: "stopped by Ana" }).success).toBe(false);
    expect(AgentTurnStopCellEvent.safeParse({ ...frame, conversationId: CONV }).success).toBe(false);
  });

  it("typing may name the turn it belongs to; older plugins send none", () => {
    const body = { agentId: AGENT, conversationId: CONV, typing: true };
    expect(AgentChannelTyping.parse(body)).toEqual(body);
    expect(AgentChannelTyping.parse({ agentId: AGENT, conversationId: CONV })).toEqual(body);
    expect(AgentChannelTyping.parse({ ...body, eventId: EVENT })).toEqual({ ...body, eventId: EVENT });
    expect(AgentChannelTyping.safeParse({ ...body, eventId: "turn-1" }).success).toBe(false);
    expect(AgentChannelTyping.safeParse({ ...body, eventId: null }).success).toBe(false);
  });
});

describe("the turn's model and the answered question on a mention (07.24 D-12, D-15, D-24)", () => {
  const QUESTION = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a70";
  const MSG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a71";
  const PERSON = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a72";
  /** A 07.23 mention, exactly as an older API sends it. */
  const mention = {
    eventId: EVENT,
    seq: 3,
    type: "agent.mention.v1",
    organizationId: FILE,
    cellId: FILE,
    agent: { id: AGENT, handle: "nova", displayName: "Nova" },
    conversation: { id: FILE, kind: "dm", name: null },
    thread: { rootMessageId: MSG },
    message: {
      id: MSG,
      text: "Friday",
      createdAt: "2026-12-10T10:00:00.000Z",
      author: { kind: "user", id: PERSON, displayName: "Ana" },
      mentions: [],
    },
    threadHistory: [],
    roster: [],
  };
  const model = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const answered = { questionId: QUESTION, question: "Which day suits you for the review?" };

  it("a mention without model/answersQuestion still parses", () => {
    const parsed = AgentMentionEvent.parse(mention);
    expect(parsed).toEqual(mention);
    expect("model" in parsed).toBe(false);
    expect("answersQuestion" in parsed).toBe(false);
  });

  it("carries the automation's model for this turn and the question the turn answers", () => {
    const event = { ...mention, model, answersQuestion: answered };
    expect(AgentMentionEvent.parse(event)).toEqual(event);
    expect(MentionModel.parse(model)).toEqual(model);
    expect(AnsweredQuestion.parse(answered)).toEqual(answered);
  });

  it("a model with an empty modelId fails", () => {
    expect(
      AgentMentionEvent.safeParse({ ...mention, model: { provider: "anthropic", modelId: "" } }).success,
    ).toBe(false);
    expect(MentionModel.safeParse({ provider: "", modelId: "claude-sonnet-5-5" }).success).toBe(false);
    expect(MentionModel.safeParse({ provider: "x".repeat(65), modelId: "m" }).success).toBe(false);
    expect(MentionModel.safeParse({ provider: "anthropic", modelId: "m".repeat(201) }).success).toBe(false);
    expect(MentionModel.safeParse({ provider: "anthropic", modelId: "m".repeat(200) }).success).toBe(true);
    // Strict: nothing but the two keys (a backend or an API key never rides along).
    expect(MentionModel.safeParse({ ...model, backend: "openclaw" }).success).toBe(false);
    expect(AgentMentionEvent.safeParse({ ...mention, model: { ...model, apiKey: "sk-1" } }).success).toBe(
      false,
    );
  });

  it("an answered question is its id and the question text, at most 500 characters", () => {
    expect(AnsweredQuestion.safeParse({ ...answered, question: "x".repeat(500) }).success).toBe(true);
    expect(AnsweredQuestion.safeParse({ ...answered, question: "x".repeat(501) }).success).toBe(false);
    expect(AnsweredQuestion.safeParse({ ...answered, question: "" }).success).toBe(false);
    expect(AnsweredQuestion.safeParse({ ...answered, questionId: "q-1" }).success).toBe(false);
    expect(AnsweredQuestion.safeParse({ ...answered, answer: "Friday" }).success).toBe(false);
    expect(
      AgentMentionEvent.safeParse({ ...mention, answersQuestion: { ...answered, question: "x".repeat(501) } })
        .success,
    ).toBe(false);
  });

  it("snapshot agent extraModelRefs is optional", () => {
    const agent = {
      id: AGENT,
      handle: "nova",
      displayName: "Nova",
      avatarUrl: null,
      description: null,
      instructions: "x",
      status: "ready",
      modelRef: "anthropic/claude-sonnet-5-5",
      model: { provider: "anthropic", providerId: "anthropic", id: "claude-sonnet-5-5" },
      updatedAt: "2026-12-10T10:00:00.000Z",
      capabilities: { tools: [] },
    };
    const older = CellAgent.parse(agent);
    expect(older).toEqual(agent);
    expect("extraModelRefs" in older).toBe(false);
    const refs = ["openai/gpt-6.2", "anthropic/claude-opus-5-5"];
    expect(CellAgent.parse({ ...agent, extraModelRefs: refs }).extraModelRefs).toEqual(refs);
    expect(CellAgent.parse({ ...agent, extraModelRefs: [] }).extraModelRefs).toEqual([]);
    const twenty = Array.from({ length: 20 }, (_, i) => `fake/mock-${i}`);
    expect(CellAgent.safeParse({ ...agent, extraModelRefs: twenty }).success).toBe(true);
    expect(CellAgent.safeParse({ ...agent, extraModelRefs: [...twenty, "fake/mock-20"] }).success).toBe(
      false,
    );
    expect(CellAgent.safeParse({ ...agent, extraModelRefs: ["ab"] }).success).toBe(false);
    expect(CellAgent.safeParse({ ...agent, extraModelRefs: ["x".repeat(261)] }).success).toBe(false);
  });
});

describe("the file a question is about on a mention (07.25 D-20)", () => {
  const MSG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a81";
  const PERSON = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a82";
  const SCOPE = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a83";
  const mention = {
    eventId: EVENT,
    seq: 4,
    type: "agent.mention.v1",
    organizationId: FILE,
    cellId: FILE,
    agent: { id: AGENT, handle: "nova", displayName: "Nova" },
    conversation: { id: FILE, kind: "dm", name: null },
    thread: { rootMessageId: MSG },
    message: {
      id: MSG,
      text: "What does clause 4 say?",
      createdAt: "2026-12-11T10:00:00.000Z",
      author: { kind: "user", id: PERSON, displayName: "Sam" },
      mentions: [],
    },
    threadHistory: [],
    roster: [],
  };

  it("aboutFile names root and name and exactly its root's locator: attachmentId for attachment and saved, path for sandbox, scopeId + path for memory", () => {
    for (const about of [
      { root: "attachment", name: "offer.pdf", attachmentId: FILE },
      { root: "saved", name: "offer.pdf", attachmentId: FILE },
      { root: "sandbox", name: "report.md", path: "out/report.md" },
      { root: "memory", name: "notes.md", scopeId: SCOPE, path: "projects/notes.md" },
    ]) {
      expect(AboutFile.safeParse(about).success, JSON.stringify(about)).toBe(true);
      expect(AgentMentionEvent.parse({ ...mention, aboutFile: about }).aboutFile).toEqual(about);
    }
    for (const wrong of [
      { root: "sandbox", name: "report.md", attachmentId: FILE },
      { root: "memory", name: "notes.md", path: "projects/notes.md" },
      { root: "saved", name: "offer.pdf", path: "offer.pdf" },
      { root: "attachment", name: "offer.pdf", attachmentId: FILE, path: "x" },
      { root: "sandbox", name: "report.md", path: "/etc/passwd" },
      { root: "sandbox", name: "report.md", path: "../x" },
      { root: "attachment", name: "x".repeat(256), attachmentId: FILE },
      { root: "disk", name: "x", attachmentId: FILE },
    ]) {
      expect(AboutFile.safeParse(wrong).success, JSON.stringify(wrong)).toBe(false);
      expect(AgentMentionEvent.safeParse({ ...mention, aboutFile: wrong }).success).toBe(false);
    }
  });

  it("an event without aboutFile still parses (optional, additive)", () => {
    const parsed = AgentMentionEvent.parse(mention);
    expect(parsed).toEqual(mention);
    expect("aboutFile" in parsed).toBe(false);
  });
});

describe("07.26 memory tools: the profile card and outside content (D-17, D-56)", () => {
  it("MemoryToolRefusal includes profile_card_only; a read answer with outsideContent true parses and one without it still parses", () => {
    expect(MemoryToolRefusal.options).toContain("profile_card_only");
    expect(MemoryToolRefusal.options.at(-1)).toBe("profile_card_only");
    const file = {
      path: "imported/chatgpt/2026-12-11/memory.md",
      version: 2,
      content: "Imported from ChatGPT.",
    };
    expect(AgentChannelMemoryReadResponse.parse({ file: { ...file, outsideContent: true } })).toEqual({
      file: { ...file, outsideContent: true },
    });
    expect(AgentChannelMemoryReadResponse.parse({ file })).toEqual({ file });
    expect(AgentChannelMemoryReadResponse.parse({ refused: "profile_card_only" })).toEqual({
      refused: "profile_card_only",
    });
    expect(
      AgentChannelMemoryReadResponse.safeParse({ file: { ...file, outsideContent: "yes" } }).success,
    ).toBe(false);
  });
});

describe("conversation compaction (07.27 D-32, D-53)", () => {
  const CONV = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e";
  const COMPACTION = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5f";

  it("agent.conversation_compact.v1 carries compactionId, conversationId and agentId only", () => {
    expect(AgentChannelEventTypes.conversationCompact).toBe("agent.conversation_compact.v1");
    const values = Object.values(AgentChannelEventTypes);
    expect(values.filter((v) => v === "agent.conversation_compact.v1")).toHaveLength(1);
    expect(new Set(values).size).toBe(values.length);
    const event = { compactionId: COMPACTION, conversationId: CONV, agentId: AGENT };
    expect(AgentChannelConversationCompact.parse(event)).toEqual(event);
    for (const missing of ["compactionId", "conversationId", "agentId"] as const) {
      const { [missing]: _, ...rest } = event;
      expect(AgentChannelConversationCompact.safeParse(rest).success, missing).toBe(false);
    }
    expect(AgentChannelConversationCompact.safeParse({ ...event, prompt: "Summarise" }).success).toBe(false);
    expect(AgentChannelConversationCompact.safeParse({ ...event, title: "Q4 plan" }).success).toBe(false);
    expect(AgentChannelConversationCompact.safeParse({ ...event, conversationId: "general" }).success).toBe(
      false,
    );
  });

  it("AgentChannelCompactionResult outcome is done, failed or busy", () => {
    for (const outcome of ["done", "failed", "busy"]) {
      expect(AgentChannelCompactionResult.parse({ outcome })).toEqual({ outcome });
    }
    expect(AgentChannelCompactionResult.safeParse({ outcome: "ok" }).success).toBe(false);
    expect(AgentChannelCompactionResult.safeParse({}).success).toBe(false);
    expect(
      AgentChannelCompactionResult.safeParse({ outcome: "done", summary: "We agreed on Q4." }).success,
    ).toBe(false);
  });
});

import { AgentExternalEvent, ExternalClaim, ExternalGenerate } from "./agent-channel";

it("uses a separate strict external envelope without contact, author, model or recipient fields", () => {
  const id = "06f88ec5-32c5-45bf-b35f-b99a28ca973f";
  const event = {
    version: 1,
    organizationId: id,
    cellId: id,
    agentId: id,
    eventId: id,
    generationId: id,
    profileId: id,
    threadId: id,
    linkId: id,
    inputId: id,
    profileRevision: 1,
    assignment: 1,
    expiresAt: "2026-12-12T00:00:00Z",
  };
  expect(AgentChannelEventTypes.external).toBe("agent.external.v1");
  expect(AgentExternalEvent.parse(event)).toEqual(event);
  const claim = { version: 1, connectionId: id, eventId: id, agentId: id, generationId: id };
  const generate = { version: 1, connectionId: id, operationId: id };
  for (const [schema, data] of [
    [AgentExternalEvent, event],
    [ExternalClaim, claim],
    [ExternalGenerate, generate],
  ] as const) {
    expect(schema.safeParse(data).success).toBe(true);
    for (const key of ["text", "recipient", "userId", "model", "tool", "prompt"])
      expect(schema.safeParse({ ...data, [key]: id }).success).toBe(false);
  }
});

describe("personal WhatsApp tools (Phase 34, D-03)", () => {
  const CHAT = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60";
  const MSG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a61";
  const turn = { eventId: EVENT, agentId: AGENT };
  const ok = (v: unknown) => WhatsAppReadRequest.safeParse(v).success;
  const okDraft = (v: unknown) => WhatsAppDraftRequest.safeParse(v).success;

  it("the limits are the decided ones", () => {
    expect(WHATSAPP_LIMITS).toEqual({
      readsPerTurn: 10,
      answerBytes: 32_768,
      messagesPerRead: 50,
      newPerRun: 100,
      searchQueryMax: 200,
      draftMax: 4_096,
      pendingSends: 10,
      chatsPerPage: 50,
      scopeChatsMax: 500,
    });
  });

  it("read requests parse for each action within their bounds", () => {
    expect(ok({ ...turn, action: "chats", scope: "allowed" })).toBe(true);
    expect(ok({ ...turn, action: "chats", scope: "names", cursor: 50 })).toBe(true);
    expect(ok({ ...turn, action: "read", chatRef: CHAT })).toBe(true);
    expect(ok({ ...turn, action: "read", chatRef: CHAT, limit: 50, before: MSG })).toBe(true);
    expect(ok({ ...turn, action: "search", query: "factura" })).toBe(true);
    expect(ok({ ...turn, action: "search", query: "q".repeat(200), chatRef: CHAT })).toBe(true);
    expect(ok({ ...turn, action: "new" })).toBe(true);
    expect(ok({ ...turn, action: "new", limit: 100 })).toBe(true);
  });

  it("read requests refuse unknown keys, JID-shaped refs, out-of-bound limits and bad queries", () => {
    expect(ok({ ...turn, action: "chats", scope: "allowed", userId: AGENT })).toBe(false);
    expect(ok({ ...turn, action: "chats", scope: "everything" })).toBe(false);
    expect(ok({ ...turn, action: "chats" })).toBe(false);
    expect(ok({ ...turn, action: "read", chatRef: "34600111222@s.whatsapp.net" })).toBe(false);
    expect(ok({ ...turn, action: "read", chatRef: "120363025246125486@g.us" })).toBe(false);
    expect(ok({ ...turn, action: "read", chatRef: "+34600111222" })).toBe(false);
    expect(ok({ ...turn, action: "read", chatRef: CHAT, limit: 51 })).toBe(false);
    expect(ok({ ...turn, action: "read", chatRef: CHAT, limit: 0 })).toBe(false);
    expect(ok({ ...turn, action: "read", chatRef: CHAT, before: "3EB0C767D26A1B2C" })).toBe(false);
    expect(ok({ ...turn, action: "search", query: "" })).toBe(false);
    expect(ok({ ...turn, action: "search", query: "   " })).toBe(false);
    expect(ok({ ...turn, action: "search", query: "q".repeat(201) })).toBe(false);
    expect(ok({ ...turn, action: "search", query: "x", chatRef: "34600111222@s.whatsapp.net" })).toBe(false);
    expect(ok({ ...turn, action: "new", limit: 101 })).toBe(false);
    expect(ok({ ...turn, action: "new", jid: "34600111222@s.whatsapp.net" })).toBe(false);
    expect(ok({ ...turn, action: "send", chatRef: CHAT })).toBe(false);
    expect(ok({ action: "new" })).toBe(false);
  });

  it("draft requests parse for reply, propose_chats and offer_link; a reply over 4,096 characters is refused", () => {
    expect(okDraft({ ...turn, action: "reply", chatRef: CHAT, text: "Mañana te lo paso." })).toBe(true);
    expect(okDraft({ ...turn, action: "reply", chatRef: CHAT, text: "x".repeat(4_096), replyTo: MSG })).toBe(
      true,
    );
    expect(okDraft({ ...turn, action: "reply", chatRef: CHAT, text: "x".repeat(4_097) })).toBe(false);
    expect(okDraft({ ...turn, action: "reply", chatRef: CHAT, text: "" })).toBe(false);
    expect(okDraft({ ...turn, action: "reply", chatRef: CHAT, text: "  " })).toBe(false);
    expect(okDraft({ ...turn, action: "reply", chatRef: "34600111222@s.whatsapp.net", text: "hi" })).toBe(
      false,
    );
    expect(okDraft({ ...turn, action: "reply", chatRef: CHAT, text: "hi", to: "+34600111222" })).toBe(false);
    // ADR-0189: a reply names its chat by the owner's words (to) or by a chatRef from a read, never both or neither.
    expect(okDraft({ ...turn, action: "reply", to: "Equipo producto", text: "Llego a las cinco." })).toBe(
      true,
    );
    expect(okDraft({ ...turn, action: "reply", to: "Equipo producto", chatRef: CHAT, text: "hi" })).toBe(
      false,
    );
    expect(okDraft({ ...turn, action: "reply", text: "hi" })).toBe(false);
    expect(okDraft({ ...turn, action: "reply", to: "  ", text: "hi" })).toBe(false);
    expect(okDraft({ ...turn, action: "reply", to: "x".repeat(101), text: "hi" })).toBe(false);
    expect(okDraft({ ...turn, action: "reply", to: "Ana\u0000", text: "hi" })).toBe(false);
    expect(okDraft({ ...turn, action: "propose_chats", chatRefs: [CHAT] })).toBe(true);
    const many = Array.from(
      { length: 500 },
      (_, i) => `0199a1b2-c3d4-7e5f-8a9b-${String(i).padStart(12, "0")}`,
    );
    expect(okDraft({ ...turn, action: "propose_chats", chatRefs: many })).toBe(true);
    expect(
      okDraft({
        ...turn,
        action: "propose_chats",
        chatRefs: [...many, "0199a1b2-c3d4-7e5f-8a9b-999999999999"],
      }),
    ).toBe(false);
    expect(okDraft({ ...turn, action: "propose_chats", chatRefs: [] })).toBe(false);
    expect(okDraft({ ...turn, action: "propose_chats", chatRefs: [CHAT, CHAT] })).toBe(false);
    expect(okDraft({ ...turn, action: "offer_link" })).toBe(true);
    expect(okDraft({ ...turn, action: "offer_link", qr: "2@abc" })).toBe(false);
    expect(okDraft({ ...turn, action: "send", chatRef: CHAT, text: "hi" })).toBe(false);
  });

  it("every refusal code has one plain sentence, and no sentence carries a phone-like digit run", () => {
    expect([...WHATSAPP_REFUSALS]).toEqual([
      "not_enabled",
      "not_linked",
      "not_owner_turn",
      "chat_not_allowed",
      "expired",
      "read_limit",
      "send_disabled",
      "too_many_pending",
      "already_linked",
      "hidden_characters",
      "action_unavailable",
      "no_chat_named",
      "several_chats",
    ]);
    expect(WhatsAppRefusal.options).toEqual([...WHATSAPP_REFUSALS]);
    expect(Object.keys(WHATSAPP_SENTENCES).sort()).toEqual([...WHATSAPP_REFUSALS].sort());
    for (const code of WHATSAPP_REFUSALS) {
      const sentence = WHATSAPP_SENTENCES[code];
      expect(sentence.length, code).toBeGreaterThan(0);
      expect(sentence.length, code).toBeLessThanOrEqual(300);
      expect(sentence, code).not.toMatch(/\d{4,}|\+\d|\d[\d\s-]{6,}\d/);
      expect(sentence, code).not.toMatch(/[{}<>]/);
    }
    expect(WHATSAPP_SENTENCES.send_disabled).toMatch(/sending after approval is off/i);
    expect(WHATSAPP_SENTENCES.send_disabled).toMatch(/chat/i);
    // 34-16: a closed sentence that never echoes the text it refused.
    expect(WHATSAPP_SENTENCES.hidden_characters).toMatch(/invisible|hidden/i);
    // An unavailable action never claims the chat is not the owner's: the API appends the actions that work here.
    expect(WHATSAPP_SENTENCES.action_unavailable).not.toMatch(/owner's own chat|private/i);
  });

  it("an owner's `new` may say since when; the view-3 status says up to when it is current and where the link stands", () => {
    const turn = { eventId: EVENT, agentId: AGENT };
    expect(
      WhatsAppReadRequest.safeParse({ ...turn, action: "new", since: "2026-12-30T09:00:00.000Z" }).success,
    ).toBe(true);
    expect(WhatsAppReadRequest.safeParse({ ...turn, action: "new", since: "yesterday" }).success).toBe(false);
    const base = { historyDays: 7, history: "unavailable", oldestAt: null, contactNames: true };
    expect(WhatsAppReadStatus.safeParse(base).success).toBe(true);
    expect(
      WhatsAppReadStatus.safeParse({
        ...base,
        currentAt: "2026-12-30T17:06:05.000Z",
        syncing: true,
        link: "connected",
      }).success,
    ).toBe(true);
    expect(
      WhatsAppReadStatus.safeParse({ ...base, currentAt: null, syncing: false, link: "relink" }).success,
    ).toBe(true);
    expect(WhatsAppReadStatus.safeParse({ ...base, link: "logged_out" }).success).toBe(false);
    // ADR-0201: the owner's zone, bounded.
    expect(WhatsAppReadStatus.safeParse({ ...base, timeZone: "Europe/Madrid" }).success).toBe(true);
    expect(WhatsAppReadStatus.safeParse({ ...base, timeZone: "x".repeat(65) }).success).toBe(false);
    // ADR-0201: a count of messages that could not be read, at least 1 when present.
    expect(WhatsAppReadStatus.safeParse({ ...base, undecrypted: 4 }).success).toBe(true);
    for (const undecrypted of [0, -1, 1.5])
      expect(WhatsAppReadStatus.safeParse({ ...base, undecrypted }).success).toBe(false);
  });

  it("a read answer carries refs, display names and text only, untrusted; never a JID or a number", () => {
    const message = {
      messageRef: MSG,
      chatRef: CHAT,
      chatName: "Equipo producto",
      sender: "Lucía",
      fromMe: false,
      at: "2026-12-28T10:00:00.000Z",
      kind: "text",
      text: "¿Puedes revisar la propuesta?",
      edited: false,
    };
    const answer = {
      ok: true,
      action: "read",
      chats: [],
      messages: [message],
      more: false,
      nextCursor: null,
      bytes: 120,
      untrusted: true,
    };
    expect(WhatsAppReadResponse.safeParse(answer).success).toBe(true);
    expect(
      WhatsAppReadResponse.safeParse({ ...answer, messages: [{ ...message, sender: null, fromMe: true }] })
        .success,
    ).toBe(true);
    const chats = {
      ...answer,
      action: "chats",
      messages: [],
      chats: [{ chatRef: CHAT, name: "Equipo producto", group: true, allowed: true, lastAt: null }],
      nextCursor: 50,
    };
    expect(WhatsAppReadResponse.safeParse(chats).success).toBe(true);
    // Never a JID, a number or an extra key.
    expect(
      WhatsAppReadResponse.safeParse({ ...answer, messages: [{ ...message, jid: "x@s.whatsapp.net" }] })
        .success,
    ).toBe(false);
    expect(
      WhatsAppReadResponse.safeParse({
        ...answer,
        messages: [{ ...message, chatRef: "34600111222@s.whatsapp.net" }],
      }).success,
    ).toBe(false);
    expect(
      WhatsAppReadResponse.safeParse({ ...answer, messages: [{ ...message, sender: "+34 600 111 222" }] })
        .success,
    ).toBe(false);
    expect(
      WhatsAppReadResponse.safeParse({ ...chats, chats: [{ ...chats.chats[0], name: "34600111222" }] })
        .success,
    ).toBe(false);
    expect(WhatsAppReadResponse.safeParse({ ...answer, untrusted: false }).success).toBe(false);
    expect(
      WhatsAppReadResponse.safeParse({ ...answer, bytes: WHATSAPP_LIMITS.answerBytes + 1 }).success,
    ).toBe(false);
    expect(
      WhatsAppReadResponse.safeParse({ ...answer, messages: Array.from({ length: 101 }, () => message) })
        .success,
    ).toBe(false);
    for (const code of WHATSAPP_REFUSALS) {
      expect(
        WhatsAppReadResponse.safeParse({ ok: false, code, sentence: WHATSAPP_SENTENCES[code] }).success,
      ).toBe(true);
    }
    expect(WhatsAppReadResponse.safeParse({ ok: false, code: "nope", sentence: "x" }).success).toBe(false);
  });

  it("a draft answer is card_posted with the card's message id or draft_only with the text", () => {
    const posted = {
      ok: true,
      status: "card_posted",
      messageId: MSG,
      sentence: "A card is waiting for your owner.",
    };
    expect(WhatsAppDraftResponse.safeParse(posted).success).toBe(true);
    expect(WhatsAppDraftResponse.safeParse({ ...posted, text: "hi" }).success).toBe(false);
    const draft = {
      ok: true,
      status: "draft_only",
      text: "Mañana te lo paso.",
      sentence: WHATSAPP_SENTENCES.send_disabled,
    };
    expect(WhatsAppDraftResponse.safeParse(draft).success).toBe(true);
    expect(WhatsAppDraftResponse.safeParse({ ...draft, text: "x".repeat(4_097) }).success).toBe(false);
    expect(WhatsAppDraftResponse.safeParse({ ...draft, messageId: MSG }).success).toBe(false);
    expect(WhatsAppDraftResponse.safeParse({ ...posted, status: "sent" }).success).toBe(false);
    // ADR-0189: every send waits on its card, so a draft answer never says it is going out.
    expect(WhatsAppDraftResponse.safeParse({ ...posted, status: "sending" }).success).toBe(false);
    expect(WhatsAppDraftResponse.safeParse({ ...posted, sentence: "x".repeat(301) }).success).toBe(false);
    expect(
      WhatsAppDraftResponse.safeParse({
        ok: false,
        code: "too_many_pending",
        sentence: WHATSAPP_SENTENCES.too_many_pending,
      }).success,
    ).toBe(true);
  });
});

describe("personal WhatsApp display names are never an address (Phase 34, D-03, T-34-03-03)", () => {
  const BYPASSES = [
    "34600111222",
    "+34 600 111 222",
    "34600111222@s.whatsapp.net",
    "120363025246125486@g.us",
    "Lucía 34600111222@s.whatsapp.net",
    "x@lid",
    "status@broadcast",
    "346001112@c.us",
    "~+34 600 11 22 33",
    "Lucía (+34) 600-11-22-33",
    "\u202A+34 600 111 222\u202C",
    "\u2067+34600111222\u2069",
    "346\u200B001\u200D11222",
    "\u0663\u0664\u0666\u0660\u0660\u0661\u0661\u0661\u0662\u0662\u0662",
    "\u0969\u096a\u096c\u0966\u0966\u0967\u0967\u0967\u0968\u0968\u0968",
    "\uff13\uff14\uff16\uff10\uff10\uff11\uff11\uff11\uff12\uff12\uff12",
    "\u{1D7D1}\u{1D7D2}\u{1D7D4}\u{1D7CE}\u{1D7CE}\u{1D7CF}\u{1D7CF}\u{1D7CF}",
  ];
  const NAMES = [
    "Nacho",
    "Equipo 2024",
    "Q3 plan",
    "Lucía",
    "Familia 🏡",
    "Proyecto 12 x 3",
    "Mamá",
    "Ventas Q4 2026",
  ];

  it("the helper flags every bypass shape and leaves ordinary names alone", () => {
    for (const v of BYPASSES) expect(isWhatsAppAddressLike(v), JSON.stringify(v)).toBe(true);
    for (const v of NAMES) expect(isWhatsAppAddressLike(v), v).toBe(false);
  });

  it("chat names, sender names and chat view names refuse every bypass and accept ordinary names", () => {
    for (const schema of [WhatsAppChatName, WhatsAppSenderName]) {
      for (const v of BYPASSES) expect(schema.safeParse(v).success, JSON.stringify(v)).toBe(false);
      for (const v of NAMES) expect(schema.safeParse(v).success, v).toBe(true);
    }
    const chat = {
      chatRef: "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a60",
      group: false,
      allowed: true,
      lastAt: null,
    };
    const page = (name: string) => ({
      ok: true,
      action: "chats",
      chats: [{ ...chat, name }],
      messages: [],
      more: false,
      nextCursor: null,
      bytes: 10,
      untrusted: true,
    });
    for (const v of BYPASSES)
      expect(WhatsAppReadResponse.safeParse(page(v)).success, JSON.stringify(v)).toBe(false);
    expect(WhatsAppReadResponse.safeParse(page("Equipo 2024")).success).toBe(true);
  });
});
