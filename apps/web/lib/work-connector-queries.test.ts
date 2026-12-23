import { EventTypes, WorkConnectorCallsResponse } from "@ocw/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiRequestError, api } from "./api";
import { approvalKeys } from "./approval-cache";
import { queryKeys } from "./queries";
import {
  connectorCallsOptions,
  onWorkConnectorFrame,
  workConnectCardOptions,
} from "./work-connector-queries";
import { currentCheckoutViewer } from "./workzone-queries";

type ApiModule = typeof import("./api");
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<ApiModule>()),
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), del: vi.fn() },
}));

/**
 * 07.42-16 (ADR-0117 §3, §6): the calls and the connect cards of a Work Zone session. The stream carries ids and states
 * only, so every name comes from the viewer's own read, taken again whenever an event says something changed.
 */

const SESSION = "1a1a1a1a-1111-4111-8111-111111111111";
const OTHER = "2b2b2b2b-2222-4222-8222-222222222222";
const PROMPT = "3c3c3c3c-3333-4333-8333-333333333333";
const CALL = "4d4d4d4d-4444-4444-8444-444444444444";
const CARD = "5e5e5e5e-5555-4555-8555-555555555555";
const APPROVAL = "6f6f6f6f-6666-4666-8666-666666666666";

const call = (over: Record<string, unknown> = {}) => ({
  callId: CALL,
  promptId: PROMPT,
  state: "running",
  service: "Zendesk",
  action: "Create ticket",
  readOnly: false,
  accountLabel: "soporte@",
  ownAccount: false,
  approvalId: null,
  refusalCode: null,
  createdAt: "2026-12-22T10:00:00.000Z",
  finishedAt: null,
  ...over,
});
const readerCard = {
  viewerIsAsker: false,
  widget: "sign_in",
  state: "idle",
  askerName: "Ana",
  service: "Notion",
};

const signIn = (qc: QueryClient, user = "ana") =>
  qc.setQueryData(queryKeys.me, {
    organization: { id: "org" },
    user: { id: user },
    sessionId: `login-${user}`,
  });
const viewer = (qc: QueryClient) => currentCheckoutViewer(qc);
const frame = (event: Record<string, unknown>, session = SESSION) =>
  ({
    op: "ev",
    topic: `ws:${session}`,
    seq: 7,
    type: EventTypes.workSessionEvent,
    data: { at: "2026-12-22T10:00:01.000Z", event },
  }) as Parameters<typeof onWorkConnectorFrame>[2];

let qc: QueryClient;
let stop: Array<() => void>;
const watch = (options: object) => {
  const observer = new QueryObserver(qc, options as never);
  stop.push(observer.subscribe(() => {}));
  return observer;
};
const get = vi.mocked(api.get);
const paths = () => get.mock.calls.map(([path]) => path);
const settle = () => vi.advanceTimersByTimeAsync(700);

beforeEach(() => {
  vi.useFakeTimers();
  qc = new QueryClient();
  stop = [];
  signIn(qc);
  get.mockReset();
});
afterEach(() => {
  for (const off of stop) off();
  qc.clear();
  vi.useRealTimers();
});

describe("the calls of a prompt", () => {
  it("reads them for one prompt with the contract's schema, and gives the list", async () => {
    get.mockResolvedValue({ calls: [call()] });
    const seen = watch(connectorCallsOptions(SESSION, PROMPT, viewer(qc)));
    await settle();
    expect(paths()).toEqual([`/api/v1/work-sessions/${SESSION}/connector-calls?promptId=${PROMPT}`]);
    expect(get.mock.calls[0]?.[1]?.schema).toBe(WorkConnectorCallsResponse);
    expect(seen.getCurrentResult().data).toEqual([call()]);
  });

  it("reads them again when they come back on screen: nothing said what changed meanwhile (07.42-17)", async () => {
    get.mockResolvedValueOnce({ calls: [call()] }).mockResolvedValue({ calls: [call({ state: "ok" })] });
    watch(connectorCallsOptions(SESSION, PROMPT, viewer(qc)));
    await settle();
    stop.pop()?.();
    const seen = watch(connectorCallsOptions(SESSION, PROMPT, viewer(qc)));
    await settle();
    expect(seen.getCurrentResult().data).toEqual([call({ state: "ok" })]);
  });

  it("away from the session's stream it asks again while a call goes on, and stops when it ended (07.42-17)", () => {
    const every = (state: string, how?: { poll: boolean }) => {
      const { refetchInterval } = connectorCallsOptions(SESSION, PROMPT, viewer(qc), how);
      const query = { state: { data: { calls: [call({ state: "ok" }), call({ state })] } } };
      return typeof refetchInterval === "function" ? refetchInterval(query as never) : refetchInterval;
    };
    expect(every("awaiting_approval", { poll: true })).toBe(4_000);
    expect(every("running", { poll: true })).toBe(4_000);
    expect(every("refused", { poll: true })).toBe(false);
    expect(every("running")).toBe(false);
  });

  it("asks nothing before somebody is signed in or without a prompt", async () => {
    watch(connectorCallsOptions(SESSION, PROMPT, null));
    watch(connectorCallsOptions(SESSION, null, viewer(qc)));
    await settle();
    expect(get).not.toHaveBeenCalled();
  });

  it("a call's event reads its session again, and the approval it names; another session's does not", async () => {
    get.mockResolvedValue({ calls: [call()] });
    watch(connectorCallsOptions(SESSION, PROMPT, viewer(qc)));
    await settle();
    qc.setQueryData(approvalKeys.detail(APPROVAL), { status: "pending" });
    get.mockClear();
    onWorkConnectorFrame(qc, SESSION, frame({ type: "connector.call", callId: CALL, state: "ok" }, OTHER));
    await settle();
    expect(get).not.toHaveBeenCalled();
    onWorkConnectorFrame(
      qc,
      SESSION,
      frame({ type: "connector.call", callId: CALL, state: "ok", approvalId: APPROVAL }),
    );
    await settle();
    expect(paths()).toHaveLength(1);
    expect(qc.getQueryState(approvalKeys.detail(APPROVAL))?.isInvalidated).toBe(true);
  });

  it("many events together are one read", async () => {
    get.mockResolvedValue({ calls: [call()] });
    watch(connectorCallsOptions(SESSION, PROMPT, viewer(qc)));
    await settle();
    get.mockClear();
    for (const state of ["running", "awaiting_approval", "running", "ok"])
      onWorkConnectorFrame(qc, SESSION, frame({ type: "connector.call", callId: CALL, state }));
    await settle();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("another person signing in never sees the previous one's labels", async () => {
    get.mockResolvedValue({ calls: [call({ accountLabel: "ana@correo.es", ownAccount: true })] });
    const mine = connectorCallsOptions(SESSION, PROMPT, viewer(qc));
    watch(mine);
    await settle();
    signIn(qc, "ben");
    const theirs = connectorCallsOptions(SESSION, PROMPT, viewer(qc));
    expect(theirs.queryKey).not.toEqual(mine.queryKey);
    expect(qc.getQueryData(theirs.queryKey)).toBeUndefined();
  });
});

describe("a session's connect card", () => {
  it("reads the card by its request id with the per-viewer schema", async () => {
    get.mockResolvedValue(readerCard);
    const seen = watch(workConnectCardOptions(CARD, viewer(qc)));
    await settle();
    expect(paths()).toEqual([`/api/v1/connect/${CARD}`]);
    expect(seen.getCurrentResult().data).toEqual(readerCard);
  });

  it("each of its events reads it again; one of another card does not", async () => {
    get.mockResolvedValue(readerCard);
    watch(workConnectCardOptions(CARD, viewer(qc)));
    await settle();
    get.mockClear();
    onWorkConnectorFrame(qc, SESSION, frame({ type: "connector.card", cardId: OTHER }));
    await settle();
    expect(get).not.toHaveBeenCalled();
    onWorkConnectorFrame(qc, SESSION, frame({ type: "connector.card", cardId: CARD }));
    await settle();
    expect(paths()).toEqual([`/api/v1/connect/${CARD}`]);
  });

  it("a card that is gone is asked for once; one refused for reading too often is asked for later", async () => {
    get.mockRejectedValue(new ApiRequestError(404, "card_not_found", "Card not found"));
    const gone = watch(workConnectCardOptions(CARD, viewer(qc)));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(gone.getCurrentResult().isError).toBe(true);

    get.mockReset();
    get.mockRejectedValueOnce(new ApiRequestError(429, "rate_limited", "Slow down"));
    get.mockResolvedValue(readerCard);
    const busy = watch(workConnectCardOptions(OTHER, viewer(qc)));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(busy.getCurrentResult().data).toEqual(readerCard);
  });

  it("an event nobody can read changes nothing", async () => {
    get.mockResolvedValue(readerCard);
    watch(workConnectCardOptions(CARD, viewer(qc)));
    await settle();
    get.mockClear();
    onWorkConnectorFrame(qc, SESSION, frame({ type: "connector.card", cardId: "../../me" }));
    onWorkConnectorFrame(qc, SESSION, frame({ type: "assistant.message", text: "connector.card" }));
    await settle();
    expect(get).not.toHaveBeenCalled();
  });
});
