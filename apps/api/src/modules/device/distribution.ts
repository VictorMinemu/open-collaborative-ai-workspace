import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  CheckoutArtifact,
  matchesCheckoutExecutable,
  RUNTIME_BUNDLE_FILE,
  RUNTIME_EXTERNAL_LOCK_FILE,
  RUNTIME_ROUTES,
  RuntimeDistManifest,
  runtimeBuildOf,
} from "@ocw/contracts";
import { decodeFolderArtifacts } from "@ocw/contracts/folder-artifact";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { App, Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { renderInstallScript } from "./install-script";

/**
 * Phase 07.12-06 (HSR-01, D-01, D-13, PD-05): the workspace serves its own Local Runtime, so a server installs it from
 * the same origin as the web app (no npm publish, no third-party host, principle 10).
 *
 * Public, read-only routes under `/api/v1/runtime/` (no session exists on a server yet; nothing tenant-scoped is
 * read), each limited to 30 requests per minute per client IP: `version` (the manifest), `bundle` (the file),
 * `bundle.sha256` (its checksum line), `install.sh` (rendered from `OCW_PUBLIC_API_URL`, never from Host or
 * X-Forwarded-Host) and `npm-shrinkwrap.json` (07.17.1-03, D-03, PD-16: the lockfile the daemon's self-update installs
 * from, the exact bytes hashed against the manifest). The dist directory is `OCW_RUNTIME_DIST_DIR`, else this
 * checkout's `apps/local-runtime/dist`; `createDeviceModule` builds the one `RuntimeDistStore` of the API process
 * (PD-15) and passes it to these routes and to the device hub.
 * It is read on first use and re-hashed against its manifest (the bundle's sha256 and bytes, and the sha256 of the npm
 * lockfile `install.sh` embeds, 07.12 review ME-03); only a verified load is cached (until
 * the API restarts). A missing dist answers 404 `runtime_unavailable` and a mismatching one 503 `runtime_corrupt`, both
 * re-checked on the next request.
 */

const MANIFEST_FILE = "manifest.json";

const folderPrefix = "// OCW_FOLDER_HELPERS_V1 ";
const checkoutPrefix = "// OCW_CHECKOUT_HELPERS_V1 ";
const checkoutPayload = z.strictObject({
  purpose: z.enum(["service", "local"]),
  source: RuntimeDistManifest.shape.source,
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  license: z.literal("AGPL-3.0-only"),
  artifacts: z
    .array(z.strictObject({ metadata: CheckoutArtifact, bytes: z.string().max(1398104).pipe(z.base64()) }))
    .min(1)
    .max(4),
});

/** Validate every target before caching, including those that cannot execute on this API host. */
function verifyCheckoutArtifacts(bundle: Buffer, manifest: RuntimeDistManifest) {
  const bad = () => new Error("Invalid checkout distribution");
  const expected = manifest.checkoutHelpers;
  const limit = 6 * 1024 * 1024;
  const first = bundle.indexOf(10);
  const required = bundle
    .subarray(0, Math.min(first < 0 ? bundle.length : first, 4096))
    .includes("OCW_CHECKOUT_REQUIRED_V1");
  const start = bundle.indexOf(`\n${checkoutPrefix}`);
  if (start < 0) {
    if (required || expected !== undefined) throw bad();
    return;
  }
  const second = bundle.indexOf(10, first + 1);
  const end = bundle.indexOf(10, start + 1);
  if (
    !expected ||
    first < 0 ||
    first > 4096 ||
    second < 0 ||
    second > 8192 ||
    bundle.indexOf(10, second + 1) !== start ||
    start - second > limit ||
    end < 0 ||
    end - start > limit ||
    !bundle
      .subarray(second + 1, second + 1 + folderPrefix.length)
      .toString()
      .startsWith(folderPrefix) ||
    bundle.indexOf(`\n${checkoutPrefix}`, start + 1) !== -1
  )
    throw bad();
  const payload = checkoutPayload.parse(
    JSON.parse(bundle.toString("utf8", start + 1 + checkoutPrefix.length, end)),
  );
  const { source, artifacts, purpose, sourceSha256 } = payload;
  if (
    source.commit !== manifest.source.commit ||
    source.repository !== manifest.source.repository ||
    source.repository !== "https://github.com/VictorMinemu/open-collaborative-ai-workspace" ||
    JSON.stringify(artifacts.map((a) => a.metadata)) !== JSON.stringify(expected)
  )
    throw bad();
  if (purpose === "service") {
    // The contract also requires canonical ordering and unique metadata.
    if (!required || artifacts.length !== 4 || artifacts.some((a) => a.metadata.platform === "win32"))
      throw bad();
  } else if (
    required ||
    artifacts.length !== 1 ||
    artifacts[0]!.metadata.platform !== process.platform ||
    artifacts[0]!.metadata.arch !== process.arch
  )
    throw bad();
  for (const { metadata, bytes } of artifacts) {
    const raw = Buffer.from(bytes, "base64");
    if (
      raw.toString("base64") !== bytes ||
      createHash("sha256").update(raw).digest("hex") !== metadata.sha256 ||
      !matchesCheckoutExecutable(raw, metadata, sourceSha256)
    )
      throw bad();
  }
}

/** `apps/local-runtime/dist` of this checkout (this file is `apps/api/src/modules/device/distribution.ts`). */
export function defaultRuntimeDistDir(): string {
  return resolve(import.meta.dirname, "..", "..", "..", "..", "local-runtime", "dist");
}

export interface RuntimeDist {
  manifest: RuntimeDistManifest;
  bundle: Buffer;
  /** The npm lockfile embedded in install.sh (hashed in the manifest). */
  externalLock: string;
  /** The exact bytes `load()` hashed against `externalLockSha256`: the lockfile route's body (07.17.1-03, PD-16). */
  externalLockBytes: Buffer;
  /** `"<sha256>"`, the bundle's strong ETag. */
  etag: string;
}

export type RuntimeDistLoad = RuntimeDist | "missing" | "corrupt";

const isMissing = (err: unknown) =>
  typeof err === "object" &&
  err !== null &&
  "code" in err &&
  (err.code === "ENOENT" || err.code === "ENOTDIR");

/** Loads, verifies and caches one dist directory (see the module comment). */
export class RuntimeDistStore {
  private verified: RuntimeDist | null = null;
  private pending: Promise<RuntimeDistLoad> | null = null;
  /** The last unverified answer, so a broken dist is logged once per change, not on every request. */
  private lastBad: "missing" | "corrupt" | null = null;

  constructor(
    readonly dir: string,
    private readonly log?: FastifyBaseLogger,
  ) {}

  /**
   * 07.17.1 (PD-05, PD-15): the build this workspace serves now, `{ version, build }` where `build` is the first 12 hex
   * of the bundle's sha256 (the `versions/<sha12>` directory name on a device); null when no verified bundle is served
   * (missing or corrupt). Built on `load()`, so a verified dist is read once.
   */
  async served(): Promise<{ version: string; build: string } | null> {
    const dist = await this.load();
    if (typeof dist === "string") return null;
    return { version: dist.manifest.version, build: runtimeBuildOf(dist.manifest.sha256) };
  }

  /** The verified dist, `"missing"` or `"corrupt"`. Concurrent first requests share one read. */
  load(): Promise<RuntimeDistLoad> {
    if (this.verified) return Promise.resolve(this.verified);
    if (!this.pending) {
      this.pending = this.read()
        .then((res) => {
          if (typeof res === "string" && res !== this.lastBad) {
            this.log?.warn(
              `runtime dist: ${res}; the runtime routes answer ${res === "missing" ? 404 : 503}`,
            );
          }
          this.lastBad = typeof res === "string" ? res : null;
          return res;
        })
        .finally(() => {
          this.pending = null;
        });
    }
    return this.pending;
  }

  private async read(): Promise<RuntimeDistLoad> {
    let manifestText: string;
    let bundle: Buffer;
    let lock: Buffer;
    try {
      manifestText = await readFile(join(this.dir, MANIFEST_FILE), "utf8");
      bundle = await readFile(join(this.dir, RUNTIME_BUNDLE_FILE));
      lock = await readFile(join(this.dir, RUNTIME_EXTERNAL_LOCK_FILE));
    } catch (err) {
      if (isMissing(err)) return "missing";
      throw err;
    }
    let manifest: RuntimeDistManifest;
    try {
      manifest = RuntimeDistManifest.parse(JSON.parse(manifestText));
    } catch {
      return "corrupt";
    }
    const sha256 = createHash("sha256").update(bundle).digest("hex");
    if (sha256 !== manifest.sha256 || bundle.length !== manifest.bytes) return "corrupt";
    try {
      decodeFolderArtifacts(bundle, manifest.folderHelpers);
      verifyCheckoutArtifacts(bundle, manifest);
    } catch {
      return "corrupt";
    }
    // The lockfile install.sh embeds (ME-03): the bytes the build hashed into the manifest, or nothing is served.
    if (createHash("sha256").update(lock).digest("hex") !== manifest.externalLockSha256) return "corrupt";
    this.verified = {
      manifest,
      bundle,
      externalLock: lock.toString("utf8"),
      externalLockBytes: lock,
      etag: `"${manifest.sha256}"`,
    };
    return this.verified;
  }
}

const runtimeUnavailable = () =>
  new HttpError(
    404,
    "runtime_unavailable",
    "This workspace does not serve the Local Runtime (no bundle was built)",
  );
const runtimeCorrupt = () =>
  new HttpError(
    503,
    "runtime_corrupt",
    "The Local Runtime bundle on this workspace does not match its manifest",
  );

/** Strips `/api/v1` from a contract route: the routes register inside the device module's `/api/v1` scope. */
const scoped = (route: string) => route.replace(/^\/api\/v1/, "");

/** The distribution routes over `store`, the device module's one dist store (PD-15; never constructed here). */
export function registerRuntimeDistRoutes(app: App, core: Core, store: RuntimeDistStore): void {
  let script: { sha256: string; text: string } | null = null;

  const need = async (): Promise<RuntimeDist> => {
    const dist = await store.load();
    if (dist === "missing") throw runtimeUnavailable();
    if (dist === "corrupt") throw runtimeCorrupt();
    return dist;
  };

  const route = {
    // A server has no session before it is paired; these routes read no organization data.
    config: { authz: "public" as const, rateLimit: { max: 30, timeWindow: "1 minute" } },
  };
  const tags = ["runtime"];

  app.get(
    scoped(RUNTIME_ROUTES.version),
    { ...route, schema: { tags, response: { 200: RuntimeDistManifest } } },
    async (_req, reply) => {
      const { manifest } = await need();
      return reply.header("cache-control", "no-cache").type("application/json; charset=utf-8").send(manifest);
    },
  );

  app.get(scoped(RUNTIME_ROUTES.bundle), { ...route, schema: { tags } }, async (req, reply) => {
    const { manifest, bundle, etag } = await need();
    reply
      .header("cache-control", "no-cache")
      .header("etag", etag)
      .header("x-content-sha256", manifest.sha256);
    if (req.headers["if-none-match"] === etag) return reply.code(304).send();
    return reply
      .header("content-disposition", `attachment; filename="${RUNTIME_BUNDLE_FILE}"`)
      .type("application/javascript; charset=utf-8")
      .send(bundle);
  });

  app.get(scoped(RUNTIME_ROUTES.bundleSha256), { ...route, schema: { tags } }, async (_req, reply) => {
    const { manifest } = await need();
    return reply
      .header("cache-control", "no-cache")
      .type("text/plain; charset=utf-8")
      .send(`${manifest.sha256}  ${RUNTIME_BUNDLE_FILE}\n`);
  });

  // 07.17.1-03 (D-03, PD-16): the lockfile the daemon's self-update installs from. No input is read; the body is the
  // exact bytes the store hashed, and the daemon re-checks them against the manifest it fetched.
  app.get(scoped(RUNTIME_ROUTES.externalLock), { ...route, schema: { tags } }, async (_req, reply) => {
    const { manifest, externalLockBytes } = await need();
    return reply
      .header("cache-control", "no-cache")
      .header("x-content-sha256", manifest.externalLockSha256)
      .type("application/json; charset=utf-8")
      .send(externalLockBytes);
  });

  app.get(scoped(RUNTIME_ROUTES.installScript), { ...route, schema: { tags } }, async (_req, reply) => {
    const dist = await need();
    const { manifest } = dist;
    if (script?.sha256 !== manifest.sha256) {
      try {
        // The URL is the configured public API URL only: a Host or X-Forwarded-Host header never reaches the script.
        script = {
          sha256: manifest.sha256,
          text: renderInstallScript({
            serverUrl: core.env.OCW_PUBLIC_API_URL,
            manifest,
            externalLock: dist.externalLock,
          }),
        };
      } catch (err) {
        core.log.error({ err }, "runtime dist: OCW_PUBLIC_API_URL cannot be embedded in install.sh");
        throw new HttpError(
          503,
          "install_script_unavailable",
          "This workspace's public API URL cannot be embedded in the install script",
        );
      }
    }
    return reply
      .header("cache-control", "no-cache")
      .type("text/x-shellscript; charset=utf-8")
      .send(script.text);
  });
}
