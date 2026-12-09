import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, type APIResponse, expect, type Page } from "@playwright/test";
import { ApiError } from "../../packages/contracts/src/common.ts";
import { OrgUnit, OrgUnitList } from "../../packages/contracts/src/organization.ts";
import { WorkProjectCreation, WorkProjectDetail } from "../../packages/contracts/src/work-projects.ts";
import { API_URL } from "../tests/env";
import { type Actor, ensureMember } from "./actors";
import { type FakeDeviceHandle, startFakeDevice } from "./work-zone-device";
import { removeTeamProject } from "./work-zone-projects";

/**
 * Work Zone for everyone (Phase 07.22-26; D-01, D-02, D-04, D-05, D-07, D-08, D-17, D-18, D-20; WZE-01 … WZE-06): the
 * organization, people and computers `e2e/tests/work-zone-for-everyone.spec.ts` runs on, built through the public API
 * only, plus the spec's backstops.
 * - `setupEveryone(admin, tag, run)`: department "Sales <run>" with team "Marketing <run>" (lead Lea Park, member Sia
 *   Gómez, a STANDARD member) and team "Design <run>" (member Noa Díaz, standard); a REAL daemon running as a server
 *   (`host: "service"`) with a fresh temp projects folder (`projectsRoot`), shared with the organization, its scratch
 *   repository removed so no member starts with a folder. Fictional names; one email per run (one invitation each).
 *   The server's `git --version` answers a patched release (`patchedGitShim`), so it announces Git copies whatever git
 *   the runner has (the per-series gate, 07.22-CLONE-GIT-VERSION); every other git command is the runner's own git. No
 *   copy ever runs here (D-18: clone success is the daemon integration test's), so only the gate sees the shim.
 * - `scanForPaths(page, captured, roots)` / `expectNoPaths`: no absolute path, `~/` or managed root in the page text,
 *   any accessible name or label attribute, a toast, or any JSON the API sent this page (principle 7).
 * - `scanForOldWords(page, root)` / `expectNoOldWords`: none of the developer words D-11 retired renders.
 * - `waitCreation(api, id)`: a project creation read until the device answered (bounded).
 * - `denyWorkZone(admin, unitId, off)`: the Work Zone module for everyone in a unit (ADR-0024's catalog deny rules
 *   through `PUT /module-access`, never a feature flag).
 * - `removeEveryone(admin, everyone, projects)`: removes what the spec made (team projects, units, devices, folders) so
 *   the next spec that clears every unit finds none left behind.
 */

/** The people of one run: Lea leads Marketing, Sia is a standard member there, Noa a standard member of Design. */
export interface EveryonePeople {
  lea: Actor & { id: string };
  sia: Actor & { id: string };
  noa: Actor & { id: string };
}

export interface Everyone extends EveryonePeople {
  /** The screenshots' suffix: "1440" or "390". */
  tag: string;
  /** The run's own suffix in every name (desktop and mobile share one database in CI). */
  run: string;
  department: OrgUnit;
  marketing: OrgUnit;
  design: OrgUnit;
  /** The server's managed projects folder (device-local; it must never reach the browser). */
  root: string;
  /** Its real path (macOS temp folders live under a symlink). */
  realRoot: string;
  /** The server's `git` shim folder (`patchedGitShim`). */
  gitShim: string;
  server: FakeDeviceHandle;
  serverName: string;
}

/** A release every line of the clone gate accepts (07.22-CLONE-GIT-VERSION: 2.57 and later are all fixed). */
export const PATCHED_GIT_VERSION = "git version 2.57.0";

/**
 * A folder holding a `git` that answers `--version` with `PATCHED_GIT_VERSION` and runs the runner's own git for every
 * other command. Put first on a daemon's PATH, it makes the device's clone gate (`gitVersionSupportsClone`) open while
 * creating a folder still uses the real git. The caller removes the folder.
 */
export function patchedGitShim(): string {
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString("utf8").trim();
  if (!realGit) throw new Error("git is not on the runner's PATH");
  const dir = mkdtempSync(join(tmpdir(), "ocw-e2e-git-"));
  const shim = join(dir, "git");
  writeFileSync(
    shim,
    `#!/bin/sh
if [ "$1" = "--version" ] && [ $# -eq 1 ]; then echo '${PATCHED_GIT_VERSION}'; exit 0; fi
exec '${realGit}' "$@"
`,
  );
  chmodSync(shim, 0o755);
  return dir;
}

/** The fake runtime's password for the run's people (fictional, test-only). */
const PASSWORD = "wze-e2e-password-123";

/** The error code of a refused request, or `unknown`. */
async function errorCode(res: APIResponse): Promise<string> {
  try {
    const body = ApiError.safeParse(await res.json());
    return body.success ? body.data.error.code : "unknown";
  } catch {
    return "unknown";
  }
}

async function ok(what: string, res: APIResponse): Promise<unknown> {
  if (!res.ok()) throw new Error(`${what}: HTTP ${res.status()} ${await errorCode(res)}`);
  return res.json();
}

/** A unit of `kind` named `name` under `parentId` (reused when a retried test already made it). */
async function ensureUnit(
  admin: APIRequestContext,
  kind: "department" | "team",
  name: string,
  parentId: string | null,
): Promise<OrgUnit> {
  const { units } = OrgUnitList.parse(await ok("GET /api/v1/units", await admin.get("/api/v1/units")));
  const existing = units.find((u) => u.name === name && u.kind === kind && u.parentId === parentId);
  if (existing) return existing;
  return OrgUnit.parse(
    await ok("POST /api/v1/units", await admin.post("/api/v1/units", { data: { kind, name, parentId } })),
  );
}

/** Puts `userId` in `unitId` with `role` (already a member is fine). */
async function addToUnit(
  admin: APIRequestContext,
  unitId: string,
  userId: string,
  role: "member" | "lead",
): Promise<void> {
  const res = await admin.post(`/api/v1/units/${unitId}/members`, { data: { userId, role } });
  if (res.ok()) return;
  const code = await errorCode(res);
  if (res.status() === 409 && code === "already_member") return;
  throw new Error(`POST /api/v1/units/${unitId}/members: HTTP ${res.status()} ${code}`);
}

/** One fictional person of the run, invited with `role` and accepted. */
async function person(
  admin: APIRequestContext,
  name: string,
  handle: string,
  run: string,
  role: "standard" | "lead",
): Promise<Actor & { id: string }> {
  const actor: Actor = { name, email: `${handle}-${run}@ocw.test`, password: PASSWORD };
  const id = await ensureMember(admin, actor, role);
  return { ...actor, id };
}

/**
 * The run's organization, people and server (see the file comment). `tag` is the viewport ("1440" / "390"), `run` the
 * run's suffix. The server is started last; on any failure the folders made here are removed.
 */
export async function setupEveryone(admin: APIRequestContext, tag: string, run: string): Promise<Everyone> {
  const root = mkdtempSync(join(tmpdir(), "ocw-e2e-projects-"));
  const gitShim = patchedGitShim();
  try {
    const department = await ensureUnit(admin, "department", `Sales ${run}`, null);
    const marketing = await ensureUnit(admin, "team", `Marketing ${run}`, department.id);
    const design = await ensureUnit(admin, "team", `Design ${run}`, department.id);
    const lea = await person(admin, "Lea Park", "lea", run, "lead");
    const sia = await person(admin, "Sia Gómez", "sia", run, "standard");
    const noa = await person(admin, "Noa Díaz", "noa", run, "standard");
    await addToUnit(admin, marketing.id, lea.id, "lead");
    await addToUnit(admin, marketing.id, sia.id, "member");
    await addToUnit(admin, design.id, noa.id, "member");

    const serverName = `Company server ${run}`;
    const server = await startFakeDevice(admin, {
      name: serverName,
      projectName: `wze-scratch-${run}`,
      host: "service",
      projectsRoot: root,
      env: { PATH: `${gitShim}:${process.env.PATH ?? ""}` },
    });
    try {
      // Shared with everyone (ADR-0012, Ask first cap): members use it without a grant of their own.
      await ok(
        `PATCH /api/v1/devices/${server.deviceId}`,
        await admin.patch(`/api/v1/devices/${server.deviceId}`, {
          data: { shared: true, shareMaxMode: "default" },
        }),
      );
      // Nobody starts with a folder: the helper's scratch repository leaves the server.
      await server.removeProject();
      await expect
        .poll(async () => (await creationTargets(admin)).some((t) => t.deviceId === server.deviceId), {
          timeout: 30_000,
          message: `${serverName} announces project creation with its folder set up`,
        })
        .toBe(true);
    } catch (err) {
      await server.stop();
      throw err;
    }
    return {
      tag,
      run,
      department,
      marketing,
      design,
      lea,
      sia,
      noa,
      root,
      realRoot: realpathSync(root),
      gitShim,
      server,
      serverName,
    };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    rmSync(gitShim, { recursive: true, force: true });
    throw err;
  }
}

/** `GET /work-projects/creation-targets` as `api`: the devices it may create on. */
export async function creationTargets(
  api: APIRequestContext,
): Promise<Array<{ deviceId: string; name: string; hostKind: string; mine: boolean }>> {
  const body = (await ok(
    "GET /api/v1/work-projects/creation-targets",
    await api.get("/api/v1/work-projects/creation-targets"),
  )) as { devices: Array<{ deviceId: string; name: string; hostKind: string; mine: boolean }> };
  return body.devices;
}

/** Reads a creation until it is no longer pending (60 s at most) and returns it. */
export async function waitCreation(
  api: APIRequestContext,
  creationId: string,
  timeout = 60_000,
): Promise<WorkProjectCreation> {
  let last: WorkProjectCreation | null = null;
  await expect
    .poll(
      async () => {
        const res = await api.get(`/api/v1/work-projects/creations/${creationId}`);
        if (!res.ok()) return `HTTP ${res.status()}`;
        last = WorkProjectCreation.parse(await res.json());
        return last.state;
      },
      { timeout, message: `creation ${creationId} settles` },
    )
    .not.toBe("pending");
  if (!last) throw new Error(`creation ${creationId} was never read`);
  return last;
}

/**
 * Creates an empty team project with its first folder through the one creation path (`POST /work-projects/creations`)
 * and waits until the device made the folder. Returns the settled creation (state `done`).
 */
export async function createProjectOnDevice(
  api: APIRequestContext,
  input: { name: string; parentId: string; deviceId: string },
): Promise<WorkProjectCreation> {
  const started = WorkProjectCreation.parse(
    await ok(
      "POST /api/v1/work-projects/creations",
      await api.post("/api/v1/work-projects/creations", { data: { ...input, source: { kind: "empty" } } }),
    ),
  );
  const done = await waitCreation(api, started.id);
  expect(done.state, `${input.name} is created (error: ${done.error ?? "none"})`).toBe("done");
  return done;
}

/** Archives the team project `unitId` (D-17) as `api`. */
export async function archiveProject(api: APIRequestContext, unitId: string): Promise<void> {
  WorkProjectDetail.parse(
    await ok(
      `POST /api/v1/work-projects/${unitId}/archive`,
      await api.post(`/api/v1/work-projects/${unitId}/archive`),
    ),
  );
}

/** The team project named `name` directly under `parentId`, from the units `api` can read, or undefined. */
export async function projectUnit(
  api: APIRequestContext,
  parentId: string,
  name: string,
): Promise<OrgUnit | undefined> {
  const { units } = OrgUnitList.parse(await ok("GET /api/v1/units", await api.get("/api/v1/units")));
  return units.find((u) => u.kind === "project" && u.parentId === parentId && u.name === name);
}

/**
 * Turns the Work Zone module off (`off: true`) or back on for everyone in `unitId` (ADR-0024: the catalog's deny rows,
 * decided by the resolver).
 */
export async function denyWorkZone(admin: APIRequestContext, unitId: string, off = true): Promise<void> {
  await ok(
    "PUT /api/v1/module-access",
    await admin.put("/api/v1/module-access", {
      data: { module: "work_zone", scopeUnitId: unitId, subject: { kind: "everyone" }, enabled: !off },
    }),
  );
}

/** The organization's allowed Git sites (`GET /work-zone-policy`). */
export async function cloneHosts(admin: APIRequestContext): Promise<string[]> {
  const body = (await ok("GET /api/v1/work-zone-policy", await admin.get("/api/v1/work-zone-policy"))) as {
    allowedCloneHosts: string[];
  };
  return body.allowedCloneHosts;
}

/** Saves the organization's allowed Git sites. */
export async function setCloneHosts(admin: APIRequestContext, hosts: readonly string[]): Promise<void> {
  await ok(
    "PUT /api/v1/work-zone-policy",
    await admin.put("/api/v1/work-zone-policy", { data: { allowedCloneHosts: hosts } }),
  );
}

/** Switches project creation on `deviceId` (Settings › Devices' switch, `projectCreateEnabled`). */
export async function setDeviceProjectCreate(
  api: APIRequestContext,
  deviceId: string,
  enabled: boolean,
): Promise<void> {
  await ok(
    `PATCH /api/v1/devices/${deviceId}`,
    await api.patch(`/api/v1/devices/${deviceId}`, { data: { projectCreateEnabled: enabled } }),
  );
}

// ---------------------------------------------------------------- folders on disk

/** The device-relative folder of a done creation: `{ team, folder }` («team folder» / «project folder»). */
export function folderParts(creation: WorkProjectCreation): { team: string; folder: string } {
  const [team, folder, ...rest] = (creation.folder ?? "").split("/");
  if (!team || !folder || rest.length > 0) throw new Error(`unexpected creation folder ${creation.folder}`);
  return { team, folder };
}

/** Creates `<root>/<team>/<name>` (a folder someone else put there: the device never adopts it, D-04). */
export function occupyFolder(root: string, team: string, name: string): string {
  const dir = join(root, team, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "KEEP.txt"), "Someone else's folder.\n");
  return dir;
}

/** The authors of every commit of the repository at `dir`, oldest first. */
export function commitAuthors(dir: string): string[] {
  expect(existsSync(join(dir, ".git")), `${dir} is a git repository`).toBe(true);
  return execFileSync("git", ["log", "--reverse", "--format=%an <%ae>"], { cwd: dir })
    .toString("utf8")
    .split("\n")
    .filter((l) => l.trim() !== "");
}

// ---------------------------------------------------------------- backstops

/**
 * Collects the text of every JSON response the API sends `page` (from now on). The array fills as the page works; pass
 * it to `scanForPaths`.
 */
export function captureApiJson(page: Page): string[] {
  const captured: string[] = [];
  page.on("response", (res) => {
    if (!res.url().startsWith(API_URL)) return;
    if (!(res.headers()["content-type"] ?? "").includes("json")) return;
    res.text().then(
      (text) => captured.push(text),
      () => undefined,
    );
  });
  return captured;
}

/** What a path leak looks like here: the given roots, the runner's home and the generic home/drive prefixes. */
export function pathNeedles(roots: readonly string[]): string[] {
  const home = homedir();
  const needles = new Set<string>(["/Users/", "/home/", "C:\\", "~/"]);
  for (const r of [...roots, home]) {
    if (!r || r === "/") continue;
    needles.add(r);
    try {
      needles.add(realpathSync(r));
    } catch {
      // A root already removed keeps its given spelling only.
    }
  }
  return [...needles];
}

/** Every needle found in `texts`, as "needle in <where>: …context…" (empty when clean). */
export function findPaths(texts: ReadonlyArray<{ where: string; text: string }>, needles: readonly string[]) {
  const found: string[] = [];
  for (const { where, text } of texts) {
    for (const n of needles) {
      const at = text.indexOf(n);
      if (at < 0) continue;
      found.push(`${JSON.stringify(n)} in ${where}: …${text.slice(Math.max(0, at - 40), at + 60)}…`);
    }
  }
  return found;
}

/**
 * Principle 7 backstop (T-07.22-26-01): returns every path-like needle in the page's text (toasts included), its
 * accessible names and label attributes, and the API JSON captured so far.
 */
export async function scanForPaths(
  page: Page,
  captured: readonly string[],
  roots: readonly string[],
): Promise<string[]> {
  const { text, attributes } = await page.evaluate(() => {
    const attrs: string[] = [];
    for (const el of document.querySelectorAll(
      "[aria-label], [title], [alt], [placeholder], [aria-description]",
    )) {
      for (const name of ["aria-label", "title", "alt", "placeholder", "aria-description"]) {
        const v = el.getAttribute(name);
        if (v) attrs.push(v);
      }
    }
    return { text: document.body.innerText, attributes: attrs.join("\n") };
  });
  return findPaths(
    [
      { where: "page text", text },
      { where: "accessible names", text: attributes },
      ...captured.map((t, i) => ({ where: `API response #${i + 1}`, text: t })),
    ],
    pathNeedles(roots),
  );
}

/** `scanForPaths` as a soft assertion naming the screen. */
export async function expectNoPaths(
  page: Page,
  captured: readonly string[],
  roots: readonly string[],
  screen: string,
): Promise<void> {
  expect
    .soft(await scanForPaths(page, captured, roots), `${screen}: no absolute path reaches the browser`)
    .toEqual([]);
}

/**
 * The developer words D-11 retired from member Work Zone screens (UI-SPEC § 8 and the plain-language backstop).
 * `repository` is checked only where the Git copy is not on screen (`git: true` skips it: "Public repositories from …"
 * is the Git URL hint's own word).
 */
export const OLD_WORDS: readonly RegExp[] = [
  /Supervised/,
  /Auto-accept edits/,
  /Isolated worktree/,
  /Current checkout/,
  /Reasoning effort/,
  /Account: pool/,
  /\brepositor(?:y|ies)\b/i,
];

/** The retired words found in `root`'s visible text and accessible names. */
export async function scanForOldWords(
  page: Page,
  root = "body",
  opts: { git?: boolean } = {},
): Promise<string[]> {
  const text = await page
    .locator(root)
    .first()
    .evaluate((el) => {
      const names = [...el.querySelectorAll("[aria-label], [title]")]
        .map((n) => `${n.getAttribute("aria-label") ?? ""} ${n.getAttribute("title") ?? ""}`)
        .join("\n");
      return `${(el as HTMLElement).innerText}\n${names}`;
    });
  return OLD_WORDS.filter((w) => !(opts.git && w.source.includes("repositor"))).flatMap((w) => {
    const m = text.match(w);
    return m ? [`${w.source}: …${text.slice(Math.max(0, (m.index ?? 0) - 30), (m.index ?? 0) + 40)}…`] : [];
  });
}

/** `scanForOldWords` as a soft assertion naming the screen. */
export async function expectNoOldWords(
  page: Page,
  screen: string,
  root = "body",
  opts: { git?: boolean } = {},
): Promise<void> {
  expect.soft(await scanForOldWords(page, root, opts), `${screen}: no retired Work Zone word`).toEqual([]);
}

// ---------------------------------------------------------------- cleanup

/**
 * Removes the run's team projects (unlinking their folders first), its units, its server and the projects folder.
 * Each step runs even when an earlier one failed; the first error is rethrown at the end.
 */
export async function removeEveryone(
  admin: APIRequestContext,
  everyone: Everyone | null,
  projectUnitIds: readonly string[],
): Promise<void> {
  const errors: unknown[] = [];
  const tidy = async (step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (err) {
      errors.push(err);
    }
  };
  for (const unitId of projectUnitIds) {
    await tidy(async () => {
      const res = await admin.get(`/api/v1/work-projects/${unitId}`);
      if (res.status() === 404) return;
      const detail = WorkProjectDetail.parse(await res.json());
      // An archived project takes no change of its folders (D-17): restore it before unlinking them.
      if (detail.archived) {
        await ok(
          `POST /api/v1/work-projects/${unitId}/restore`,
          await admin.post(`/api/v1/work-projects/${unitId}/restore`),
        );
      }
      await removeTeamProject(admin, { unitId, parentId: detail.parentId, ownParent: false });
    });
  }
  if (everyone) {
    for (const unit of [everyone.marketing, everyone.design, everyone.department]) {
      await tidy(async () => {
        const res = await admin.delete(`/api/v1/units/${unit.id}`);
        if (!res.ok() && res.status() !== 404) {
          throw new Error(`DELETE /api/v1/units/${unit.id}: HTTP ${res.status()} ${await errorCode(res)}`);
        }
      });
    }
    await tidy(() => everyone.server.stop());
    rmSync(everyone.root, { recursive: true, force: true });
    rmSync(everyone.gitShim, { recursive: true, force: true });
  }
  if (errors.length > 0) throw errors[0];
}
