import {
  AGENT_CARD_TITLE_MAX,
  AgentCard,
  type PostArtifactResultRequest,
  PostArtifactResultResponse,
} from "@ocw/contracts";
import { type Tx, tenantOf, workResultCards } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import { notFound } from "../../lib/errors";
import { type MessageRow, postWorkCard } from "../chat";
import { aiResultOrigin, currentArtifactAccess } from "./artifact-access";
import { resultSource } from "./artifact-links";

type Deps = Parameters<typeof currentArtifactAccess>[1];
const unavailable = () => notFound("Session artifact unavailable");

// This publishes one inert reference. No file grants, file contents, model turns
// or navigation capabilities are part of the conversation transaction.
export async function postArtifactResult(
  tx: Tx,
  deps: Deps,
  sessionId: string,
  artifactId: string,
  { expectedArtifactVersion: artifactVersion, operationId, destination }: PostArtifactResultRequest,
) {
  const { userId } = tenantOf(tx);
  const publisher = async () => {
    const file = await currentArtifactAccess(tx, deps, sessionId, artifactId, artifactVersion);
    if (!file?.item.canShare || file.publisherId !== userId) throw unavailable();
    return file;
  };
  const before = await publisher();
  const binding = { kind: "result" as const, operationId, sessionId, artifactId, artifactVersion };
  const post = async () => {
    if (destination.kind !== "ai_origin")
      return postWorkCard(deps.core, tx, { ...binding, source: destination });
    const origin = await aiResultOrigin(tx, deps.core, sessionId);
    if (!origin) throw unavailable();
    return postWorkCard(deps.core, tx, {
      ...binding,
      source: { kind: "ai_chat", conversationId: origin.conversationId },
      launchMessageId: origin.messageId,
      launchGeneration: origin.generation,
    });
  };
  const { messageId, generation, created } = await post();
  const receipt = PostArtifactResultResponse.parse({ messageId, generation });
  // The root or stream lock can wait on a concurrent writer. Check the exact
  // publication again and roll back the notice if either right changed.
  const file = await publisher();
  if (file.shareId !== before.shareId || file.generation !== before.generation) throw unavailable();
  await resultSource(tx, deps, file, receipt);
  return { created, receipt };
}

export async function readArtifactResult(
  tx: Tx,
  deps: Deps,
  viewerId: string,
  row: MessageRow,
): Promise<AgentCard | null> {
  if (tenantOf(tx).userId !== viewerId || row.status !== "sent") return null;
  const [binding] = await tx
    .select()
    .from(workResultCards)
    .where(
      and(
        eq(workResultCards.organizationId, row.organizationId),
        eq(workResultCards.conversationId, row.conversationId),
        eq(workResultCards.messageId, row.id),
        isNull(workResultCards.retiredAt),
      ),
    );
  if (!binding || binding.threadRootId !== row.threadId) return null;
  const { workSessionId: sessionId, artifactId, artifactVersion, generation, initiatorId } = binding;
  const file = await currentArtifactAccess(tx, deps, sessionId, artifactId, artifactVersion);
  if (!file || file.publisherId !== initiatorId) return null;
  const origin = await resultSource(tx, deps, file, { messageId: row.id, generation });
  if (origin.version !== binding.version) return null;
  return AgentCard.parse({
    kind: "artifact",
    platformOwned: true,
    decision: null,
    workCard: { kind: "result", sessionId, artifactId, artifactVersion, generation, initiatorId },
    title: file.item.filename.trim().slice(0, AGENT_CARD_TITLE_MAX) || "Session artifact",
    fields: [{ label: "Size", value: `${file.item.sizeBytes} bytes` }],
    status: "succeeded",
    actions: [],
    version: binding.version,
    updatedAt: file.item.publishedAt,
  });
}
