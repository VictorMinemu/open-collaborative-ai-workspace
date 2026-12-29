import type { CardFile, CardListEntry } from "@ocw/contracts";
import { skillVersions } from "@ocw/db";
import { inArray } from "drizzle-orm";
import {
  type CardFileProvider,
  type CardReader,
  cardFact,
  cardMarkdown,
  cardTitle,
} from "../../lib/file-card";
import { effectiveSkillsForUser } from "./access";
import { listSkillVersionFiles } from "./files";
import { skillDetail } from "./skill-detail";

async function visible({ tx, userId, req, perms }: CardReader) {
  if (!(await perms.can(req, tx, "skill.use"))) return [];
  const effective = (await effectiveSkillsForUser(tx, { userId })).filter((e) => !e.hiddenBy);
  if (!effective.length) return [];
  const versions = await tx
    .select({ id: skillVersions.id, seq: skillVersions.seq, version: skillVersions.semver })
    .from(skillVersions)
    .where(
      inArray(
        skillVersions.id,
        effective.map((e) => e.versionId),
      ),
    );
  const byId = new Map(versions.map((v) => [v.id, v]));
  return effective
    .flatMap((e) => {
      const v = byId.get(e.versionId);
      return v ? [{ ...e, version: v.version, seq: v.seq }] : [];
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}
async function describeForFiles(reader: CardReader): Promise<CardListEntry[]> {
  return (await visible(reader)).map((e) => ({
    id: e.skillId,
    title: cardTitle(e.title),
    kind: "skill",
    ref: { root: "skill-card", id: e.skillId, agentId: reader.agentId },
    trailing: { kind: "version", value: e.version },
  }));
}
async function cardOf(reader: CardReader, id: string): Promise<CardFile | null> {
  const { tx, userId, perms } = reader;
  const item = (await visible(reader)).find((s) => s.skillId === id);
  if (!item) return null;
  const detail = await skillDetail(tx, perms, { viewerId: userId, skillId: id, seq: item.seq });
  const files = await listSkillVersionFiles(tx, item.versionId);
  const label =
    detail.viewer.pinnedVersion?.seq === item.seq
      ? "Pinned"
      : detail.stable?.seq === item.seq
        ? "Stable"
        : "Candidate";
  return {
    kind: "skill",
    id,
    title: cardTitle(item.title),
    scope: cardTitle(detail.scope.unitName ?? detail.scope.projectName ?? detail.scope.kind),
    // A catalog skill has no owner: its publisher is OCW (07.45 D-07).
    owner: cardTitle(detail.owner?.name ?? "Tandem"),
    version: item.version,
    versionId: item.versionId,
    seq: item.seq,
    label,
    description: cardFact(detail.description),
    required: item.mandatory,
    allowedTools: detail.facts.allowedTools.map(cardTitle),
    files: files.map((f) => f.path),
    body: cardFact(detail.body),
  };
}
export const skillCardFiles: CardFileProvider = {
  describeForFiles,
  cardOf,
  async textOf(reader, id) {
    const card = await cardOf(reader, id);
    return card ? cardMarkdown(card) : null;
  },
};
