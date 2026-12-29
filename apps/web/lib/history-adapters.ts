"use client";
import {
  MemoryRevision,
  MemoryRevisionList,
  type SandboxTurnChange,
  SavedFile,
  SavedRevisionsAnswer,
  SavedRevisionText,
  SkillVersionView,
} from "@ocw/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { FileItem, ViewerLocator } from "./file-actions";
import { parseSkillFileRef } from "./file-refs";
import { actorLabel, revisionOpLabel } from "./memory-edit";
import { useMemoryFile, useRestoreMemoryRevision } from "./memory-queries";
import {
  arrayOf,
  readSkillFile,
  rollbackMutationOptions,
  useSkill,
  useSkillVersions,
} from "./skills-queries";
import { fetchSandboxTurns, fetchSnapshotFile, restoreSandboxFiles } from "./snapshot-queries";

export interface HistoryEntry {
  version: string;
  name: string;
  when: string;
  what: string;
  who: string;
  counts?: { added: number; removed: number };
  approvedBy?: string;
  change?: SandboxTurnChange;
  canRestore?: boolean;
}
interface HistoryPage {
  entries: HistoryEntry[];
  next: number | null;
}
type Version = number | string | null;
export interface HistoryAdapter {
  list: (cursor: number | null, signal: AbortSignal) => Promise<HistoryPage>;
  earlier: (row: HistoryEntry, signal: AbortSignal) => Promise<string>;
  restore?: (row: HistoryEntry, ifVersion: Version, acknowledge?: boolean) => Promise<unknown>;
}
export function savedHistoryAdapter(id: string): HistoryAdapter {
  const base = "/api/v1/files/saved/" + encodeURIComponent(id);
  return {
    async list(cursor, signal) {
      const { revisions, nextCursor } = await api.get(
        base + "/revisions" + (cursor ? "?cursor=" + cursor : ""),
        { schema: SavedRevisionsAnswer, signal },
      );
      return {
        entries: revisions.map((r) => ({
          version: String(r.version),
          name: "v" + r.version,
          what: r.version === 1 ? "Created" : "Changed",
          when: r.createdAt,
          who: "you",
          counts: { added: r.added, removed: r.removed },
        })),
        next: nextCursor,
      };
    },
    async earlier(row, signal) {
      return (await api.get(base + "/revisions/" + row.version, { schema: SavedRevisionText, signal }))
        .content;
    },
    restore: (row, ifVersion, acknowledge) =>
      api.post(base + "/restore", {
        body: {
          ifVersion,
          version: Number(row.version),
          ...(acknowledge ? { acknowledgeSecrets: true } : {}),
        },
        schema: SavedFile,
      }),
  };
}

export function memoryHistoryAdapter(
  fileId: string,
  write: HistoryAdapter["restore"],
  version: Version,
): HistoryAdapter {
  const base = "/api/v1/memory/files/" + encodeURIComponent(fileId) + "/revisions";
  return {
    async list(_cursor, signal) {
      const { revisions } = await api.get(base, { schema: MemoryRevisionList, signal });
      const entries = revisions.map((r, i) => ({
        version: String(r.version),
        name: "v" + r.version,
        what: revisionOpLabel(r, revisions[i + 1]),
        who: actorLabel(r.author),
        when: r.createdAt,
        counts: { added: r.linesAdded, removed: r.linesRemoved },
        approvedBy: r.approvedBy?.displayName,
      }));
      return { entries: entries.filter((r) => r.version !== String(version)), next: null };
    },
    async earlier(row, signal) {
      return (await api.get(base + "/" + row.version, { schema: MemoryRevision, signal })).content;
    },
    ...(write ? { restore: write } : {}),
  };
}

export function skillHistoryAdapter(
  skillId: string,
  path: string,
  shown: number | "working",
  rollback: HistoryAdapter["restore"],
): HistoryAdapter {
  const url = "/api/v1/skills/" + encodeURIComponent(skillId) + "/versions?path=" + encodeURIComponent(path);
  return {
    async list(_cursor, signal) {
      const versions = await api.get(url, { schema: arrayOf(SkillVersionView), signal });
      const entries = versions
        .filter((v) => v.seq !== shown)
        .map((v) => ({
          version: String(v.seq),
          name: v.version,
          when: v.createdAt,
          // A catalog version is authored by nobody: its publisher is OCW (07.45 D-07).
          who: (v.author.agent ?? v.author.user)?.name ?? "Tandem",
          what: v.labels.includes("stable")
            ? "Stable"
            : v.labels.includes("candidate")
              ? "Candidate"
              : "Version",
          canRestore: !v.labels.includes("stable"),
        }));
      return { entries, next: null };
    },
    async earlier(row, signal) {
      const file = await readSkillFile(skillId, Number(row.version), path, signal);
      if (file.text === undefined || file.nextOffset !== undefined)
        throw new Error("Skill file is not available as text");
      return file.text;
    },
    ...(rollback ? { restore: rollback } : {}),
  };
}

export function sandboxHistoryAdapter(agentId: string, path: string, name: string): HistoryAdapter {
  return {
    async list(_cursor, signal) {
      const { turns } = await fetchSandboxTurns(agentId, path, signal);
      return {
        entries: turns.map((turn) => ({
          version: turn.eventId,
          name: "Before " + name + "’s turn",
          when: turn.createdAt,
          what: turn.change?.hasCopy ? "" : "No earlier copy kept",
          who: "",
          change: turn.change,
          canRestore: !!turn.change?.hasCopy,
        })),
        next: null,
      };
    },
    async earlier(row, signal) {
      const bytes = await fetchSnapshotFile(agentId, row.version, row.change?.path ?? path, signal);
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    },
    restore(row, ifVersion) {
      if (!row.change?.hasCopy || typeof ifVersion !== "string") throw new Error("Missing current digest");
      return restoreSandboxFiles(agentId, row.version, [{ ...row.change, sha256: ifVersion }]);
    },
  };
}

/** One query strategy per owning module. The activity view and Files use the exact same snapshot transport. */
export function useHistoryAdapter(item: FileItem<ViewerLocator>, version: Version) {
  const qc = useQueryClient();
  const { root, ref, agentId } = item.locator;
  const slash = ref.indexOf("/");
  const memory = useMemoryFile(
    root === "memory" ? ref.slice(0, slash) : null,
    root === "memory" ? ref.slice(slash + 1) : null,
  );
  const write = useRestoreMemoryRevision();
  const skill = root === "skill" ? parseSkillFileRef(ref) : null;
  const details = useSkill(skill?.skillId ?? null);
  const maintainer = details.data?.viewer.maintainer === true;
  const versions = useSkillVersions(skill?.skillId ?? null, maintainer);
  const rollback = useMutation(rollbackMutationOptions(qc));
  if (root === "memory") {
    const file = memory.data;
    if (!file) return { pending: memory.isPending, retry: memory.refetch };
    return {
      adapter: memoryHistoryAdapter(
        file.id,
        file.viewerCan.includes("write")
          ? (row, ifVersion) =>
              write.mutateAsync({
                fileId: file.id,
                expectedVersion: Number(ifVersion),
                version: Number(row.version),
              })
          : undefined,
        version,
      ),
    };
  }
  if (skill)
    return {
      adapter: skillHistoryAdapter(
        skill.skillId,
        skill.path,
        skill.version,
        maintainer && versions.data
          ? (row) =>
              rollback.mutateAsync({ skillId: skill.skillId, seq: Number(row.version), version: row.name })
          : undefined,
      ),
    };
  if (root === "sandbox" && agentId)
    return { adapter: sandboxHistoryAdapter(agentId, ref, item.agent?.name ?? "The agent") };
  if (root === "saved") return { adapter: savedHistoryAdapter(ref) };
  return {};
}
