import { randomUUID } from "node:crypto";
import { MeetingAccounts, MeetingRecordingPage, MeetingSource } from "@ocw/contracts";
import { startFakeModel } from "./testing-ai";
import { ok, startConnectorsStack } from "./testing-connectors";
import { seedDictationSettings } from "./testing-dictation";
import { modelProxyTestEnv } from "./testing-model-proxy";
import { syntheticReview } from "./testing-private-chat";

export const meetingsPath = "/api/v1/me/meetings";
export async function startMeetingWorld(options: { reconciliation?: string } = {}) {
  const model = await startFakeModel();
  // A platform dictation host is never eligible for connector egress. Use two independent listeners.
  const connector = await startFakeModel().catch(async (error) => {
    await model.stop();
    throw error;
  });
  const stopFakes = async () => {
    await connector.stop();
    await model.stop();
  };
  const s = await startConnectorsStack({
    env: {
      ...(options.reconciliation
        ? modelProxyTestEnv(new URL(connector.baseUrl).port, {
            OCW_EGRESS_TEST_HOSTS: "fake-mcp=127.0.0.1",
            OCW_CELL_TOKEN: options.reconciliation,
            OCW_INCOGNITO_REVIEWS: JSON.stringify([syntheticReview(model.baseUrl)]),
          })
        : {}),
      OCW_MODEL_PROVIDER: "mock",
      OCW_AI_SEND_RATE_LIMIT_PER_MINUTE: "600",
      OCW_AI_MOCK_BASE_URL: model.baseUrl + "/v1",
      OCW_WHISPER_URL: model.baseUrl,
      OCW_DICTATION_API_BASE_URL: model.baseUrl + "/v1",
      OCW_DICTATION_RATE_LIMIT_PER_MINUTE: "600",
    },
  }).catch(async (e) => {
    await stopFakes();
    throw e;
  });
  const stop = async () => {
    try {
      await s.stop();
    } finally {
      await stopFakes();
    }
  };
  try {
    const url = connector.baseUrl.replace("127.0.0.1", "fake-mcp") + "/meetings/mcp";
    const server = await ok(
      s.victor.request("POST", "/api/v1/mcp-servers", {
        name: "Meeting notebook",
        url,
        transport: "streamable-http",
        authMode: "per_member_secret",
        personalAllowed: true,
        memberHeaderName: "Authorization",
        memberHeaderPrefix: "Bearer ",
      }),
    );
    const serverId = String(server.id);
    const path = `/api/v1/connectors/${serverId}/accounts`;
    const add = async (label: string, key: string) => {
      const r = await ok(s.sam.request("POST", path, { label, secret: "fixture-" + key }));
      return String(r.account.id);
    };
    const atlas = await add("Work", "atlas");
    const summit = await add("Research", "summit");
    await seedDictationSettings(s.su, s.orgA, { engine: "self_hosted" });
    const viewer = { organizationId: s.orgA, userId: s.samId };
    const core = s.stack.built.core;
    const setDefault = async (id: string) => ok(s.sam.request("PATCH", path + "/" + id, { isDefault: true }));
    const reconnect = async (id: string) =>
      ok(s.sam.request("POST", path + "/" + id + "/reconnect", { secret: "fixture-summit" }));
    const control = async (changes?: Record<string, unknown>) => {
      const res = await fetch(
        connector.baseUrl + "/__fake/meetings",
        changes ? { method: "POST", body: JSON.stringify({ account: "atlas", ...changes }) } : {},
      );
      if (!res.ok) throw new Error("Synthetic fixture rejected command");
      const { calls } = (await res.json()) as {
        calls: { account: string; method: string; id: string; count: number }[];
      };
      const { transcriptions, inferences } = (await (
        await fetch(model.baseUrl + "/__fake/meetings")
      ).json()) as { transcriptions: number; inferences: number };
      return { calls, transcriptions, inferences };
    };
    const count = async () => (await control()).calls.reduce((n, v) => n + v.count, 0);
    const invoke = (method: "GET" | "DELETE" | "POST" | "PATCH", tail: string, input?: unknown) =>
      s.sam.request(method, meetingsPath + tail, input);
    const source = async (key = atlas) => {
      const { accounts } = MeetingAccounts.parse(await ok(invoke("GET", "/sources")));
      const entry = accounts.find((a) => a.account === "account:" + key);
      if (!entry) throw new Error("No matching test source");
      return MeetingSource.parse({ serverId, account: entry.account, version: entry.version });
    };
    const meetingModel = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;
    const recordingRequest = async () => {
      const binding = await source();
      const list = MeetingRecordingPage.parse(await ok(invoke("POST", "/recordings", binding)));
      const item = list.items[0]!;
      return {
        source: "recording",
        requestId: randomUUID(),
        model: meetingModel,
        recording: { ...binding, id: item.id, revision: item.revision },
      } as const;
    };
    return {
      ...s,
      model,
      core,
      viewer,
      meetingModel,
      recordingRequest,
      serverId,
      path,
      atlas,
      summit,
      source,
      control,
      count,
      setDefault,
      reconnect,
      invoke,
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}
export type MeetingWorld = Awaited<ReturnType<typeof startMeetingWorld>>;
