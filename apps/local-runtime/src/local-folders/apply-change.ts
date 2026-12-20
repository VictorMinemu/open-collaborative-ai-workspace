import type { FolderSelectionChoice } from "@ocw/contracts/folder-native";
import type { ComparedEntry, LocalFile } from "./compare-local.js";
import { localFile, localProof, matchesData } from "./compare-local.js";
import { loadJournal } from "./journal.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import { commitFolderChange, type FolderLock } from "./writer.js";

export interface SelectionEntry {
  entry: ComparedEntry;
  choice: FolderSelectionChoice;
  copy: LocalFile | null;
}
export type CreatedDirectories = Map<string, string>;

function requireMatch(value: unknown): asserts value {
  if (!value) throw new FolderFault("conflict");
}

/** Only an earlier successful entry from the same selection can account
 * for a longer prefix. A concurrent directory never becomes trusted. */
async function verified(volume: FolderVolume, expected: LocalFile, created: CreatedDirectories) {
  const live = await localFile(volume, expected.path);
  if (matchesData(localProof(live), localProof(expected))) return live;
  requireMatch(!expected.file && !live.file && live.parent);
  const parts = expected.path.split("/"),
    actual = live.parent.split("/"),
    prior = expected.parent ? expected.parent.split("/") : [];
  requireMatch(actual.length > prior.length && actual.slice(0, prior.length).join("/") === expected.parent);
  for (let i = prior.length; i < actual.length; i++) {
    requireMatch(created.get(parts.slice(0, i + 1).join("/")) === actual.slice(0, i + 1).join("/"));
  }
  return live;
}
export async function checkSelectionEntry(
  volume: FolderVolume,
  selected: SelectionEntry,
  created: CreatedDirectories,
) {
  const { entry, copy } = selected;
  requireMatch(entry.saved);
  const saved = await verified(volume, entry.saved, created);
  const target = copy ?? entry.destination;
  return { saved, destination: target ? await verified(volume, target, created) : null };
}
interface Transition {
  volume: FolderVolume;
  lock: FolderLock;
  vault: string;
  scope: string;
  check: () => boolean;
  permit: () => Promise<boolean>;
  created: CreatedDirectories;
}
async function write(ctx: Transition, id: string, pin: LocalFile, text: string | null, mode?: number) {
  const { volume, lock, vault, scope, permit, check } = ctx;
  const before = pin.file
    ? { kind: "existing" as const, sha256: pin.file.sha256 }
    : { kind: "absent" as const };
  const result = await commitFolderChange(
    volume,
    vault,
    {
      id,
      path: pin.path,
      before,
      text,
      scope,
      parent: pin.parent,
      ...(pin.file ? { identity: pin.identity!, beforeMode: pin.file.mode } : {}),
      ...(mode !== undefined ? { mode } : {}),
    },
    permit,
    { lock, createParents: !pin.file && pin.path.includes("/"), check },
  );
  requireMatch(result === "applied");
  if (pin.file || text === null) return;
  const j = await loadJournal(vault, id);
  requireMatch(j && j.scope === scope && j.candidate && j.phase === "receipted" && j.after === sha256(text));
  const parts = pin.path.split("/"),
    ids = j.parent ? j.parent.split("/") : [];
  for (let i = pin.parent ? pin.parent.split("/").length : 0; i < ids.length; i++) {
    ctx.created.set(parts.slice(0, i + 1).join("/"), ids.slice(0, i + 1).join("/"));
  }
  return { identity: j.candidate, sha256: j.after, parent: j.parent, mode: j.mode };
}

export async function applyChange(ctx: Transition, selection: SelectionEntry, writes: string[]) {
  const { entry, choice } = selection;
  const { change } = entry.item;
  const { saved, destination } = await checkSelectionEntry(ctx.volume, selection, ctx.created);
  if (choice.decision === "keep") return "kept" as const;
  const id = writes[0];
  requireMatch(id);
  if (choice.decision === "copy") {
    requireMatch(destination && !destination.file && entry.returned !== null);
    await write(ctx, id, destination, entry.returned, 0o600);
  } else if (change.kind === "renamed") {
    requireMatch(destination && !destination.file && choice.remove && entry.returned !== null && writes[1]);
    const landed = await write(ctx, id, destination, entry.returned, change.after.mode);
    requireMatch(landed);
    // Never remove the source unless the paired destination still names our
    // publication. A lost second step leaves both names for a fresh comparison.
    const intact = async () => {
      const actual = await localFile(ctx.volume, destination.path);
      return (
        actual.identity === landed.identity &&
        actual.parent === landed.parent &&
        actual.file?.sha256 === landed.sha256 &&
        actual.file.mode === landed.mode
      );
    };
    requireMatch(await intact());
    await write(
      { ...ctx, permit: async () => (await ctx.permit()) && (await intact()) },
      writes[1],
      saved,
      null,
    );
    requireMatch(await intact());
  } else {
    requireMatch(choice.remove === (change.kind === "removed"));
    await write(ctx, id, saved, entry.returned, change.after?.mode);
  }
  return "applied" as const;
}
