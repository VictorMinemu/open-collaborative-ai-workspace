import { composeNoticeTitle, inertMarkdown } from "@ocw/contracts";
import { agents, appWork, automationRuns, type Tx } from "@ocw/db";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { defuseMentions, privateChatFor } from "../automation";
import { change, type Live, type ReviewDeps } from "./night";
import { markRows, type Work } from "./rows";

/** How long after its hour the morning message waits for what is still being looked at. */
const PATIENCE_MS = 60 * 60_000;
const LEFT_ALONE = 5;

const inert = (s: string) => inertMarkdown(defuseMentions(s));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Why a session could not start on that computer, for the person who can do something about it. */
function trouble(code: string, computer: string): string {
  switch (code) {
    case "device_offline":
      return `“${computer}” is not connected. I'll go on as soon as it is.`;
    case "runtime_unavailable":
      return `Claude Code isn't ready on “${computer}”, or Tandem there needs an update. I'll keep trying.`;
    case "host_consent_required":
      return `The owner of “${computer}” has not allowed you to start sessions there yet.`;
    case "no_account":
      return "There is no Claude account it can use. I'll keep trying.";
    default:
      return `I couldn't start on “${computer}”. I'll keep trying.`;
  }
}

export interface Morning {
  app: string;
  ready: number;
  failed: readonly string[];
  /** What was looked into and is not worth doing, with the reason. */
  left: readonly { title: string; why: string }[];
  unread: boolean;
  trouble: string | null;
}

/** The one message of a night. Empty when there is nothing to decide or to know. */
export function morningMessage(m: Morning): string {
  if (!m.ready && !m.failed.length && !m.unread && !m.trouble) return "";
  const lines = [
    m.ready
      ? `**${inert(m.app)}**: ${plural(m.ready, "piece of work is", "pieces of work are")} ready. Start the ones you want done.`
      : `**${inert(m.app)}**`,
    m.trouble ? inert(m.trouble) : "",
    m.unread ? "I couldn't read the new entries. I'll try again on the next run." : "",
    m.failed.length ? `I couldn't look into: ${m.failed.map((t) => inert(t)).join("; ")}.` : "",
    m.left.length
      ? [
          "Looked at and left alone:",
          ...m.left.slice(0, LEFT_ALONE).map((l) => `- **${inert(l.title)}**: ${inert(l.why)}`),
        ].join("\n")
      : "",
    m.left.length > LEFT_ALONE ? `And ${m.left.length - LEFT_ALONE} more.` : "",
  ];
  return lines.filter(Boolean).join("\n\n");
}

export async function tellMorning(
  tx: Tx,
  deps: ReviewDeps,
  live: Live,
  night: Work,
  busy: boolean,
  now: Date,
) {
  const { core } = deps;
  const { a, s, open, collection, project } = live;
  const first = night.toldAt === null;
  const due = new Date(night.tellAt!).getTime();
  if (now.getTime() < due || (busy && (!first || now.getTime() < due + PATIENCE_MS))) return;
  const mine = eq(appWork.appId, s.appId);
  const items = await tx
    .select()
    .from(appWork)
    .where(
      and(
        mine,
        eq(appWork.kind, "item"),
        inArray(appWork.state, ["queued", "ready", "dropped"]),
        isNull(appWork.toldAt),
      ),
    )
    .orderBy(asc(appWork.priority), asc(appWork.createdAt), asc(appWork.id));
  // A press that failed is offered again once its computer is there.
  const ready = items.filter((w) => w.state === "ready" && (w.reason === null || project.device.online));
  if (!first && !ready.length) return;
  const dropped = (reason: string) => items.filter((w) => w.state === "dropped" && w.reason === reason);
  const failed = dropped("failed");
  const left = dropped("not_worth");

  const [waiting] = await tx
    .select({ reason: appWork.reason })
    .from(appWork)
    .where(and(mine, eq(appWork.state, "queued"), sql`${appWork.reason} is distinct from 'next_night'`))
    .orderBy(desc(appWork.updatedAt))
    .limit(1);
  const stopped =
    !first || busy || !waiting ? null : project.device.online ? waiting.reason : "device_offline";
  // The same trouble as last time is not news.
  const [before] = await tx
    .select({ reason: appWork.blocked })
    .from(appWork)
    .where(and(mine, eq(appWork.kind, "sort"), ne(appWork.id, night.id), isNotNull(appWork.toldAt)))
    .orderBy(desc(appWork.createdAt))
    .limit(1);
  const news = stopped && stopped !== before?.reason ? stopped : null;

  const body = morningMessage({
    app: open.app.name,
    ready: ready.length,
    failed: failed.map((w) => w.title),
    left: left.map((w) => ({ title: w.title, why: w.brief })),
    unread: first && night.reason === "failed",
    trouble: news && trouble(news, project.device.name),
  });
  await change(tx, night, { toldAt: now.toISOString(), ...(first ? { blocked: stopped } : {}) });
  for (const w of [...failed, ...left]) await change(tx, w, { toldAt: now.toISOString() });
  if (!body) return;

  const conversationId = await privateChatFor(tx, { core, perms: deps.perms }, a, {
    key: `review:${a.id}`,
    // What it says was written from what other people wrote.
    tainted: true,
  });
  const posted = await core.chatAgent.postAgentMessageIn(tx, {
    agentId: a.agentId,
    conversationId,
    threadRootId: null,
    body,
    idempotencyKey: `review:${night.id}:${now.getTime()}`,
    onBehalfOfUserId: a.runAsUserId,
    origin: { kind: "automation", refId: a.id, turnEventId: null },
  });
  if (first && night.runId)
    await tx
      .update(automationRuns)
      .set({ anchorMessageId: posted.messageId })
      .where(and(eq(automationRuns.id, night.runId), isNull(automationRuns.anchorMessageId)));
  for (const w of ready) {
    const { approvalId } = await deps.proposals.proposeFinding(tx, {
      itemId: w.id,
      agentId: a.agentId,
      conversationId,
      projectId: s.projectId,
      runtime: s.runtime,
      title: w.title,
      prompt: w.prompt!,
      finding: w.finding!,
    });
    await change(tx, w, { state: "told", approvalId, reason: null });
    await markRows(tx, deps.apps, collection, w, "waiting");
  }
  const [agent] = await tx
    .select({ name: agents.name })
    .from(agents)
    .where(eq(agents.id, a.agentId))
    .limit(1);
  await core.notices?.write(tx, {
    userId: a.runAsUserId,
    kind: "agent.notice",
    agentId: a.agentId,
    sourceRef: { type: "automation", id: a.id },
    title: composeNoticeTitle("agent.notice", { agent: agent?.name ?? "Your agent" }),
    // Counts only: what people wrote stays in the private chat it opens.
    body: ready.length
      ? `${plural(ready.length, "piece of work is", "pieces of work are")} ready to start.`
      : "A review needs your attention.",
    link: { kind: "conversation", conversationId },
    dedupeKey: `review:${night.id}:${now.getTime()}`,
  });
}
