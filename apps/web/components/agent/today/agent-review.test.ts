import type { AgentDraftTurn, Member } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { actOnReview, agentReview } from "./agent-review";
import { type Context, language } from "./language";

const p = { userId: crypto.randomUUID(), displayName: "Nacho López", status: "active" } as Member;
const agent = crypto.randomUUID(),
  chat = crypto.randomUUID();
const ctx: Context = {
  viewer: crypto.randomUUID(),
  agentId: agent,
  items: [],
  people: [p],
  canWrite: true,
  name: () => p.displayName,
  say: language(true),
  hours: 24,
  zone: "UTC",
  setHours: vi.fn(),
  refreshHr: vi.fn(),
  refreshWork: vi.fn(),
  prepare: vi.fn(),
};
const user: AgentDraftTurn = {
  id: crypto.randomUUID(),
  authorKind: "user",
  authorId: ctx.viewer,
  conversationId: chat,
  body: "Oye, avisa a Nacho de que llega mañana",
  status: "sent",
  createdAt: new Date().toISOString(),
  threadId: null,
  editedAt: null,
};
const draft = {
  ...user,
  authorKind: "agent" as const,
  authorId: agent,
  id: crypto.randomUUID(),
  body: "¿Lo envío?\nAviso para Nacho: Hola, Nacho. El envío llega mañana.",
};
const current = () => agentReview(ctx, [user, draft], chat, Date.now());
afterEach(() => vi.restoreAllMocks());
it("lets the actual personal chat handle fresh requests, HR, workflows, and conversational edits", () => {
  for (const body of [
    "Avisa a Nacho de que voy tarde",
    "Mis pendientes",
    "Quiero vacaciones del 2027-05-01 al 2027-05-06",
    "Aprende el flujo de alta: pide a sistemas que prepare el equipo",
    "Prepara mis encargos",
    "cada lunes a las 10 prepara el resumen",
  ])
    expect(actOnReview(ctx, null, body)).toBeUndefined();
  expect(actOnReview(ctx, current(), "Hazlo más cercano, por favor")).toBeUndefined();
});
it("sends the exact agent draft once authorized and reads the result from the platform", async () => {
  const post = vi.spyOn(api, "post").mockResolvedValue({
    id: crypto.randomUUID(),
    state: "delivered",
    recipientId: p.userId,
    kind: "notice",
  });
  expect(current()?.hint).toContain("Nacho López");
  expect(post).not.toHaveBeenCalled();
  const receipt = await actOnReview(ctx, current(), "Sí, envíalo");
  expect(receipt?.text).toContain("entregado");
  expect(post).toHaveBeenCalledWith(
    "/api/v1/coordination/from-agent",
    expect.objectContaining({
      body: {
        agentId: agent,
        conversationId: chat,
        messageId: draft.id,
        recipientId: p.userId,
        subject: "Hola, Nacho. El envío llega mañana.",
        kind: "notice",
      },
    }),
  );
});
it("does not send stale, ambiguous, cancelled, contradictory or unauthorized drafts", async () => {
  const post = vi.spyOn(api, "post");
  for (const r of [
    agentReview(ctx, [user, draft], chat, Date.now() + 301000),
    agentReview({ ...ctx, people: [p, p] }, [user, draft], chat, Date.now()),
    agentReview({ ...ctx, canWrite: false }, [user, draft], chat, Date.now()),
    agentReview(ctx, [user, { ...draft, body: "Petición para Nacho: Compra un portátil" }], chat, Date.now()),
  ])
    await actOnReview(ctx, r, "Sí");
  await actOnReview(ctx, current(), "No");
  expect(post).not.toHaveBeenCalled();
});
