// The per-role allowlist is intentionally separate from transport and keys.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { releaseLayout } from "../src/main/release-proof.ts";

export const repository = "VictorMinemu/open-collaborative-ai-workspace";
export const hash = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.string().regex(/^[0-9a-f]{40}$/);
export const counter = z.string().regex(/^[1-9]\d{0,19}$/);
export const invocation = z.strictObject({
  tag: z.string().regex(/^v(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/),
  revision,
  workflow: revision,
  run: counter,
  attempt: counter,
});
export const coordinate = invocation.extend({
  platform: z.enum(["darwin", "win32", "linux"]),
  arch: z.enum(["arm64", "x64"]),
});
const asset = z.strictObject({
  name: z.string().min(1).max(128),
  size: z
    .int()
    .positive()
    .max(8 * 1024 ** 3),
  sha512: z
    .string()
    .length(88)
    .refine((text) => {
      const bytes = Buffer.from(text, "base64");
      return bytes.length === 64 && bytes.toString("base64") === text;
    }),
});
export const inventory = coordinate.extend({
  files: z.array(asset).min(4).max(6),
  archive: hash,
  executable: hash,
  publisher: hash,
});
export const denied = () => new Error("Desktop release refused");
export class MissingInput extends Error {
  constructor() {
    super("Desktop release inputs unavailable");
  }
}
export function check(value) {
  if (!value) throw denied();
}
export function required(value) {
  if (!value) throw new MissingInput();
  return value;
}

export function receiptKey(peer) {
  const der = Buffer.from(peer.publicKey, "base64url");
  check(der.length === 44 && der.toString("base64url") === peer.publicKey);
  const key = createPublicKey({ key: der, type: "spki", format: "der" });
  check(key.asymmetricKeyType === "ed25519" && key.export({ type: "spki", format: "der" }).equals(der));
  return key;
}

export function selectReviewedPeer(peers, role) {
  const matches = peers.filter((entry) => entry.role === role);
  required(matches.length);
  check(matches.length === 1);
  return matches[0];
}

export const workZone = "work-zone-signed-acceptance";
const installed = coordinate.extend({ releaseId: counter });
const transition = installed.extend({ inputs: hash });
const roles = {
  signer: { job: "seal", environment: "desktop-release-signing", schema: coordinate },
  store: { job: "seal", environment: "desktop-release-signing", schema: coordinate },
  receive: { job: "publish", environment: "desktop-release-publication", schema: invocation },
  installed: { job: "installed", environment: "desktop-installed-observation", schema: installed },
  review: {
    job: "qualification",
    environment: "desktop-release-review",
    schema: invocation.extend({ releaseId: counter }),
  },
  [workZone]: { job: workZone, environment: workZone, schema: installed },
};

export function releasePrincipal(role, value, current) {
  check(typeof role === "string" && Object.hasOwn(roles, role));
  const { job, environment, schema } = roles[role];
  const binding = Object.freeze(schema.parse(value));
  check(isDeepStrictEqual(current, binding));
  const ref = process.env.GITHUB_REF;
  const workflow = `${repository}/.github/workflows/release.yml@${ref}`;
  check(process.env.GITHUB_JOB === job && process.env.GITHUB_WORKFLOW_REF === workflow);
  if (role === workZone) {
    const env = process.env;
    check(
      env.GITHUB_EVENT_NAME === "push" &&
        env.GITHUB_REF_TYPE === "tag" &&
        env.OCW_WORK_ZONE_SIGNED_ACCEPTANCE === "1" &&
        env.AVAILABLE === "true" &&
        env.INSTALLED === "success" &&
        env.QUALIFIED === "success",
    );
    check(
      !Object.keys(env).some((name) =>
        /^(?:OCW_(?:ART_|INSTALLED_|RELEASE_BUILD|SIGN|PUBLISH)|CSC_|WIN_CSC_|APPLE_|GH_TOKEN$|GITHUB_TOKEN$|NODE_OPTIONS$|NODE_EXTRA_CA_CERTS$)/iu.test(
          name,
        ),
      ),
    );
  }
  return Object.freeze({ repository, workflow, ref, role, job, environment, binding });
}

const time = z.int().positive();
export const policy = z.strictObject({ keyId: hash, issuedAt: time, expiresAt: time });
export const signature = z
  .string()
  .length(86)
  .refine((s) => Buffer.from(s, "base64url").toString("base64url") === s);
const signing = z.strictObject({
  purpose: z.enum(["ocw/desktop-release/v1", "ocw/desktop-linux-package/v1"]),
  keyId: hash,
  digest: signature,
});

function signer(binding, call) {
  let selected;
  const used = new Set();
  return {
    async manifestPolicy(target) {
      check(isDeepStrictEqual(target, binding));
      const result = policy.parse(await call("manifestPolicy"));
      check(result.issuedAt <= Date.now() && Date.now() < result.expiresAt);
      check(!selected || isDeepStrictEqual(selected, result));
      selected = Object.freeze(result);
      return selected;
    },
    async signDigest(target, input) {
      check(isDeepStrictEqual(target, binding));
      const request = signing.parse(input);
      check(selected && selected.keyId === request.keyId && Date.now() < selected.expiresAt);
      check(!used.has(request.digest));
      if (!used.size) check(request.purpose === "ocw/desktop-release/v1");
      else
        check(
          binding.platform === "linux" && used.size < 3 && request.purpose === "ocw/desktop-linux-package/v1",
        );
      used.add(request.digest);
      const result = signature.parse(await call("signDigest", request));
      check(Date.now() < selected.expiresAt);
      return result;
    },
  };
}

function allowedTarget(binding, value) {
  const target = coordinate.parse(value);
  for (const key of Object.keys(target)) if (Object.hasOwn(binding, key)) check(target[key] === binding[key]);
  check(releaseLayout(target.tag.slice(1), target.platform).arch === target.arch);
  return target;
}

export function releaseMethods({ role, binding }, call, transfer, authority) {
  if (role === "signer") return signer(binding, call);
  if (role === "store") {
    let attempted = false;
    return {
      async store(target, directory, review) {
        check(!attempted && isDeepStrictEqual(target, binding));
        attempted = true;
        return transfer(binding, directory, inventory.parse(review));
      },
    };
  }
  if (role !== "receive") return observationMethods(role, binding, call, transfer, authority);
  return {
    async immutablePublication(request) {
      check(isDeepStrictEqual(request, binding));
      return (await call("immutablePublication")) === true;
    },
    async receive(target, directory) {
      const permitted = allowedTarget(binding, target);
      check((await call("immutablePublication")) === true);
      return transfer(permitted, directory);
    },
  };
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const observationsSchema = z
  .strictObject({
    upgrade: hash,
    recovery: hash,
    continuity: hash,
  })
  .refine((value) => new Set(Object.values(value)).size === 3);

function observationRecord(row, observations) {
  return Object.freeze({ ...row, evidence: digest({ transition: row, observations }) });
}
const receipt = z.strictObject({
  observations: observationsSchema,
  namespace: z.literal("desktop"),
  reviewed: z.boolean(),
  record: transition.extend({ evidence: hash }),
});

function observationMethods(role, binding, call, transfer, authority) {
  const { releaseId } = binding;
  const targets = new Map();
  for (const value of authority.transitions) {
    const row = Object.freeze(transition.parse(value));
    const { inputs, releaseId: id, ...target } = row;
    check(id === releaseId && !targets.has(row.platform));
    allowedTarget(binding, target);
    targets.set(row.platform, row);
  }
  check(targets.size === (role === "review" ? 3 : 1));
  const approved = (value) => {
    const row = targets.get(value.platform);
    check(row && isDeepStrictEqual(row, value));
    return row;
  };
  const canonical = async (target, id) => {
    check(id === releaseId);
    return call("canonical", { ...allowedTarget(binding, target), releaseId });
  };
  const seen = new Set();
  const read = async (value) => {
    const row = approved(value);
    const reviewed = role === workZone;
    const result = receipt.parse(await call(reviewed ? "desktop.reviewed" : "desktop.read", row));
    check(!reviewed || result.reviewed);
    check(isDeepStrictEqual(result.record, observationRecord(row, result.observations)));
    if (!reviewed) {
      for (const id of Object.values(result.observations)) {
        check(!seen.has(id));
        seen.add(id);
      }
    }
    return Object.freeze(result.record);
  };
  if (role === workZone) return workZoneMethods(binding, call, authority, canonical, read);
  const common = {
    canonical,
    async receive(target, directory) {
      return transfer(allowedTarget(binding, target), directory);
    },
    async signedPredecessor(target, id) {
      check(id === releaseId);
      return call("signedPredecessor", { ...allowedTarget(binding, target), releaseId });
    },
  };
  if (role === "review") return { ...common, authenticatedRecord: read };
  check(role === "installed");
  let started = false;
  let running = false;
  let runner;
  return {
    ...common,
    async isolatedRunner(value) {
      const row = approved(value);
      check(!started);
      started = true;
      check((await call("desktop.runner", row)) === true);
      const { publicKey, observers } = authority.peer;
      const approvedKeys = {
        publicKey,
        observers: {
          native: { publicKey: observers?.native?.publicKey },
          api: { publicKey: observers?.api?.publicKey },
        },
      };
      const local = await authority.peer.isolatedRunner(row);
      check(local);
      running = true;
      runner = installedRunner(local, row, call, () => running, approvedKeys);
      return runner;
    },
    async record(value, observed) {
      const row = approved(value);
      check(running);
      running = false;
      const observations = observationsSchema.parse(
        await authority.checks.requireDesktopObservation(observed, row, runner),
      );
      const record = observationRecord(row, observations);
      const payload = Object.freeze({ ...record, observations: Object.freeze(observations) });
      check(isDeepStrictEqual(await call("desktop.record", payload), payload));
      return record;
    },
  };
}

// Only local adapter calls handle machine paths. The peer authorizes each
// operation for the same immutable transition before the adapter runs.
const journey = z.strictObject({ journey: hash });
const fault = z.enum(["interrupted", "publisher", "busy", "unwritable", "swap", "restart"]);
const sample = journey.extend({ step: z.enum(["before", "after", "recovery"]), challenge: hash });
const actions = {
  launch: journey.extend({ method: z.literal("os") }),
  pairSyntheticProfile: journey,
  queueIntent: journey.extend({ count: z.literal(1) }),
  accessibility: z.union([
    journey.extend({ challenge: hash, action: z.literal("check-and-restart") }),
    journey.extend({ challenge: hash, action: z.literal("recover-and-reopen"), reason: fault }),
  ]),
  native: sample,
  api: sample,
};
const sampleReply = z.strictObject({ value: z.unknown(), signature });
const nonce = () => randomBytes(32).toString("hex");
const account = z.strictObject({
  journey: hash,
  platform: coordinate.shape.platform,
  arch: coordinate.shape.arch,
  native: z.literal(true),
  fresh: z.literal(true),
  disposable: z.literal(true),
  account: hash,
  instance: hash,
  installation: hash,
});

// Native and API observers hold separate keys. One shared run identifies the
// sample pair. Each source signs its own unpredictable, single-use challenge
// and its entire response for that transition. Only digests leave the host.
function authenticatedSample(peer, request, response) {
  const { native, api } = peer.observers;
  check(
    native.publicKey &&
      api.publicKey &&
      new Set([peer.publicKey, native.publicKey, api.publicKey]).size === 3,
  );
  const key = receiptKey(request.source === "native" ? native : api);
  const parsed = sampleReply.parse(structuredClone(response));
  const { value } = parsed;
  const bytes = Buffer.from(`ocw/desktop-observation/v1\0${JSON.stringify({ request, value })}`);
  check(bytes.length <= 64 * 1024 && verify(null, bytes, key, Buffer.from(parsed.signature, "base64url")));
  return value;
}

function installedRunner(local, row, call, running, peer) {
  const purposes = new Set();
  const journeys = new Set();
  const accounts = new Set();
  const machines = new Set();
  const installations = new Set();
  const locations = new Set();
  const runs = new Set();
  let sources;
  let current;
  let failed = false;
  const active = () => check(!failed && running());
  const request = async (name, ...args) => {
    active();
    check((await call(`desktop.runner.${name}`, row)) === true);
    active();
    const value = await local[name](...args);
    active();
    return value;
  };
  const open = async (value) => {
    const { journey: id, purpose } = value;
    const continuity = purpose === "desktop-continuity";
    check(sources && !current?.steps.length && !journeys.has(hash.parse(id)) && !purposes.has(purpose));
    const expected = {
      journey: id,
      purpose,
      platform: row.platform,
      arch: row.arch,
      format: sources.inputs.format,
    };
    check(isDeepStrictEqual(expected, value));
    journeys.add(id);
    purposes.add(purpose);
    const host = account.parse(await request("disposableAccount", Object.freeze(expected)));
    check(host.journey === id && host.platform === row.platform && host.arch === row.arch);
    const { claimAccount } = await import("./installed-upgrade.mjs");
    claimAccount(accounts, machines, host);
    check(!installations.has(host.installation));
    installations.add(host.installation);
    current = {
      id,
      purpose,
      continuity,
      steps: continuity
        ? ["launch", "accessibility", "native:continuity", "api:continuity"]
        : [
            "launch",
            "pairSyntheticProfile",
            "queueIntent",
            "native:before",
            "api:before",
            ...(purpose === "signed-to-signed"
              ? []
              : ["recover-and-reopen", "native:recovery", "api:recovery"]),
            "check-and-restart",
            "native:after",
            "api:after",
          ],
    };
    return host;
  };
  const collect = async (source, { journey, step, challenge: run }) => {
    if (source === "native") {
      check(!runs.has(run));
      runs.add(run);
      current.run = run;
    } else check(run === current.run);
    const input = Object.freeze({ transition: row, source, journey, step, run, challenge: nonce() });
    const value = authenticatedSample(peer, input, await request(source, input));
    const result = step === "continuity" ? value : source === "native" ? value.window : value.outcome;
    check(result.run === run);
    if (source === "native") current.episode = hash.parse(result.episode);
    else check(result.episode === current.episode);
    return value;
  };
  const methods = {
    async reviewedSources() {
      check(!current?.steps.length && !current?.continuity);
      const source = structuredClone(await request("reviewedSources"));
      const { reviewedInputs } = await import("./installed-upgrade.mjs");
      const inputs = reviewedInputs(source.inputs);
      check(digest(inputs) === row.inputs && inputs.platform === row.platform && inputs.arch === row.arch);
      check(inputs.successor.revision === row.revision && `v${inputs.successor.version}` === row.tag);
      check(!sources || isDeepStrictEqual(sources, source));
      sources ??= structuredClone(source);
      for (const stage of ["predecessor", "successor"]) locations.add(source.references[stage]);
      return source;
    },
    async disposableAccount(value) {
      check(journeys.size < 7);
      check(!journeys.size ? value.purpose === "signed-to-signed" : fault.safeParse(value.purpose).success);
      return open(value);
    },
    async beginContinuity() {
      check(journeys.size === 7 && !current.steps.length);
      const expected = await call("desktop.runner.continuity", row);
      active();
      const [target] = expected.targets;
      check(expected.targets.length === 1 && expected.inputs.revision === row.revision);
      check(target.kind === "signed-installed" && target.target === `${row.platform}-${row.arch}`);
      const { successor } = sources.inputs;
      check(
        target.binaries.executable === successor.executable && target.binaries.archive === successor.archive,
      );
      await open({
        journey: nonce(),
        purpose: "desktop-continuity",
        platform: row.platform,
        arch: row.arch,
        format: sources.inputs.format,
      });
      return expected;
    },
    async installedResources(id) {
      check(current && (current.continuity ? id === undefined : current.id === id));
      const path = await request("installedResources", current.id);
      if (current.continuity) {
        if (!current.path) {
          check(!locations.has(path));
          const { pinObservationInputs } = await import("./native-observer.mjs");
          current.unchanged = pinObservationInputs(sources.artifacts, [path]);
          current.path = path;
        }
        check(current.path === path);
        current.unchanged();
      }
      locations.add(path);
      return path;
    },
    async verifyPublisher(resources, executable, publisher) {
      check(sources && locations.has(resources));
      const { predecessor, successor } = sources.inputs;
      const continuity = current?.continuity;
      if (continuity) {
        check(resources === current.path && publisher === undefined);
        publisher = successor.publisher;
      }
      check(
        (continuity ? [successor] : [predecessor, successor]).some(
          (stage) => stage.executable === executable && stage.publisher === publisher,
        ),
      );
      return request("verifyPublisher", resources, executable, publisher);
    },
  };
  for (const [name, schema] of Object.entries(actions)) {
    methods[name] = async (value) => {
      check(current?.steps.length);
      const read = name === "native" || name === "api";
      if (current.continuity) {
        const run = hash.parse(value);
        if (name === "launch") current.launch = run;
        check(current.launch === run);
        check(current.steps.shift() === (read ? `${name}:continuity` : name));
        const journey = current.id;
        if (read) return collect(name, { journey, step: "continuity", challenge: run });
        return request(
          name,
          Object.freeze(
            name === "launch" ? { journey, run, method: "os" } : { journey, run, action: "reattach" },
          ),
        );
      }
      const parsed = schema.parse(value);
      check(parsed.journey === current.id);
      const step = read ? `${name}:${parsed.step}` : (parsed.action ?? name);
      check(current.steps.shift() === step && (!parsed.reason || parsed.reason === current.purpose));
      if (read) return collect(name, parsed);
      if (parsed.challenge) {
        check(!runs.has(parsed.challenge));
        runs.add(parsed.challenge);
      }
      return request(name, Object.freeze(parsed));
    };
  }
  // Reject concurrent operations and retire the entire attempt on an
  // uncertain result. Replaying a failed observation cannot complete a job.
  let pending = false;
  return Object.freeze(
    Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [
        name,
        async (...args) => {
          try {
            active();
            check(!pending);
            pending = true;
            const value = await method(...args);
            active();
            return value;
          } catch {
            failed = true;
            throw denied();
          } finally {
            pending = false;
          }
        },
      ]),
    ),
  );
}

const report = z.strictObject({
  issuedAt: time,
  expiresAt: time,
  evidence: hash,
  job: z.literal(workZone),
  release: invocation.extend({ releaseId: counter, source: hash }),
  platform: coordinate.shape.platform,
  arch: coordinate.shape.arch,
  installation: hash,
  stack: hash,
  setup: z.literal(1),
  cleanup: z.literal(1),
  complete: z.literal(1),
  rebuilt: z.literal(0),
  skipped: z.literal(0),
  unexpected: z.literal(0),
  flaky: z.literal(0),
  journeys: z.array(z.unknown()).length(4),
});

function workZoneMethods(binding, call, { peer, validate, checks }, canonical, read) {
  const { platform, arch, releaseId, ...run } = binding;
  const target = { ...run, platform, arch };
  let reviewed;
  let started = false;
  let issued;
  const same = (value) => check(isDeepStrictEqual(binding, value));
  return {
    canonical,
    async signedPredecessor(value) {
      same(value);
      return call("signedPredecessor", binding);
    },
    async authenticatedRecord(value) {
      const result = await read(value);
      check(!reviewed || isDeepStrictEqual(reviewed, result));
      reviewed = result;
      return result;
    },
    async withInstallation(value, callback) {
      same(value);
      check(!started && typeof callback === "function");
      started = true;
      check((await call("work-zone.installation")) === true);
      let visits = 0;
      let completed;
      const result = await peer.withInstallation(binding, async (local) => {
        check(++visits === 1);
        validate();
        const { resources, directory, dist } = local;
        const review = inventory.parse(local.review);
        await checks.verifyHandoff(target, directory, review);
        const image = await checks.releaseImage(target, directory, review);
        let active = true;
        let verified = false;
        let launched = false;
        let measured;
        const host = Object.freeze({
          directory,
          review: structuredClone(review),
          resources,
          dist,
          async verifyPublisher(path, executable, publisher) {
            try {
              check(
                active &&
                  path === resources &&
                  executable === image.executable &&
                  publisher === image.publisher,
              );
              check((await call("work-zone.publisher", { executable, publisher })) === true && active);
              check((await local.verifyPublisher(resources, executable, publisher)) === true);
              validate();
              verified = true;
              return true;
            } catch {
              throw denied();
            }
          },
          async runInstalledGate(options) {
            try {
              check(active && verified && !launched && reviewed);
              const { checkpoint, ...input } = options;
              check(typeof checkpoint === "function");
              const source = hash.parse(input.manifest.source);
              const executable = join(
                dirname(resources),
                platform === "darwin" ? "MacOS/OCW" : platform === "win32" ? "OCW.exe" : "ocw",
              );
              const format = { darwin: "mac-app", win32: "nsis-user", linux: "appimage" }[platform];
              const signature = {
                darwin: "signature-and-notarization",
                win32: "publisher-and-installer",
                linux: "signed-deliverables",
              }[platform];
              const manifest = Object.freeze({
                ...binding,
                source,
                image,
                format,
                signature,
                installation: reviewed.evidence,
              });
              const fixed = {
                command: Object.freeze(["pnpm", "gate:compose"]),
                allowBuild: false,
                executable,
                manifest,
              };
              check(isDeepStrictEqual(input, fixed));
              launched = true;
              check((await call("work-zone.run", manifest)) === true && active);
              const observed = await local.runInstalledGate(Object.freeze({ ...fixed, checkpoint }));
              validate();
              const row = report.parse(observed);
              check(
                row.platform === platform &&
                  row.arch === arch &&
                  row.installation === reviewed.evidence &&
                  row.evidence !== reviewed.evidence &&
                  isDeepStrictEqual(row.release, { ...run, releaseId, source }) &&
                  row.issuedAt <= Date.now() &&
                  Date.now() < row.expiresAt,
              );
              measured = structuredClone(row);
              return observed;
            } catch {
              throw denied();
            }
          },
        });
        try {
          const row = await callback(host);
          check(measured && isDeepStrictEqual(measured, row));
          completed = measured;
          return row;
        } finally {
          active = false;
        }
      });
      check(visits === 1 && completed && isDeepStrictEqual(result, completed));
      issued = completed;
      return result;
    },
    async record(value, observed) {
      same(value);
      check(issued && isDeepStrictEqual(issued, observed) && Date.now() < issued.expiresAt);
      const { evidence, installation } = issued;
      const reportDigest = digest(issued);
      issued = undefined;
      check((await call("work-zone.record", { evidence, installation, reportDigest })) === true);
      return true;
    },
  };
}
