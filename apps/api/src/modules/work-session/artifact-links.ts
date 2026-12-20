import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  canonicalJson,
  isAiChatKind,
  SessionArtifactLink,
  type SessionArtifactLinkRequest,
  SessionArtifactRedeemQuery,
  WorkLaunchSource,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { HttpError, notFound } from "../../lib/errors";
import { resolveAiWorkOrigin } from "../ai-chat";
import { resolveWorkOrigin } from "../chat";
import { type ArtifactAccess, currentArtifactAccess } from "./artifact-access";

type Deps = Parameters<typeof currentArtifactAccess>[1];
type Action = SessionArtifactLinkRequest["action"];
type Notice = { messageId: string; generation: string } | { messageId: string; revision: number };
const unavailable = () => notFound("Session artifact unavailable");

// Read the immutable notice binding. Chat owns the viewer check, including
// thread roots, membership generations and the original AI launch message.
export async function resultSource(tx: Tx, { core }: Deps, file: ArtifactAccess, ref: Notice) {
  const {
    rows: [card],
  } = await tx.execute<{
    source_kind: string;
    conversation_id: string;
    thread_root_id: string | null;
    generation: string;
    version: number;
    launch_message_id: string | null;
    launch_generation: string | null;
    launch_version: number | null;
  }>(sql`select r.source_kind,r.conversation_id,r.thread_root_id,r.generation,r.version,
      r.launch_message_id,r.launch_generation,o.version as launch_version
    from app.work_result_cards r join app.messages m
      on (m.organization_id,m.conversation_id,m.id)=(r.organization_id,r.conversation_id,r.message_id)
    left join app.work_launch_origins o
      on (o.organization_id,o.work_session_id,o.conversation_id,o.message_id,o.generation,o.source_kind)
        =(r.organization_id,r.work_session_id,r.conversation_id,r.launch_message_id,r.launch_generation,r.source_kind)
      and o.retired_at is null
    where r.message_id=${ref.messageId} and r.retired_at is null
      and r.work_session_id=${file.sessionId} and r.initiator_id=${file.publisherId}
      and r.artifact_id=${file.item.artifactId} and r.artifact_version=${file.item.version}
      and m.deleted_at is null and m.author_kind='system' and m.author_id is null
      and m.status='sent' and m.body='Work Zone update' and m.thread_id is not distinct from r.thread_root_id`);
  if (!card || ("generation" in ref ? card.generation !== ref.generation : card.version !== ref.revision))
    throw unavailable();
  const result = WorkLaunchSource.safeParse({
    kind: card.source_kind,
    conversationId: card.conversation_id,
    ...(card.thread_root_id ? { threadRootId: card.thread_root_id } : {}),
  });
  if (!result.success) throw unavailable();
  const source = result.data;
  const intent = { kind: "read", messageId: ref.messageId } as const;
  const ai = isAiChatKind(source.kind);
  const notice = ai
    ? await resolveAiWorkOrigin(core, tx, source, intent)
    : await resolveWorkOrigin(core, tx, source, intent);
  if (notice.messageId !== ref.messageId) throw unavailable();
  let launch = null;
  if (ai) {
    if (!card.launch_version || !card.launch_message_id || !card.launch_generation) throw unavailable();
    const start = await resolveAiWorkOrigin(core, tx, source, {
      kind: "read",
      messageId: card.launch_message_id,
    });
    if (start.messageId !== card.launch_message_id) throw unavailable();
    launch = {
      messageId: start.messageId,
      generation: card.launch_generation,
      version: card.launch_version,
      revision: start.revision,
    };
  }
  return {
    source,
    messageId: ref.messageId,
    generation: card.generation,
    version: card.version,
    revision: notice.revision,
    launch,
  };
}

// Use separate one-way digests for lookup and verification. The UUIDv8
// lookup key can be audited without storing any part of the raw token.
function linkId(token: string) {
  const hex = sha256Hex(`session-artifact-lookup-v1:${token}`);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

async function binding(
  tx: Tx,
  deps: Deps,
  token: string,
  sessionId: string,
  artifactId: string,
  version: number,
  action: Action,
  ref?: Notice,
) {
  const { userId, organizationId, sessionId: login } = tenantOf(tx);
  if (!userId || !login) throw unavailable();
  const access = await currentArtifactAccess(tx, deps, sessionId, artifactId, version);
  if (!access || (action === "download" && (!access.item.canDownload || !access.downloadRuleId)))
    throw unavailable();
  const origin = ref ? await resultSource(tx, deps, access, ref) : null;
  const hash = sha256Hex(
    canonicalJson([
      "session-artifact-link-v1",
      token,
      organizationId,
      userId,
      login,
      sessionId,
      artifactId,
      version,
      access.publisherId,
      action,
      access.shareId,
      access.generation,
      action === "download" ? access.downloadRuleId : null,
      origin,
    ]),
  );
  return { hash, access, origin };
}

export async function issueArtifactLink(
  tx: Tx,
  deps: Deps,
  sessionId: string,
  artifactId: string,
  input: SessionArtifactLinkRequest,
) {
  const token = randomBytes(48).toString("base64url");
  const { hash, access, origin } = await binding(
    tx,
    deps,
    token,
    sessionId,
    artifactId,
    input.version,
    input.action,
    input.origin,
  );
  const {
    rows: [row],
  } = await tx.execute<{ deadline: string | null }>(sql`
    select app.issue_session_artifact_link(${linkId(token)},${sessionId},${artifactId},${input.version},
      ${access.shareId},${access.generation},${hash},${input.action},${access.item.expiresAt},
      ${origin?.messageId ?? null},${origin?.generation ?? null},${origin?.version ?? null}) as deadline`);
  if (!row?.deadline || new Date(row.deadline).getTime() <= Date.now()) throw unavailable();
  return SessionArtifactLink.parse({
    url: `/api/v1/work-artifacts/redeem?token=${token}`,
    expiresAt: new Date(row.deadline).toISOString(),
  });
}

// Use in a fresh viewer transaction at every byte-release boundary. A denial
// never discloses whether the receipt, the share or the origin was missing.
export async function reauthorizeArtifactLink(tx: Tx, deps: Deps, token: string, expectedAction?: Action) {
  const { userId, organizationId, sessionId: login } = tenantOf(tx);
  if (!userId || !login || !SessionArtifactRedeemQuery.safeParse({ token }).success) return null;
  const id = linkId(token);
  const {
    rows: [row],
  } = await tx.execute<{
    work_session_id: string;
    artifact_id: string;
    version: number;
    purpose: Action;
    token_hash: string;
    share_id: string;
    generation: number;
    source_message_id: string | null;
    origin_revision: number | null;
    expires_at: string;
  }>(sql`select work_session_id,artifact_id,version,purpose,token_hash,share_id,generation,
    source_message_id,origin_revision,expires_at from app.session_artifact_links where id=${id}
      and recipient_id=${userId} and revoked_at is null and expires_at>clock_timestamp()`);
  if (!row || (expectedAction !== undefined && row.purpose !== expectedAction)) return null;
  try {
    const ref =
      row.source_message_id && row.origin_revision
        ? { messageId: row.source_message_id, revision: row.origin_revision }
        : undefined;
    const { access, hash } = await binding(
      tx,
      deps,
      token,
      row.work_session_id,
      row.artifact_id,
      row.version,
      row.purpose,
      ref,
    );
    if (
      row.share_id !== access.shareId ||
      row.generation !== access.generation ||
      !timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(row.token_hash, "hex"))
    )
      return null;
    if (!(await deps.core.identity.isSessionActive(login, { userId, organizationId }))) return null;
    const expiresAt = new Date(
      Math.min(new Date(row.expires_at).getTime(), Date.parse(access.item.expiresAt)),
    );
    if (!(expiresAt.getTime() > Date.now())) return null;
    return { ...access, action: row.purpose, linkId: id, expiresAt };
  } catch (error) {
    if (error instanceof HttpError && (error.statusCode === 404 || error.statusCode === 403)) return null;
    throw error;
  }
}
