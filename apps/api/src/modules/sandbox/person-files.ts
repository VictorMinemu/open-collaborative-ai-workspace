import { createHash } from "node:crypto";
import { Id, SANDBOX_LIMITS, SandboxFilePath } from "@ocw/contracts";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import { type SandboxdClient, SandboxdRefusedError } from "./client";
import { CALL_TIMEOUT_MS, filesBotFor, fromSandboxd, TRANSFER_TIMEOUT_MS } from "./files";

/**
 * A person-scoped reader of a bot's sandbox files (07.25-05; D-02, D-03, D-31, D-37) for modules that have no request:
 * the sandbox arm of the Files page's file reference resolver (plan 14: the Files page, Ask, the preview token).
 *
 * - The decision is the people's Sandbox tab's, never a second rule: `filesBotFor` (`sandbox/files.ts`) loads the bot
 *   and asks the resolver for `sandbox.files` as `actor.userId`, inside the actor's own `withTenant` (never a system
 *   context). The tenant transaction holds only the decision; sandboxd is called after it, as the routes' `decided()`.
 * - An unknown bot, a refused bot, a missing file, a folder and an invalid path all answer `null`, so nobody learns a
 *   bot or a file exists; nothing reaches sandboxd before the decision allows.
 * - Reads go through sandboxd's network-none files helper, which serves a stopped sandbox: a read never starts the
 *   bot's shell (no `ensure`).
 * - sandboxd failing (unreachable, busy, timeout) is not "gone": it surfaces as the module's fixed refusal
 *   (`fromSandboxd`), never as `null`.
 * - A read writes no event row (D-37) and nothing here logs a path or content.
 */

/** Who reads: an organization member, supplied by the caller from an authenticated request or a verified token. */
export interface PersonFilesActor {
  organizationId: string;
  userId: string;
}

/** A file in a bot's sandbox workspace (a workspace-relative path; never an absolute host path). */
export interface SandboxFileRef {
  agentId: string;
  path: string;
}

export interface SandboxPersonFileStat {
  path: string;
  name: string;
  size: number;
  modifiedAt: string;
}

export type SandboxPersonFileRead =
  | {
      kind: "file";
      name: string;
      size: number;
      modifiedAt: string;
      /** Lowercase sha256 hex of exactly `bytes`. */
      version: string;
      bytes: Buffer;
    }
  | { kind: "too_large"; size: number };

export interface SandboxPersonFiles {
  chunk(
    actor: PersonFilesActor,
    ref: SandboxFileRef,
    offset: number,
    length: number,
  ): Promise<{ size: number; bytes: Buffer } | null>;

  /** The file's facts, or null (unknown or refused bot, missing file, a folder, an invalid path). */
  stat(actor: PersonFilesActor, ref: SandboxFileRef): Promise<SandboxPersonFileStat | null>;
  /**
   * The file's bytes and version, `too_large` (without downloading) when it is over `maxBytes` (capped at the upload
   * limit), or null exactly where `stat` is null.
   */
  read(
    actor: PersonFilesActor,
    ref: SandboxFileRef,
    opts: { maxBytes: number },
  ): Promise<SandboxPersonFileRead | null>;
}

/** sandboxd's "there is nothing here for you" (a gone file or a path its real tree refuses) → null. */
function isGone(err: unknown): boolean {
  return err instanceof SandboxdRefusedError && (err.code === "not_found" || err.code === "invalid_path");
}

export function createPersonFiles(
  core: Core,
  client: SandboxdClient,
  perms: PermissionService,
): SandboxPersonFiles {
  /** The decided target and the validated path, or null; no sandboxd call happens before this answers. */
  async function decided(actor: PersonFilesActor, ref: SandboxFileRef) {
    const path = SandboxFilePath.safeParse(ref.path);
    if (!path.success || !Id.safeParse(ref.agentId).success) return null;
    const bot = await core.db.withTenant(
      { organizationId: actor.organizationId, userId: actor.userId },
      (tx) => filesBotFor(perms, tx, actor.userId, ref.agentId),
    );
    if (!bot) return null;
    return { target: { orgId: actor.organizationId, agentId: bot.id }, path: path.data };
  }

  async function statOf(d: NonNullable<Awaited<ReturnType<typeof decided>>>) {
    try {
      const entry = await client.call(
        "filesStat",
        { target: d.target, path: d.path },
        { timeoutMs: CALL_TIMEOUT_MS },
      );
      if (entry.kind !== "file") return null;
      return { path: entry.path, name: entry.name, size: entry.size ?? 0, modifiedAt: entry.modifiedAt };
    } catch (err) {
      if (isGone(err)) return null;
      throw fromSandboxd(err);
    }
  }

  return {
    async chunk(actor, ref, offset, length) {
      const d = await decided(actor, ref);
      if (!d) return null;
      try {
        const result = await client.call(
          "filesChunk",
          { ...d, offset, length },
          { timeoutMs: CALL_TIMEOUT_MS },
        );
        return { size: result.size, bytes: Buffer.from(result.data, "base64") };
      } catch (err) {
        if (isGone(err)) return null;
        throw fromSandboxd(err);
      }
    },
    async stat(actor, ref) {
      const d = await decided(actor, ref);
      return d ? statOf(d) : null;
    },

    async read(actor, ref, opts) {
      if (!Number.isInteger(opts.maxBytes) || opts.maxBytes < 0) {
        throw new TypeError("maxBytes must be a non-negative integer");
      }
      const maxBytes = Math.min(opts.maxBytes, SANDBOX_LIMITS.uploadMaxBytes);
      const d = await decided(actor, ref);
      if (!d) return null;
      const entry = await statOf(d);
      if (!entry) return null;
      if (entry.size > maxBytes) return { kind: "too_large", size: entry.size };
      let file: { data: string };
      try {
        file = await client.call(
          "filesDownload",
          { target: d.target, path: d.path },
          { timeoutMs: TRANSFER_TIMEOUT_MS },
        );
      } catch (err) {
        if (isGone(err)) return null;
        throw fromSandboxd(err);
      }
      const bytes = Buffer.from(file.data, "base64");
      // The file may have grown between the stat and the download.
      if (bytes.length > maxBytes) return { kind: "too_large", size: bytes.length };
      return {
        kind: "file",
        name: entry.name,
        size: bytes.length,
        modifiedAt: entry.modifiedAt,
        version: createHash("sha256").update(bytes).digest("hex"),
        bytes,
      };
    },
  };
}
