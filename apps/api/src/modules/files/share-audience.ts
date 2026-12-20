import {
  canonicalJson,
  FILE_SHARE_LIMITS,
  type FileShareSubject,
  ReviewIdentity,
  ReviewLabel,
  reviewChoices,
  reviewMemberDetail,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sha256Hex } from "../../lib/crypto";
import { sharingChannelReaders, sharingChannels } from "../chat";
import { sharePrincipals, sharingDirectory, sharingPeople, sharingTeam } from "../organization";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";
import { smaller } from "./shared-folders";

export async function shareChoices(ctx: FilesRouteCtx, tx: Tx) {
  const owner = tenantOf(tx).userId;
  if (!owner) throw fileNotFound();
  const directory = await sharingDirectory(ctx.core, tx, owner);
  if (!directory) throw fileNotFound();
  return { ...directory, channels: await sharingChannels(ctx.access, tx, owner) };
}

/** Channel membership is a reader decision, team membership is direct and explicit. Bots are never recipients. */
export async function approvedAudience(ctx: FilesRouteCtx, tx: Tx, subject: FileShareSubject) {
  const owner = tenantOf(tx).userId;
  if (!owner) throw fileNotFound();
  const { kind, id } = subject;
  const group = kind === "team" ? await sharingTeam(tx, id) : null;
  if (kind === "team" && !group) throw fileNotFound();
  const people = await sharingPeople(tx, owner, kind === "person" ? [id] : group?.members.map((m) => m.id));
  const channel =
    kind === "channel"
      ? await sharingChannelReaders(
          ctx.core,
          tx,
          owner,
          id,
          people.map((p) => p.id),
        )
      : null;
  if (kind === "channel" && !channel) throw fileNotFound();
  const stamps = new Map((channel ?? group)?.members.map((member) => [member.id, member.stamp]));
  const candidates = people.filter((p) => kind === "person" || stamps.has(p.id));
  const gate = await sharePrincipals(
    ctx.core,
    tx,
    owner,
    candidates.map((p) => p.id),
    group?.team,
  );
  if (!gate.allowed || !candidates.length || gate.readers.size !== candidates.length) throw fileNotFound();
  if (candidates.length > FILE_SHARE_LIMITS.people) throw smaller();
  const name = ReviewLabel.safeParse(channel?.name ?? group?.team.name ?? candidates[0]?.name);
  if (!name.success) throw fileNotFound();
  for (const { id, name } of candidates)
    if (!ReviewIdentity.safeParse({ id, name }).success) throw fileNotFound();
  const readers = reviewChoices(candidates, reviewMemberDetail);
  // Reproduce the selected label within the same allowed directory as the picker.
  // An extra namesake outside this selection must never be listed as a new reader.
  const directory = kind === "channel" ? null : await sharingDirectory(ctx.core, tx, owner);
  const visible =
    kind === "channel"
      ? await sharingChannels(ctx.access, tx, owner)
      : kind === "team"
        ? directory?.teams
        : directory?.people;
  const selected = visible?.find((entry) => entry.id === id);
  if (!selected || selected.name !== name.data) throw fileNotFound();
  const subjectDetail = selected.detail;
  const members = candidates.map((p) => ({
    id: p.id,
    stamp: sha256Hex(
      canonicalJson([
        subject,
        name.data,
        subjectDetail ?? null,
        p.id,
        p.name,
        p.stamp,
        stamps.get(p.id) ?? null,
      ]),
    ),
  }));
  return { subjectName: name.data, subjectDetail, readers, members };
}
