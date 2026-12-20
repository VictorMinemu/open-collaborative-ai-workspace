import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  RUNTIME_BUNDLE_FILE,
  RUNTIME_EXTERNAL_LOCK_FILE,
  RUNTIME_ROUTES,
  RuntimeDistManifest,
  runtimeExternalFiles,
} from "@ocw/contracts";

/**
 * Phase 07.12-06 (HSR-01, D-01, D-10, PD-04, PD-05): the POSIX installer served at `/api/v1/runtime/install.sh`.
 *
 * The script body is `install-script.sh` beside this file (plain sh, readable and lintable as such); rendering only
 * replaces its `@NAME@` placeholders with single-quoted values: the server URL (validated by `assertScriptSafeUrl`,
 * always `OCW_PUBLIC_API_URL`, never a request header) and the version, sha256 and npm pins of the served manifest
 * (each already constrained by the manifest's own regexes), plus the bundle's npm lockfile and its package.json inside
 * quoted heredocs (07.12 review ME-03). The script installs for the current user only, verifies the bundle's sha256
 * with node before using it, installs the Claude Agent SDK, its peers and their whole tree beside it with
 * `npm ci --omit=optional --ignore-scripts` (exact versions and integrity from the lockfile), never elevates, never
 * evaluates text and pipes nothing to a shell; its body runs from `main()` on the last line, so a truncated download
 * does nothing.
 */

const TEMPLATE = readFileSync(new URL("./install-script.sh", import.meta.url), "utf8");

/** The only characters a URL embedded in the script may hold (no quotes, `$`, backticks, spaces, `?`, `#` or `@`). */
const SCRIPT_SAFE_URL = /^https?:\/\/[A-Za-z0-9.:/_-]+$/;

/**
 * The server URL as the script embeds it (without trailing slashes), or a thrown error: `http`/`https` only, a host,
 * no credentials, query or fragment, and only `[A-Za-z0-9.:/_-]` characters.
 */
export function assertScriptSafeUrl(url: string): string {
  if (!SCRIPT_SAFE_URL.test(url)) {
    throw new Error(
      "the install script URL must be http(s) and use only the characters A-Z a-z 0-9 . : / _ -",
    );
  }
  const parsed = new URL(url);
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("the install script URL must be a plain http(s) origin and path");
  }
  return url.replace(/\/+$/, "");
}

/** `'value'` for sh; a `'` inside becomes `'\''` (the validated values never hold one, this is belt and braces). */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export interface InstallScriptInput {
  /** `OCW_PUBLIC_API_URL`. */
  serverUrl: string;
  /** The verified manifest of the bundle the API serves. */
  manifest: RuntimeDistManifest;
  /** The bundle's `npm-shrinkwrap.json`, as built (its sha256 is the manifest's `externalLockSha256`). */
  externalLock: string;
}

/** Heredoc delimiters of the two embedded files; JSON.stringify output never has a line equal to either. */
const LOCK_MARKER = "OCW_EXTERNAL_LOCK";
const PACKAGE_MARKER = "OCW_PACKAGE_JSON";

/**
 * The lockfile, checked against the manifest (ME-03): the bytes it hashed (here, the API side hashes), then the
 * structure and the matching `package.json` text from `runtimeExternalFiles` (contracts, shared with the daemon's
 * self-update, 07.17.1-03), then neither may hold a heredoc marker line. Returns both without their trailing newline,
 * as the heredocs embed them.
 */
function externalLockFiles(m: RuntimeDistManifest, lockText: string): { lock: string; packageJson: string } {
  if (createHash("sha256").update(lockText).digest("hex") !== m.externalLockSha256) {
    throw new Error("the external lockfile does not match the manifest's externalLockSha256");
  }
  const { packageJson } = runtimeExternalFiles(m, lockText);
  for (const text of [lockText, packageJson]) {
    const lines = text.split("\n");
    if (lines.includes(LOCK_MARKER) || lines.includes(PACKAGE_MARKER)) {
      throw new Error("the external lockfile cannot be embedded in the install script");
    }
  }
  return { lock: lockText.replace(/\n$/, ""), packageJson: packageJson.replace(/\n$/, "") };
}

/** The install script for one served bundle (see the module comment). Throws on an unsafe URL, manifest or lock. */
export function renderInstallScript({ serverUrl, manifest, externalLock }: InstallScriptInput): string {
  const server = assertScriptSafeUrl(serverUrl);
  const m = RuntimeDistManifest.parse(manifest);
  if (
    m.checkoutHelpers &&
    m.source.repository !== "https://github.com/VictorMinemu/open-collaborative-ai-workspace"
  )
    throw new Error("the checkout source is not recognized");
  const sdk = m.external[0];
  if (!sdk) throw new Error("the manifest names no external package");
  const files = externalLockFiles(m, externalLock);
  const values: Record<string, string> = {
    SERVER_URL: shellQuote(server),
    VERSION: shellQuote(m.version),
    SHA256: shellQuote(m.sha256),
    FOLDER_HELPERS: shellQuote(JSON.stringify(m.folderHelpers ?? null)),
    CHECKOUT_HELPERS: shellQuote(JSON.stringify(m.checkoutHelpers ?? null)),
    CHECKOUT_SIZE: shellQuote(String(m.bytes)),
    CHECKOUT_SOURCE: shellQuote(JSON.stringify(m.source)),
    CHECKOUT_LOCK_SHA: shellQuote(m.externalLockSha256),
    SHA12: shellQuote(m.sha256.slice(0, 12)),
    MIN_NODE: shellQuote(String(m.minNode)),
    BUNDLE_ROUTE: shellQuote(RUNTIME_ROUTES.bundle),
    BUNDLE_FILE: shellQuote(RUNTIME_BUNDLE_FILE),
    SDK_PACKAGE: shellQuote(sdk.name),
    LOCK_FILE: shellQuote(RUNTIME_EXTERNAL_LOCK_FILE),
    // Raw file contents, each inside a quoted heredoc (no expansion), checked above.
    EXTERNAL_LOCK: files.lock,
    PACKAGE_JSON: files.packageJson,
  };
  // Older manifests retain their exact installer, including its published checksum.
  const folders =
    m.folderHelpers === undefined
      ? TEMPLATE.replace(/^ +# native-start\n[\s\S]*?^ +# native-end\n/gm, "")
      : TEMPLATE;
  const template =
    m.checkoutHelpers === undefined
      ? folders
          .replace(/^ +# checkout-start\n[\s\S]*?^ +# checkout-end\n/gm, "")
          .replace(/^ +# previous-(?:start|end)\n/gm, "")
      : folders.replace(/^ +# previous-start\n[\s\S]*?^ +# previous-end\n/gm, "");
  return template.replace(/@([A-Z0-9_]+)@/g, (_match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`install script template: unknown placeholder ${key}`);
    return value;
  });
}
