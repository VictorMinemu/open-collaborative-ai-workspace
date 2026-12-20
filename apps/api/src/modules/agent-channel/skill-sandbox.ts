import { BUILTIN_TOOLS, isSkillPath, rewriteDeliveredSkillMd, SandboxFilePath } from "@ocw/contracts";
import type { Core } from "../../core";
import { HttpError } from "../../lib/errors";
import { loadSkillVersionFiles, SkillStorageUnavailableError, type SkillVersionFile } from "../skills";
import type { CellPrincipal } from "./auth";
import { runSandboxCall } from "./sandbox";
import type { SkillReadDeps } from "./skills";

/**
 * Phase 07.27-29 (D-22, D-48; SKL-05): `ocw_skill_read { toSandbox: true }` copies a store skill (or one of its files)
 * into the bot's own sandbox, so the bot runs its scripts there and never in the cell. The read route decides the skill
 * (audience, cap, claim as side-effecting: a tainted turn never copies) and then calls this once.
 *
 * One `runSandboxCall` of the `ocw_sandbox_write` kind (the only writer of the bot's workspace): the call is decided like
 * every sandbox write (the bot's sandbox and the organization's switch, the tool on the turn, the turn's budget of 40,
 * 07.5 approvals over `{ skill, versionId, file? }`, the organization's cap), counts once whatever the file count, and is
 * audited `sandbox.skill_copied` with ids, counts and bytes only (never a path, a name or content). Every file goes with
 * `filesWrite` mode `overwrite` under the fixed `.skills/<name>/` prefix (text as UTF-8, binaries as base64), so
 * sandboxd's helper writes regular, non-executable files and nothing outside the prefix changes. Each path is a stored
 * `SkillPath` (re-checked) under that prefix, re-checked as a `SandboxFilePath` before anything is sent. `SKILL.md` goes
 * as the bot reads it (`rewriteDeliveredSkillMd`: no `allowed-tools`, hooks or model keys).
 *
 * The version's files are read first, in their own transaction as the turn's human (RLS: the files of a version the
 * human may not read are none), so a storage failure answers 503 `storage_unavailable` before any sandbox decision and
 * never marks the bot's container as failed.
 */

export interface SkillSandboxCopy {
  /** Always `/workspace/.skills/<name>/`. */
  dir: string;
  files: number;
  bytes: number;
}

interface Write {
  path: string;
  content: string;
  encoding: "utf8" | "base64";
  size: number;
}

const storageUnavailable = () =>
  new HttpError(503, "storage_unavailable", "File storage is not set up on this server");

/** One stored file → its write under `dir` (the path re-checked twice; never sent when either check fails). */
function writeOf(dir: string, f: SkillVersionFile): Write {
  const path = `${dir}/${f.path}`;
  if (!isSkillPath(f.path) || !SandboxFilePath.safeParse(path).success) {
    throw new Error("skills: a stored skill path is not a sandbox path");
  }
  if (f.kind === "binary") {
    return {
      path,
      content: Buffer.from(f.content).toString("base64"),
      encoding: "base64",
      size: f.content.byteLength,
    };
  }
  const stored = Buffer.from(f.content).toString("utf8");
  const text = f.path === "SKILL.md" ? rewriteDeliveredSkillMd(stored) : stored;
  return { path, content: text, encoding: "utf8", size: Buffer.byteLength(text, "utf8") };
}

export async function copySkillToSandbox(
  core: Core,
  deps: SkillReadDeps,
  cell: CellPrincipal,
  p: {
    eventId: string;
    agentId: string;
    /** The turn's human: the files are read as them. */
    userId: string;
    skillId: string;
    name: string;
    versionId: string;
    /** One file of the version (D-22); the whole skill when absent. */
    file?: string;
  },
): Promise<SkillSandboxCopy> {
  const dir = `.skills/${p.name}`;
  let stored: SkillVersionFile[];
  try {
    stored = await core.db.withTenant({ organizationId: cell.organizationId, userId: p.userId }, (tx) =>
      loadSkillVersionFiles(tx, deps.skills.ctx.storage, p.versionId),
    );
  } catch (err) {
    if (err instanceof SkillStorageUnavailableError) throw storageUnavailable();
    throw err;
  }
  const chosen = p.file === undefined ? stored : stored.filter((f) => f.path === p.file);
  // The route resolved the version and the file in its own transaction; nothing to copy means it changed under it.
  if (chosen.length === 0) throw storageUnavailable();
  const writes = chosen.map((f) => writeOf(dir, f));
  const bytes = writes.reduce((n, w) => n + w.size, 0);
  const ids = { skillId: p.skillId, versionId: p.versionId };

  return runSandboxCall(
    core,
    {
      perms: deps.perms,
      toolApproval: deps.toolApproval,
      client: deps.sandboxClient,
      ...(deps.sandboxBudgets ? { budgets: deps.sandboxBudgets } : {}),
    },
    cell,
    {
      tool: BUILTIN_TOOLS.sandboxWrite,
      body: { eventId: p.eventId, agentId: p.agentId },
      // What an approval binds: the skill's name and version (and the one file), never the content.
      args: { skill: p.name, versionId: p.versionId, ...(p.file !== undefined ? { file: p.file } : {}) },
      stepInput: { path: dir },
      auditAction: "sandbox.skill_copied",
      auditIds: ids,
      failureAudit: (reason) => ({ reason, ...ids }),
      call: async (client, target) => {
        for (const w of writes) {
          await client.call("filesWrite", {
            target,
            turnId: p.eventId,
            path: w.path,
            content: w.content,
            encoding: w.encoding,
            mode: "overwrite",
          });
        }
        return null;
      },
      finish: async () => ({
        response: { dir: `/workspace/${dir}/`, files: writes.length, bytes },
        stepResult: { size: bytes },
        audit: { ...ids, files: writes.length, bytes },
      }),
    },
  );
}
