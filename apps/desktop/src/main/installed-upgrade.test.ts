import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const source = new URL("../../scripts/installed-upgrade.mjs", import.meta.url);
const profile = new URL("../../e2e/support/installed-profile.ts", import.meta.url);
const denied = "Installed upgrade unavailable";
async function upgrade() {
  return (await import(source.href)) as {
    checkUpgrade: (observations: unknown) => unknown;
    observeUpgrade: (runner?: unknown) => Promise<unknown>;
    requireUpgrade: (result: unknown, expected: unknown) => void;
    dryUpgrade: () => Record<string, unknown>;
  };
}

async function sample(platform = "linux", change = true) {
  const { upgradeFixture } = await import(profile.href);
  return upgradeFixture(platform, change);
}

it("cannot count checking or downloading when the installed files are unchanged", async () => {
  const unchanged = await sample("linux", false);
  expect(unchanged.before.archive).toEqual(unchanged.after.archive);
  await expect(upgrade().then(({ checkUpgrade }) => checkUpgrade(unchanged))).rejects.toThrow(denied);
});

it.each(["darwin", "win32", "linux"])(
  "checks the final image and retained profile on %s without issuing installation proof",
  async (platform) => {
    const { checkUpgrade, requireUpgrade } = await upgrade();
    const observations = await sample(platform);
    expect(observations.before.archive).not.toBe(observations.after.archive);
    expect(checkUpgrade(observations)).toBeUndefined();
    expect(() => requireUpgrade(observations, observations.inputs)).toThrow(denied);
  },
);

it("requires exact reviewed inputs, installed package identity and a newer stable release", async () => {
  const { checkUpgrade } = await upgrade();
  const trace = await sample();
  for (const key of ["revision", "version", "publisher", "feed", "archive", "executable", "payload"]) {
    const other = key === "version" ? "3.0.0" : "7".repeat(64);
    for (const stage of ["before", "after"]) {
      expect(() => checkUpgrade({ ...trace, [stage]: { ...trace[stage], [key]: other } })).toThrow(denied);
    }
  }
  for (const version of ["1.0.0", "0.9.999", "2.0.0-rc.1", "03.0.0"]) {
    const changed = structuredClone(trace);
    changed.inputs.successor.version = version;
    changed.after.version = version;
    expect(() => checkUpgrade(changed)).toThrow(denied);
  }
  for (const key of ["feed", "revision", "archive", "payload"]) {
    const changed = structuredClone(trace);
    changed.inputs.successor[key] = changed.inputs.predecessor[key];
    changed.after[key] = changed.before[key];
    expect(() => checkUpgrade(changed)).toThrow(denied);
  }
  for (const changes of [
    { platform: "darwin" },
    { arch: "arm64" },
    { format: "deb" },
    { format: "readonly" },
  ]) {
    expect(() => checkUpgrade({ ...trace, inputs: { ...trace.inputs, ...changes } })).toThrow(denied);
  }
});

it("joins the native observations and API outcomes to exactly one restarted owner", async () => {
  const { checkUpgrade } = await upgrade();
  const trace = await sample();
  for (const change of [
    { daemons: 2 },
    { writers: 2 },
    { queued: 1 },
    { completed: 0 },
    { completed: 2 },
    { documents: 0 },
    { remote: 1 },
    { shortcut: false },
    { tray: false },
    { keyring: false },
    { process: trace.before.process },
    { owner: trace.before.owner },
    { owner: trace.after.process },
    { owner: trace.before.process },
    { process: trace.before.owner },
    { installation: "f".repeat(64) },
    { osAccount: "f".repeat(64) },
    { format: "deb" },
    { challenge: trace.before.challenge },
    { cursor: trace.before.cursor },
    { inspection: true },
    { injected: true },
    { entry: "test" },
    { launch: "playwright" },
    { runAsNode: true },
    { inspectArgs: true },
    { nodeOptions: true },
    { enrolled: false },
    { registerNew: true },
    { account: "f".repeat(64) },
    { project: "f".repeat(64) },
    { registration: "f".repeat(64) },
    { device: "f".repeat(64) },
    { session: "f".repeat(64) },
    { intent: "f".repeat(64) },
    { journey: "f".repeat(64) },
    { platform: "darwin" },
    { arch: "arm64" },
    { signed: false },
  ]) {
    expect(() => checkUpgrade({ ...trace, after: { ...trace.after, ...change } })).toThrow(denied);
  }
  for (const change of [{ signed: false }, { queued: 0 }, { completed: 1 }, { entry: "instrumented" }]) {
    expect(() => checkUpgrade({ ...trace, before: { ...trace.before, ...change } })).toThrow(denied);
  }
});

it("requires an observed canonical served release, held quit and installed restart in order", async () => {
  const { checkUpgrade } = await upgrade();
  const trace = await sample();
  const { event } = trace;
  for (const change of [
    { feed: trace.before.feed },
    { payload: trace.before.payload },
    { revision: trace.before.revision },
    { origin: "loopback" },
    { draft: true },
    { delivered: false },
    { owner: trace.after.owner },
    { process: trace.after.process },
    { cursor: trace.after.cursor },
    { hold: "busy" },
    { running: 1 },
    { journey: trace.before.interval },
    { elapsedMs: 3_600_001 },
    { steps: event.steps.slice(0, 2) },
    { steps: [...event.steps].reverse() },
  ]) {
    expect(() => checkUpgrade({ ...trace, event: { ...event, ...change } })).toThrow(denied);
  }
  expect(() => checkUpgrade({ ...trace, event: undefined })).toThrow(denied);
});

it("tracks the disposable OS account and install location across the process replacement", async () => {
  const trace = await sample("win32");
  for (const key of ["installation", "osAccount", "format"]) {
    expect(trace.before[key]).toBeDefined();
    expect(trace.after[key]).toEqual(trace.before[key]);
  }
  expect(trace.after.format).toBe("nsis-user");
});

it("keeps the protected observer closed without approved trust and independent providers", async () => {
  const { observeUpgrade, requireUpgrade, dryUpgrade } = await upgrade();
  const launch = vi.fn();
  await expect(observeUpgrade()).rejects.toThrow(denied);
  await expect(observeUpgrade({ launch, inspect: vi.fn(), qualify: true })).rejects.toThrow(denied);
  expect(launch).not.toHaveBeenCalled();
  const receipt = dryUpgrade();
  expect(receipt).toEqual({ kind: "synthetic", scenario: "installed-upgrade", transitions: 3, installed: 0 });
  for (const record of [receipt, { ...receipt, kind: "signed-installed", installed: 1 }, {}, null]) {
    expect(() => requireUpgrade(record, {})).toThrow(denied);
  }
});

function command(...args: string[]) {
  return spawnSync(process.execPath, [fileURLToPath(source), ...args], {
    encoding: "utf8",
    timeout: 15000,
    env: { SystemRoot: process.env.SystemRoot },
  });
}

it("uses only disposable files by default, with bounded dry output", () => {
  for (const args of [[], ["--dry-run"]]) {
    const result = command(...args);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      kind: "synthetic",
      scenario: "installed-upgrade",
      transitions: 3,
      installed: 0,
    });
  }
});

it("refuses unconfigured native execution and any additional inputs without printing them", () => {
  for (const args of [
    ["--protected-native"],
    ["--protected-native", "private-fixture"],
    ["--feed", "private-fixture"],
  ]) {
    const result = command(...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe(denied);
  }
});

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type SourceRequest = {
  transition: object;
  source: "native" | "api";
  journey: string;
  step: string;
  run: string;
  challenge: string;
};
function observerIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    respond(request: SourceRequest, value: object) {
      const message = Buffer.from(`ocw/desktop-observation/v1\0${JSON.stringify({ request, value })}`);
      return { value, signature: sign(null, message, privateKey).toString("base64url") };
    },
  };
}

async function scopedRunner(platform: string, fault = "") {
  const { releaseMethods } = await import(new URL("../../scripts/release-roles.mjs", import.meta.url).href);
  const { reviewedInputs } = await import(source.href);
  const inputs = reviewedInputs((await sample(platform)).inputs);
  const { arch, successor, format } = inputs;
  const binding = {
    tag: `v${successor.version}`,
    revision: successor.revision,
    workflow: "2".repeat(40),
    run: "1",
    attempt: "1",
    platform,
    arch,
    releaseId: "5",
  };
  const transition = { ...binding, inputs: digest(JSON.stringify(inputs)) };
  const native = observerIdentity();
  const api = observerIdentity();
  const replies: SourceRequest[] = [];
  const response = (request: SourceRequest) => {
    replies.push(request);
    const { run, source, step } = request;
    const episode = digest(`episode${run}`);
    const result = { run, episode };
    const value =
      step === "continuity" ? result : source === "native" ? { window: result } : { outcome: result };
    const signer = source === "native" || fault === "same signer" ? native : api;
    const previous = replies[0]!;
    if (fault === "swapped" && source === "api")
      return signer.respond({ ...request, challenge: previous.challenge }, value);
    if (fault === "target")
      return signer.respond({ ...request, transition: { ...transition, platform: "other" } }, value);
    if (fault === "source") return signer.respond({ ...request, source: "api" }, value);
    if (fault === "journey") return signer.respond({ ...request, journey: digest("previous") }, value);
    if (fault === "replayed" && source === "api") return signer.respond(previous, value);
    const signed = signer.respond(request, value);
    if (fault === "modified") result.episode = digest("tampered");
    return signed;
  };
  const local = {
    reviewedSources: async () => ({ inputs, references: { predecessor: "prior", successor: "next" } }),
    disposableAccount: vi.fn(async ({ journey }: { journey: string }) => ({
      journey,
      platform,
      arch,
      native: true,
      fresh: true,
      disposable: true,
      account: digest(`account${journey}`),
      instance: digest(fault === "machine" ? "machine" : `machine${journey}`),
      installation: digest(`install${journey}`),
    })),
    launch: vi.fn(),
    pairSyntheticProfile: vi.fn(),
    queueIntent: vi.fn(),
    accessibility: vi.fn(),
    native: response,
    api: response,
  };
  const peer = {
    publicKey: observerIdentity().publicKey,
    observers: { native, api },
    isolatedRunner: async () => local,
  };
  const expected = {
    inputs: {
      revision: successor.revision,
      source: digest("source"),
      fixtures: digest("fixtures"),
      tools: digest("tools"),
      policy: digest("policy"),
    },
    targets: [
      {
        kind: "signed-installed",
        target: `${platform}-${arch}`,
        authorization: digest("approval"),
        binaries: {
          archive: successor.archive,
          executable: successor.executable,
          daemon: digest("daemon"),
          checkout: digest("checkout"),
          control: digest("control"),
        },
      },
    ],
  };
  const call = vi.fn(async (operation: string) =>
    operation === "desktop.runner.continuity" ? expected : true,
  );
  const client = releaseMethods({ role: "installed", binding }, call, vi.fn(), {
    transitions: [transition],
    peer,
  });
  const runner = await client.isolatedRunner(transition);
  await runner.reviewedSources();
  const begin = async (id: string, purpose = "signed-to-signed") => {
    const journey = digest(id);
    await runner.disposableAccount({ journey, platform, arch, format, purpose });
    await runner.launch({ journey, method: "os" });
    await runner.pairSyntheticProfile({ journey });
    await runner.queueIntent({ journey, count: 1 });
    return { journey, challenge: digest(`run${id}`), step: "before" };
  };
  const finish = async (id: string, reason?: string) => {
    const before = await begin(id, reason);
    const { journey } = before;
    const pair = async (request: object) => {
      const native = await runner.native(request);
      const api = await runner.api(request);
      expect(native.window).toEqual(api.outcome);
    };
    await pair(before);
    if (reason) {
      await runner.accessibility({
        journey,
        action: "recover-and-reopen",
        reason,
        challenge: digest(`fault${id}`),
      });
      await pair({ journey, step: "recovery", challenge: digest(`recovery${id}`) });
    }
    await runner.accessibility({ journey, action: "check-and-restart", challenge: digest(`restart${id}`) });
    await pair({ journey, step: "after", challenge: digest(`after${id}`) });
  };
  return { runner, begin, finish, replies, transition, local, expected };
}

it.each(["darwin", "win32", "linux"])(
  "authenticates two %s observation sources for one episode with separate nonces",
  async (platform) => {
    const { runner, begin, replies, transition } = await scopedRunner(platform);
    const input = await begin("first");
    const native = await runner.native(input);
    const api = await runner.api(input);
    expect(native.window).toEqual(api.outcome);
    expect(replies.map((row) => row.source)).toEqual(["native", "api"]);
    for (const request of replies) {
      expect(request).toMatchObject({
        transition,
        journey: input.journey,
        step: input.step,
        run: input.challenge,
      });
      expect(request.challenge).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(new Set([input.challenge, ...replies.map((row) => row.challenge)])).toHaveLength(3);
    await expect(runner.native(input)).rejects.toThrow();
    await expect(runner.api(input)).rejects.toThrow();
    expect(replies).toHaveLength(2);
  },
);

it.each(["swapped", "replayed", "target", "source", "modified", "journey", "same signer"])(
  "rejects %s signed responses before accepting the episode",
  async (fault) => {
    const { runner, begin } = await scopedRunner("linux", fault);
    const input = await begin("one");
    await expect(
      (async () => {
        await runner.native(input);
        await runner.api(input);
      })(),
    ).rejects.toThrow();
  },
);

it("retires the runner after a second launch or a repeated account", async () => {
  const first = await scopedRunner("win32");
  const input = await first.begin("first");
  await expect(first.runner.launch({ journey: input.journey, method: "os" })).rejects.toThrow();
  await expect(first.runner.native(input)).rejects.toThrow();
  const another = await scopedRunner("linux", "machine");
  await another.finish("first");
  await expect(another.begin("next", "swap")).rejects.toThrow();
  expect(another.local.disposableAccount).toHaveBeenCalledTimes(2);
});

it("refuses reattachment with an upgrade but no recovery", async () => {
  const { runner, finish, local } = await scopedRunner("darwin");
  await finish("one");
  await expect(runner.beginContinuity()).rejects.toThrow();
  expect(local.disposableAccount).toHaveBeenCalledOnce();
});

const recoveries = ["interrupted", "publisher", "busy", "unwritable", "swap", "restart"];
async function completeJourneys(platform: string) {
  const simulation = await scopedRunner(platform);
  await simulation.finish("upgrade");
  for (const reason of recoveries) {
    await simulation.runner.reviewedSources();
    await simulation.finish(reason, reason);
  }
  return simulation;
}

it.each(["darwin", "win32", "linux"])(
  "uses a separate eighth %s journey without minting live evidence",
  async (platform) => {
    const { runner, expected, local, replies } = await completeJourneys(platform);
    expect(await runner.beginContinuity()).toEqual(expected);
    const run = digest("continuity");
    await runner.launch(run);
    await runner.accessibility(run);
    const desktop = await runner.native(run);
    const api = await runner.api(run);
    expect(desktop).toEqual(api);
    expect(local.launch).toHaveBeenLastCalledWith({ method: "os", run, journey: expect.any(String) });
    expect(local.accessibility).toHaveBeenLastCalledWith({
      action: "reattach",
      run,
      journey: expect.any(String),
    });
    expect(local.disposableAccount).toHaveBeenCalledTimes(8);
    expect(new Set(replies.map((request) => request.journey)).size).toBe(8);
    expect(replies).toHaveLength(42);
    expect(new Set(replies.map((request) => request.challenge)).size).toBe(42);
    expect(replies.slice(-2).map((item) => item.step)).toEqual(["continuity", "continuity"]);
    expect(replies.some((item) => item.step === "physical-wake")).toBe(false);
    await expect(runner.beginContinuity()).rejects.toThrow();
  },
);

it.each(["target", "executable", "archive", "revision"])(
  "checks the approved %s before the continuity journey",
  async (field) => {
    const { runner, expected, local } = await completeJourneys("linux");
    const approved = expected.targets[0]!;
    if (field === "target") approved.target = "darwin-arm64";
    if (field === "executable") approved.binaries.executable = digest("another");
    if (field === "archive") approved.binaries.archive = digest("another");
    if (field === "revision") expected.inputs.revision = "e".repeat(40);
    await expect(runner.beginContinuity()).rejects.toThrow();
    expect(local.disposableAccount).toHaveBeenCalledTimes(7);
  },
);
