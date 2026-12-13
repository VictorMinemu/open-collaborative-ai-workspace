import { checkCloneUrlShape } from "@ocw/contracts";

/**
 * Phase 07.27 (D-29, D-50; T-0727-16-S): the fixed forge table of the skills import. A public repository URL on one of
 * the organization's allowed Git sites becomes the URL of its archive download, built here from a fixed template per
 * forge and never from anything a server answered: no redirect is followed or turned into a URL (the GitHub commit is
 * read from a bodiless HEAD's `Location`, never fetched). Which host is allowed is decided by the caller before this
 * table runs; this table only refuses shapes it cannot build (`url_invalid`) and forges without an archive download
 * (`forge_unsupported`).
 *
 * Pure: no I/O and no environment read. The test origins (`OCW_SKILL_FORGE_TEST_ORIGINS`, refused in production by
 * `config/env.ts`) are passed in by the caller.
 */

export const FORGE_KINDS = ["github", "gitlab", "gitea", "test"] as const;
export type ForgeKind = (typeof FORGE_KINDS)[number];

export interface ForgeTarget {
  ok: true;
  forge: ForgeKind;
  /** The repository's host, lowercase (what the allowed Git sites name). */
  host: string;
  /** `owner` (GitLab: `group/sub`). */
  owner: string;
  repo: string;
  ref: string;
  /** The archive the import downloads (GET). */
  archiveUrl: string;
  /** A bodiless HEAD whose `Location` names the commit (GitHub and test origins), or null. */
  headUrl: string | null;
}

export type ForgeRefusal = { ok: false; code: "forge_unsupported" | "url_invalid" };

/** Branches, tags and commits: at most 100 characters of `[A-Za-z0-9._/-]`, no `..`, no leading or trailing `/`. */
const REF = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const REF_MAX = 100;
const DEFAULT_REF = "HEAD";
/** The only port a Git site is reached on (the allowed sites' grammar has no ports). */
const HTTPS_PORT = 443;

/** Forges with no archive download in the table: "Download the ZIP and upload it" (D-50). */
const UNSUPPORTED_HOSTS: ReadonlySet<string> = new Set(["bitbucket.org"]);

const invalid = (): ForgeRefusal => ({ ok: false, code: "url_invalid" });

function validRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= REF_MAX && REF.test(ref) && !ref.includes("..");
}

/** `https://<host>/<path>` checked by the shared clone URL rules (https, port 443, no credentials, query or fragment). */
function repositoryOf(raw: string): { host: string; segments: string[] } | null {
  const shape = checkCloneUrlShape(raw);
  if (!shape.ok || shape.port !== HTTPS_PORT) return null;
  return { host: shape.host, segments: shape.ownerRepo.split("/") };
}

/** The normalised host of an `https` repository URL (no credentials, query, fragment or other port), or null. */
export function skillImportHost(raw: string): string | null {
  return repositoryOf(raw)?.host ?? null;
}

const isGitLab = (host: string) => host === "gitlab.com" || host.split(".")[0] === "gitlab";

/**
 * The archive URL of `input.url` at `input.ref` (default `HEAD`), from the fixed table (D-50):
 * - `github.com/{o}/{r}` → `/{o}/{r}/zip/{ref}` on GitHub's codeload host. github.com is the only host mapped to
 *   another host: GitHub serves archives from codeload, and `github.com/{o}/{r}/archive/{ref}.zip` only answers a 302
 *   to it, whose `Location` names the commit. That URL is the `headUrl`, read with a bodiless HEAD and never followed.
 * - GitLab (`gitlab.com`, or a host whose first label is `gitlab`) → `/{g}/{p}/-/archive/{ref}/{p}-{ref}.zip` (groups
 *   allowed; a `/` in the ref becomes `-` in the file name, as GitLab names it).
 * - `bitbucket.org` → `forge_unsupported`.
 * - any other host → the Gitea, Forgejo and Codeberg shape `/{o}/{r}/archive/{ref}.zip`.
 * - a host in `testOrigins` (outside production only) → the Gitea shape on that origin, `headUrl` the same URL.
 */
export function forgeArchiveUrl(
  input: { url: string; ref?: string },
  opts: { testOrigins: ReadonlyMap<string, string> },
): ForgeTarget | ForgeRefusal {
  const repository = repositoryOf(input.url);
  const ref = input.ref ?? DEFAULT_REF;
  if (!repository || !validRef(ref)) return invalid();
  const { host, segments } = repository;
  if (UNSUPPORTED_HOSTS.has(host)) return { ok: false, code: "forge_unsupported" };

  const repo = segments.at(-1) ?? "";
  const owner = segments.slice(0, -1).join("/");
  const gitlab = isGitLab(host);
  // GitLab nests groups; GitHub and Gitea repositories are exactly owner/repo (a deeper path is a page).
  if (!gitlab && segments.length !== 2) return invalid();
  const base = { ok: true as const, host, owner, repo, ref };

  const testOrigin = opts.testOrigins.get(host);
  if (testOrigin !== undefined) {
    const url = `${testOrigin}/${owner}/${repo}/archive/${ref}.zip`;
    return { ...base, forge: "test", archiveUrl: url, headUrl: url };
  }
  if (host === "github.com") {
    return {
      ...base,
      forge: "github",
      archiveUrl: `https://codeload.github.com/${owner}/${repo}/zip/${ref}`,
      headUrl: `https://github.com/${owner}/${repo}/archive/${ref}.zip`,
    };
  }
  if (gitlab) {
    return {
      ...base,
      forge: "gitlab",
      archiveUrl: `https://${host}/${owner}/${repo}/-/archive/${ref}/${repo}-${ref.replaceAll("/", "-")}.zip`,
      headUrl: null,
    };
  }
  return {
    ...base,
    forge: "gitea",
    archiveUrl: `https://${host}/${owner}/${repo}/archive/${ref}.zip`,
    headUrl: null,
  };
}
