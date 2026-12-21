import { startFakeModel } from "./testing-ai";
import { eventually, FakeDevice } from "./testing-device";
import { modelProxyTestEnv } from "./testing-model-proxy";
import { startSearchWorld } from "./testing-search";
import { ok, seedCanarySkills } from "./testing-skills";
import { CLAUDE_CATALOG, pairDevice } from "./testing-workzone";

/** A barrier at a dispatch boundary. The other actor can revoke access without a timing race. */
export function growthBarrier() {
  const ready = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  return {
    ready: ready.promise,
    release: proceed.resolve,
    block: () => {
      ready.resolve();
      return proceed.promise;
    },
  };
}

export type GrowthWorld = Awaited<ReturnType<typeof startGrowthWorld>>;

/** A local fake, a disposable database and the same memberships as search. Only synthetic data. */
export async function startGrowthWorld(
  opts: { env?: Record<string, string>; storage?: boolean; pool?: boolean } = {},
) {
  const fake = await startFakeModel();
  try {
    // ADR-0115: the fake Sign in with ChatGPT issuer and the model proxy's OpenAI upstream, for pool accounts.
    const pool = opts.pool
      ? modelProxyTestEnv(new URL(fake.baseUrl).port, {
          OCW_CHATGPT_API_BASE_URL: `${fake.baseUrl}/v1`,
          OCW_CHATGPT_AUTH_BASE_URL: `${fake.baseUrl}/siwc`,
        })
      : {};
    const s = await startSearchWorld({
      index: false,
      storage: opts.storage ?? false,
      env: { OCW_MODEL_PROVIDER: "mock", OCW_AI_MOCK_BASE_URL: `${fake.baseUrl}/v1`, ...pool, ...opts.env },
    });
    let time = Date.now();
    return {
      ...s,
      fake,
      now: () => new Date(time),
      setNow: (at: Date) => {
        time = at.getTime();
      },
      requests: (purpose = "") =>
        fake.requests().filter((r) => JSON.stringify(r.body).includes(`OCW_MEMORY_GROWTH_V1/${purpose}`)),
      post: async (body: string, opts: { conv?: string; fields?: Record<string, unknown> } = {}) =>
        String(
          (
            await ok(
              s.ana.request("POST", `/api/v1/conversations/${opts.conv ?? s.conv.ventas}/messages`, {
                body,
                learningInput: { kind: "typed" },
                ...opts.fields,
              }),
            )
          ).id,
        ),
      denyFolder: (pathPrefix: string) =>
        ok(
          s.sam.request("POST", "/api/v1/permission-rules", {
            scopeUnitId: s.sales,
            subjectKind: "user",
            subjectId: s.anaId,
            permission: "memory.read",
            pathPrefix,
            effect: "deny",
          }),
        ),
      stop: async () => {
        fake.reset();
        try {
          await s.stop();
        } finally {
          await fake.stop();
        }
      },
    };
  } catch (error) {
    await fake.stop();
    throw error;
  }
}

/** A real paired device, skill delivery and the version receipt used by both trigger tests.
 * No runtime, provider, project or credential from the host participates. */
export async function startGrowthDevice(s: GrowthWorld, { acknowledge = true } = {}) {
  await s.su.query("update app.org_members set role='developer' where organization_id=$1 and user_id=$2", [
    s.orgA,
    s.anaId,
  ]);
  const canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
  const paired = await pairDevice(s.stack, s.ana, "Local test device");
  const device = await FakeDevice.openPaired(s.stack.baseUrl, paired.token);
  try {
    device.send({
      type: "hello",
      protocolVersion: 1,
      device: { name: "Local test device", platform: "darwin", daemonVersion: "0.0.0-test" },
      runtimes: [
        { id: "claude-code", installed: true, version: "2.1.287", loggedIn: true },
        { id: "codex", installed: true, version: "0.160.0", loggedIn: false },
      ],
      skills: 1,
    });
    await device.next((f) => f.type === "welcome");
    device.send({
      type: "projects.sync",
      projects: [{ localId: "notes", name: "Notes", gitRemote: null, defaultBranch: "main" }],
    });
    await device.next((f) => f.type === "projects.ack");
    device.capabilities([CLAUDE_CATALOG], false);
    await eventually(
      async () =>
        (await s.su.query("select runtime_catalog from app.devices where id=$1", [paired.deviceId])).rows[0]
          ?.runtime_catalog?.length === 1,
    );
    const { id: projectId } = (
      await s.su.query("select id from app.projects where device_id=$1 and local_id='notes'", [
        paired.deviceId,
      ])
    ).rows[0];
    const sessionId = String((await ok(s.ana.request("POST", "/api/v1/work-sessions", { projectId }))).id);
    const start = await device.command("session.start", sessionId);
    const { bundleId } = start.payload.skills as { bundleId: string };
    const apply = () => device.send({ type: "session.skills.applied", sessionId, bundleId, ok: true });
    if (acknowledge) apply();
    device.ack(start.id);
    device.event(sessionId, {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: "test",
      model: "claude-opus-5-5",
      permissionMode: "default",
    });
    device.event(sessionId, { type: "session.state", status: "idle" });
    const ready = async (acked = true) =>
      eventually(async () => {
        const row = (
          await s.su.query("select status,skill_bundle_applied_id from app.work_sessions where id=$1", [
            sessionId,
          ])
        ).rows[0];
        return row.status === "idle" && row.skill_bundle_applied_id === (acked ? bundleId : null);
      });
    await ready(acknowledge);
    const prompt = (id: string) =>
      s.su.query("select * from app.work_prompts where id=$1", [id]).then((r) => r.rows[0]);
    const send = (body: string, versionId?: string) =>
      s.ana.request("POST", `/api/v1/work-sessions/${sessionId}/prompts`, {
        body,
        learningInput: {
          kind: "typed",
          ...(versionId ? { feedback: { kind: "correction", skillVersionId: versionId } } : {}),
        },
      });
    async function run(promptId: string) {
      const cmd = await device.command("prompt", sessionId);
      if (cmd.payload.promptId !== promptId) throw new Error("Unexpected prompt");
      device.ack(cmd.id);
      device.event(sessionId, { type: "prompt.started", promptId });
      await eventually(async () => (await prompt(promptId)).status === "running");
      device.event(sessionId, {
        type: "prompt.completed",
        promptId,
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      await eventually(async () => (await prompt(promptId)).status === "completed");
    }
    return {
      device,
      deviceId: paired.deviceId,
      canaries,
      sessionId,
      bundleId,
      apply,
      ready,
      prompt,
      send,
      run,
    };
  } catch (error) {
    await device.close();
    throw error;
  }
}
