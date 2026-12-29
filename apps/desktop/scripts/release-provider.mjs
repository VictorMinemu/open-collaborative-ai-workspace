// A reviewed adapter owns the private channel. Its peer authenticates the
// actual job independently, verifies protected source and workflow revisions,
// and checks the requested operation against its own approvals on every use.
// Neither a supplied coordinate nor a successful handshake grants a signature.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, verify } from "node:crypto";
import { constants, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { approvedMacTeam } from "../src/main/mac-swap.ts";
import { approvedReleaseKey } from "../src/main/release-policy.ts";
import { PRODUCTION_RELEASE_TRUST, releaseLayout } from "../src/main/release-proof.ts";
import { PRODUCTION_WINDOWS_PUBLISHER, windowsPublisher } from "../src/main/windows-publisher.ts";
import * as gate from "./release-gate.mjs";
import {
  check,
  denied,
  hash,
  inventory,
  MissingInput,
  receiptKey,
  releaseMethods,
  releasePrincipal,
  selectReviewedPeer,
  signature,
} from "./release-roles.mjs";

// Only the release owner can approve a private adapter and its independent
// Ed25519 receipt pin in source. No registration or runtime lookup.
const reviewedReleasePeers = Object.freeze([]);
const frameLimit = 512 * 1024;
const deadline = 30_000;
const time = z.int().positive();
const response = z.strictObject({
  request: hash,
  issuedAt: time,
  expiresAt: time,
  value: z.unknown(),
  signature,
});
const grant = z.strictObject({ expiresAt: time, transitions: z.array(z.unknown()).max(3).optional() });

async function exchange(peer, key, principal, operation, payload, until) {
  const issuedAt = Date.now();
  const expiresAt = Math.min(until, issuedAt + deadline);
  check(issuedAt < expiresAt);
  const bytes = Buffer.from(
    JSON.stringify({
      schema: 1,
      id: randomBytes(32).toString("hex"),
      issuedAt,
      expiresAt,
      principal,
      operation,
      payload,
    }),
  );
  check(bytes.length <= frameLimit);
  const request = createHash("sha256").update(bytes).digest("hex");
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(denied());
      }, expiresAt - issuedAt);
    });
    const raw = await Promise.race([peer.exchange(bytes, controller.signal), timeout]);
    check(Buffer.isBuffer(raw) && raw.length <= frameLimit);
    const { signature, ...receipt } = response.parse(JSON.parse(raw.toString("utf8")));
    check(Buffer.from(JSON.stringify({ ...receipt, signature })).equals(raw));
    const message = Buffer.from(`ocw/release-provider/v1\0${JSON.stringify(receipt)}`);
    check(receipt.request === request && verify(null, message, key, Buffer.from(signature, "base64url")));
    const now = Date.now();
    check(
      issuedAt <= receipt.issuedAt &&
        receipt.issuedAt <= now &&
        now < receipt.expiresAt &&
        receipt.expiresAt <= receipt.issuedAt + deadline &&
        now < expiresAt,
    );
    return receipt.value;
  } finally {
    clearTimeout(timer);
  }
}

// Each private transfer is identified by an immutable peer receipt. Local
// filenames are selected from the layout before any path is constructed.
const chunkSize = 256 * 1024;
const handoff = z.strictObject({ transfer: hash, review: inventory });
function privateDirectory(root) {
  const origin = lstatSync(root, { bigint: true });
  check(origin.isDirectory() && origin.ino !== 0n);
  return () => {
    const current = lstatSync(root, { bigint: true });
    check(
      realpathSync(root) === root &&
        current.isDirectory() &&
        current.dev === origin.dev &&
        current.ino === origin.ino &&
        (process.platform === "win32" || (current.mode & 0o077n) === 0n),
    );
  };
}

async function streamAsset(call, transfer, file, path, sending) {
  const { name, size, sha512 } = file;
  const flags = sending ? constants.O_RDONLY : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  const handle = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const original = await handle.stat({ bigint: true });
    check(original.isFile() && original.nlink === 1n && original.size === BigInt(sending ? size : 0));
    const digest = createHash("sha512");
    for (let offset = 0; offset < size; ) {
      const length = Math.min(chunkSize, size - offset);
      const position = { transfer, name, offset };
      if (sending) {
        const bytes = Buffer.alloc(length);
        const { bytesRead } = await handle.read(bytes, 0, length, offset);
        check(bytesRead === length);
        digest.update(bytes);
        check((await call("store.chunk", { ...position, data: bytes.toString("base64") })) === true);
      } else {
        const encoded = await call("receive.chunk", { ...position, size: length });
        check(typeof encoded === "string" && encoded.length === 4 * Math.ceil(length / 3));
        const bytes = Buffer.from(encoded, "base64");
        check(bytes.length === length && encoded === bytes.toString("base64"));
        digest.update(bytes);
        check((await handle.write(bytes, 0, length, offset)).bytesWritten === length);
      }
      offset += length;
    }
    check(digest.digest("base64") === sha512);
    const final = await handle.stat({ bigint: true });
    check(!sending || original.ctimeNs === final.ctimeNs);
    const unchanged = () => {
      const current = lstatSync(path, { bigint: true });
      check(
        current.isFile() &&
          current.nlink === 1n &&
          current.size === BigInt(size) &&
          current.dev === final.dev &&
          current.ino === final.ino &&
          current.ctimeNs === final.ctimeNs,
      );
    };
    unchanged();
    return unchanged;
  } finally {
    await handle.close();
  }
}

async function deliver(call, target, directory, source) {
  const sameDirectory = privateDirectory(directory);
  sameDirectory();
  if (source) await gate.verifyHandoff(target, directory, source);
  else check(readdirSync(directory).length === 0);
  const { transfer, review } = handoff.parse(
    source ? await call("store.begin", source) : await call("receive.begin", target),
  );
  check(!source || isDeepStrictEqual(review, source));
  check(Object.entries(target).every(([key, value]) => review[key] === value));
  const names = gate.assetNames(target.tag.slice(1), target.platform);
  check(
    isDeepStrictEqual(
      names,
      review.files.map((row) => row.name),
    ),
  );
  const checks = [sameDirectory];
  for (const file of review.files) {
    sameDirectory();
    checks.push(await streamAsset(call, transfer, file, join(directory, file.name), Boolean(source)));
  }
  const unchanged = () => {
    for (const confirm of checks) confirm();
    check(isDeepStrictEqual(readdirSync(directory).sort(), names));
  };
  unchanged();
  await gate.verifyHandoff(target, directory, review);
  unchanged();
  // No retries on an uncertain write. The peer checks all staged bytes and
  // atomically claims the target before acknowledging its one allowed commit.
  const committed = await call(source ? "store.commit" : "receive.finish", { transfer });
  check(isDeepStrictEqual(review, committed));
  unchanged();
  return review;
}

// This private, local publisher is consumed only by the native packager.
// It cannot be looked up by version, role, target, or a serialized permit.
const publishers = new WeakMap();
const nativeApprovals = new WeakMap();
const build = new AsyncLocalStorage();

// Keep the helper build and the final packager in the same authenticated
// process. No command argument, path lookup or child process carries a permit.
export async function withNativePackage(permit, action) {
  check(!build.getStore() && typeof action === "function");
  const publisher = await nativePublisherFor(permit);
  const approval = nativeApprovals.get(publisher);
  nativeApprovals.delete(publisher);
  try {
    check(approval && approval.permit === permit);
    approval.current();
    const version = permit.tag.slice(1);
    const { platform, arch } = permit;
    check(platform === process.platform && arch === process.arch);
    const root = dirname(dirname(fileURLToPath(import.meta.url)));
    const scope = { ...approval, publisher, version, root, active: true };
    try {
      return await build.run(scope, action);
    } finally {
      scope.active = false;
    }
  } catch {
    throw denied();
  } finally {
    gate.abortRelease(permit);
  }
}

export function nativePackageFor({ platform, arch, version }) {
  const scope = build.getStore();
  check(scope?.active && scope.permit.platform === platform && scope.permit.arch === arch);
  check(version === undefined || version === scope.version);
  const request = scope.current();
  check(request.keyId === scope.publisher.keyId);
  return Object.freeze({
    version: scope.version,
    root: scope.root,
    publisher: scope.publisher,
    policy: scope.policy,
  });
}

export async function nativePublisherFor(permit) {
  const claim = publishers.get(permit);
  check(claim);
  publishers.delete(permit);
  return claim();
}

// The native adapter receives a closed command vocabulary. A caller with the
// permit cannot redirect a privileged operation to another build or target.
function temporaryOutput(file, prefix, names) {
  const dir = dirname(file);
  if (!names.includes(basename(file)) || !basename(dir).startsWith(prefix)) return false;
  if (!/^[A-Za-z0-9]{6}$/.test(basename(dir).slice(prefix.length))) return false;
  const stat = lstatSync(dir);
  return (
    stat.isDirectory() &&
    realpathSync(dirname(dir)) === realpathSync(tmpdir()) &&
    (process.platform === "win32" || (stat.uid === process.getuid() && !(stat.mode & 0o077)))
  );
}

function windowsCommand({ root, version, policy }, tool, args) {
  const { path, timestamp, sha256 } = policy;
  check(
    tool === path &&
      isAbsolute(path) &&
      realpathSync(path) === path &&
      basename(path).toLowerCase() === "signtool.exe",
  );
  const stat = lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 64 * 1024 ** 2);
  check(createHash("sha256").update(readFileSync(path)).digest("hex") === sha256);
  const service = new URL(timestamp);
  check(
    service.protocol === "https:" &&
      service.href === timestamp &&
      !service.username &&
      !service.password &&
      !service.search &&
      !service.hash,
  );
  const file = args.at(-1);
  const pin = windowsPublisher(PRODUCTION_WINDOWS_PUBLISHER);
  check(
    isDeepStrictEqual(args, [
      "sign",
      "/fd",
      "sha256",
      "/tr",
      timestamp,
      "/td",
      "sha256",
      "/n",
      pin.name,
      file,
    ]),
  );
  const out = join(root, "release");
  const setup = join(out, releaseLayout(version, "win32").primary);
  const stage = join(root, "dist", "daemon-stage");
  const input = lstatSync(file);
  check(input.isFile() && input.nlink === 1 && realpathSync(file) === file);
  check(
    file === setup ||
      file === setup.replace(/exe$/, "__uninstaller.exe") ||
      temporaryOutput(file, "ocw-windows-sign-", ["ocw-control.exe", "ocw-checkout.exe"]) ||
      ((file.startsWith(stage + sep) || dirname(file) === join(out, "win-unpacked")) &&
        /\.(?:exe|dll|node)$/i.test(file)),
  );
}

function macCommand({ root, version, publisher, policy }, name, args) {
  const { identity, team } = publisher;
  check(identity === policy.identity && team === approvedMacTeam() && identity.endsWith(` (${team})`));
  const output = join(root, "release");
  const app = join(output, "mac-arm64", "OCW.app");
  const resources = join(app, "Contents", "Resources");
  const [zip, dmg] = releaseLayout(version, "darwin").payloads.map((file) => join(output, file));
  const submission = (file) => temporaryOutput(file, "ocw-mac-notary-", ["notary.zip"]);
  if (name === "notarize") {
    check(args.length === 1 && (args[0] === dmg || submission(args[0])));
    return;
  }
  check(name === "run" && args.length === 2);
  const [tool, argv] = args;
  const file = argv.at(-1);
  const matches = (...expected) => isDeepStrictEqual(argv, [...expected, file]);
  if (tool === "/usr/bin/ditto") {
    check((file === zip || submission(file)) && matches("-c", "-k", "--keepParent", app));
    return;
  }
  if (tool === "/usr/bin/hdiutil") {
    check(file === dmg && matches("create", "-format", "UDZO", "-volname", "Tandem", "-srcfolder", app));
    return;
  }
  if (tool === "/usr/bin/xcrun") {
    check((file === app || file === dmg) && (matches("stapler", "staple") || matches("stapler", "validate")));
    return;
  }
  if (tool === "/usr/sbin/spctl") {
    check(
      (file === app && matches("--assess", "--type", "execute")) ||
        (file === dmg && matches("--assess", "--type", "open", "--context", "context:primary-signature")),
    );
    return;
  }
  check(tool === "/usr/bin/codesign");
  const control = temporaryOutput(file, "ocw-mac-helper-", ["ocw-control"]);
  const helper = control
    ? "control"
    : new Map([
        ["ocw-folders", "folders"],
        ["ocw-checkout", "checkout"],
        ["ocw-editor.node", "editor"],
      ]).get(basename(file));
  const staged = helper && dirname(file) === join(root, "dist", "daemon");
  const nested =
    helper && [join(root, "dist", "daemon-stage"), join(resources, "daemon")].includes(dirname(file));
  check(
    file === app ||
      file === dmg ||
      file === join(resources, "runtime", "node") ||
      control ||
      staged ||
      nested,
  );
  if (
    matches("--display", "--verbose=4") ||
    matches("--verify", ...(file === app ? ["--deep"] : []), "--strict", "--all-architectures")
  )
    return;
  const input = lstatSync(file);
  check(input.isFile() && input.nlink === 1 && (control || realpathSync(file) === file));
  const sign = ["--force", "--sign", identity, "--timestamp"];
  if (file === dmg) check(matches(...sign, "--identifier", "dev.ocw.desktop.dmg"));
  else
    check(
      (staged || control) &&
        matches(...sign, "--options", "runtime", "--identifier", `dev.ocw.runtime.${helper}`),
    );
}

function checkNativeCall(permit, name, args) {
  const scope = build.getStore();
  check(scope?.active && scope.permit === permit);
  if (name === "sign") {
    check(permit.platform === "win32" && args.length === 2 && Object.isFrozen(args[1]));
    windowsCommand(scope, ...args);
  } else {
    check(permit.platform === "darwin" && (name !== "run" || Object.isFrozen(args[1])));
    macCommand(scope, name, args);
  }
}

function bindPublisher(permit, provider, peer, call, validate) {
  const fail = () => {
    gate.abortRelease(permit);
    throw denied();
  };
  const current = () => {
    validate();
    return gate.permitPolicy(permit, provider);
  };
  publishers.set(permit, async () => {
    try {
      const request = current();
      const { keyId } = request;
      const { platform, arch } = permit;
      approvedReleaseKey(
        PRODUCTION_RELEASE_TRUST,
        { ...request, platform, arch, version: permit.tag.slice(1) },
        Date.now(),
      );
      check((await call("nativePublisher", { keyId })) === true);
      current();
      const policy = Object.freeze({ ...peer.nativePolicy });
      const local = await peer.nativePublisher(permit, keyId);
      check(local.keyId === keyId);
      current();
      const guarded = (name) => {
        const operation = local[name];
        check(typeof operation === "function");
        return (...args) => {
          try {
            current();
            checkNativeCall(permit, name, args);
            const result = operation.call(local, ...args);
            if (result instanceof Promise)
              return result
                .then((value) => {
                  current();
                  return value;
                })
                .catch(fail);
            current();
            return result;
          } catch {
            fail();
          }
        };
      };
      check(platform === "win32" || platform === "darwin");
      const publisher =
        platform === "win32"
          ? Object.freeze({ keyId, sign: guarded("sign") })
          : Object.freeze({
              keyId,
              identity: local.identity,
              team: local.team,
              run: guarded("run"),
              notarize: guarded("notarize"),
            });
      // The reviewed adapter pins the native tool or Developer ID separately
      // from the job-local implementation. Never accept the implementation's
      // own choice of tool, timestamp service or certificate.
      nativeApprovals.set(publisher, { permit, current, policy });
      return publisher;
    } catch {
      fail();
    }
  });
}

// The adapter is fixed in source. Expose only closed role methods and never
// the channel, the authorization reply, or a generic command dispatcher.
export async function resolveReleaseProvider(role, value) {
  try {
    const current = () => gate.currentReleaseBinding(role);
    const principal = releasePrincipal(role, value, current());
    const peer = selectReviewedPeer(reviewedReleasePeers, role);
    const key = receiptKey(peer);
    const { binding } = principal;
    const authorization = await exchange(peer, key, principal, "authorize", null, Date.now() + deadline);
    const { expiresAt, transitions } = grant.parse(authorization);
    check(Boolean(binding.releaseId) === Boolean(transitions));
    check(Date.now() < expiresAt && expiresAt <= Date.now() + 6 * 3600_000);
    const validate = () => {
      check(
        Date.now() < expiresAt && isDeepStrictEqual(releasePrincipal(role, binding, current()), principal),
      );
    };
    validate();
    const call = async (operation, payload = null) => {
      validate();
      const result = await exchange(peer, key, principal, operation, payload, expiresAt);
      validate();
      return result;
    };
    const methods = releaseMethods(
      principal,
      call,
      (target, directory, source) => deliver(call, target, directory, source),
      { transitions, peer, validate, checks: gate },
    );
    const provider = Object.freeze(
      Object.fromEntries(
        Object.entries(methods).map(([name, method]) => [
          name,
          async (...args) => {
            try {
              validate();
              const result = await method(...args);
              validate();
              return result;
            } catch {
              throw denied();
            }
          },
        ]),
      ),
    );
    if (role === "signer" && binding.platform !== "linux" && Object.isFrozen(value) && !publishers.has(value))
      bindPublisher(value, provider, peer, call, validate);
    return provider;
  } catch (error) {
    if (error instanceof MissingInput) throw error;
    throw denied();
  }
}
