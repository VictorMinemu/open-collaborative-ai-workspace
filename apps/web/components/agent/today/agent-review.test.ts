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

it("requires the matching visible send button and makes receipts read-only", async () => {
  const post = vi.spyOn(api, "post").mockResolvedValue({ id: crypto.randomUUID(), state: "delivered" });
  const review = current();
  expect(review?.preview).toMatchObject({ recipient: p.displayName, state: "ready", kind: "notice" });
  await actOnReview(ctx, review, { send: "obsolete" });
  await actOnReview(ctx, agentReview({ ...ctx, canWrite: false }, [user, draft], chat, Date.now()), {
    send: draft.id,
  });
  expect(post).not.toHaveBeenCalled();
  await actOnReview(ctx, review, { send: draft.id });
  expect(post).toHaveBeenCalledExactlyOnceWith(
    "/api/v1/coordination/from-agent",
    expect.objectContaining({ body: review?.delivery }),
  );
  const prior = {
    senderId: ctx.viewer,
    recipientId: p.userId,
    senderRequestId: draft.id,
    kind: "notice",
    subject: review?.delivery?.subject,
  } as Context["items"][number];
  const receipt = agentReview({ ...ctx, items: [prior] }, [user, draft], chat, Date.now());
  expect(receipt?.preview?.state).toBe("sent");
  expect(receipt?.delivery).toBeUndefined();
  await actOnReview(ctx, receipt, { send: draft.id });
  expect(post).toHaveBeenCalledTimes(1);
});

it("does not attach a send control to a chart or a reply containing code", () => {
  for (const prefix of ["```ocw-widget\n{}\n```", "```text"]) {
    const mixed = { ...draft, body: `${prefix}\n${draft.body}` };
    expect(agentReview(ctx, [user, mixed], chat, Date.now())).toBeNull();
  }
});
it("renders an ambiguous recipient as a read-only draft", () => {
  const review = agentReview({ ...ctx, people: [p, p] }, [user, draft], chat, Date.now());
  expect(review?.delivery).toBeUndefined();
  expect(review?.preview).toMatchObject({ state: "blocked", reason: review?.hint });
});

it("sends or saves exactly the same edited text shown for this turn", async () => {
  const source = current()!.delivery!;
  const text = "Nacho,\n¡llegamos el martes! 👋";
  const edit = { source, text, before: source.subject };
  const reviewed = agentReview(ctx, [user, draft], chat, Date.now(), edit);
  expect(reviewed?.preview).toMatchObject({ state: "ready", subject: text });
  const post = vi.spyOn(api, "post").mockResolvedValue({});
  await actOnReview(ctx, reviewed, "Hazlo más corto");
  expect(post).not.toHaveBeenCalled();
  for (const confirmation of ["Sí, envíalo", { send: draft.id }]) {
    await actOnReview(ctx, reviewed, confirmation);
    expect(post).toHaveBeenLastCalledWith(
      "/api/v1/coordination/from-agent",
      expect.objectContaining({ body: { ...source, editedSubject: text } }),
    );
  }
  await actOnReview({ ...ctx, draftVersion: 1 }, reviewed, "Guárdalo");
  expect(post).toHaveBeenLastCalledWith(
    "/api/v1/coordination/draft",
    expect.objectContaining({
      body: { version: 1, payload: { recipientId: p.userId, kind: "notice", subject: text, dueAt: null } },
    }),
  );
});

it("never falls back to the original when an edit is invalid or the directory changes", async () => {
  const source = current()!.delivery!;
  const post = vi.spyOn(api, "post");
  const edit = { source, text: "Hola", before: null };
  const changed = agentReview(
    { ...ctx, people: [{ ...p, userId: crypto.randomUUID() }] },
    [user, draft],
    chat,
    Date.now(),
    edit,
  );
  expect(changed?.preview?.state).toBe("blocked");
  for (const item of [
    changed,
    ...[" ", `sk-${"v".repeat(30)}`].map((text) =>
      agentReview(ctx, [user, draft], chat, Date.now(), { ...edit, text }),
    ),
  ]) {
    for (const body of ["Sí", "Guárdalo", { send: draft.id }])
      await actOnReview({ ...ctx, draftVersion: 1 }, item, body);
  }
  expect(post).not.toHaveBeenCalled();
  const latest = agentReview(ctx, [user, { ...draft, id: crypto.randomUUID() }], chat, Date.now(), edit);
  expect(latest?.delivery?.editedSubject).toBeUndefined();
  expect(latest?.preview?.subject).toEqual(source.subject);
  const existing = {
    senderId: ctx.viewer,
    recipientId: p.userId,
    senderRequestId: draft.id,
    kind: "notice",
    subject: "Already sent",
  } as Context["items"][number];
  expect(
    agentReview({ ...ctx, items: [existing] }, [user, draft], chat, Date.now(), edit)?.preview,
  ).toMatchObject({ state: "sent", subject: existing.subject });
});

it("keeps an in-progress revision read-only when the contact becomes ambiguous", async () => {
  const source = current()!.delivery!;
  const edit = { source, text: "Revised privately", before: source.subject };
  const view = agentReview({ ...ctx, people: [p, p] }, [user, draft], chat, Date.now(), edit);
  expect(view?.preview).toMatchObject({ subject: edit.text, state: "blocked" });
  expect(view?.delivery).toBeUndefined();
  const post = vi.spyOn(api, "post");
  await actOnReview(ctx, view, "Sí, envíalo");
  expect(post).not.toHaveBeenCalled();
});
