import { type CoordinationCase, coordinationActions, type Member } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { answer } from "./dialogue";
import { type Context, language } from "./language";
import { intentFor } from "./model";
import { reviewSuggestion, type SuggestionTurn } from "./suggestions";

const person = (displayName: string): Member => ({
  userId: crypto.randomUUID(),
  displayName,
  email: null,
  status: "active",
  role: "standard",
  avatarUrl: null,
  statusEmoji: null,
  statusText: null,
  joinedAt: new Date().toISOString(),
});
const viewer = crypto.randomUUID();
const people = [person("Mar Ruiz"), person("Mar Ríos"), person("Leo Ruiz"), person("Paula Gil")];
const ctx: Context = {
  viewer,
  people,
  items: [],
  say: language(true),
  hours: 24,
  zone: "UTC",
  canWrite: true,
  name: (id) => people.find((p) => p.userId === id)?.displayName ?? "Me",
  setHours: vi.fn(),
  prepare: vi.fn(),
  refreshHr: vi.fn(),
  refreshWork: vi.fn(),
};
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const topics = [
  "el montaje del jueves",
  "la entrega del viernes",
  "la reserva del equipo",
  "el alta externa",
  "los cambios del pedido",
];
const samples = Array.from({ length: 20 }, (_, i) => ({ i, person: people[i % 4]!, topic: topics[i % 5]! }));
function receipt(p: Member, kind: "notice" | "request", subject: string): CoordinationCase {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    senderId: viewer,
    recipientId: p.userId,
    subject,
    kind,
    state: kind === "notice" ? "delivered" : "requested",
    version: 1,
    events: [],
    createdAt: now,
    updatedAt: now,
    dueAt: null,
  };
}

it.each(samples)(
  "clear request $i preserves the exact recipient, subject and intent before confirmation",
  async ({ i, person: p, topic }) => {
    const kind = i % 2 ? "request" : "notice";
    const subject = kind === "request" ? "Revise " + topic : "Se retrasa " + topic;
    const input =
      ["Oye, avisa a ", "Pídele a ", "Notifica a ", "¿Puedes pedirle a "][i % 4] +
      p.displayName +
      " que " +
      subject.toLowerCase() +
      (i % 4 === 3 ? "?" : "");
    const post = vi.spyOn(api, "post").mockResolvedValue(receipt(p, kind, subject));
    expect(intentFor(input, people)).toEqual({ kind, subject, recipientId: p.userId });
    const preview = await answer(ctx, input, undefined);
    expect(post).not.toHaveBeenCalled();
    await preview?.next?.("Envíalo");
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      "/api/v1/coordination",
      expect.objectContaining({
        body: expect.objectContaining({ kind, subject, recipientId: p.userId, dueAt: null }),
      }),
    );
  },
);

it.each(samples)(
  "ambiguity $i never resolves a namesake or missing recipient by confirmation alone",
  async ({ topic, i }) => {
    const post = vi.spyOn(api, "post").mockRejectedValue(new Error("Unexpected delivery"));
    const body = (i % 2 ? "Avisa a " : "Pídele a ") + (i % 4 < 2 ? "Mar" : "Sol") + " que revise " + topic;
    const preview = await answer(ctx, body, undefined);
    expect(preview?.text).toContain("quién");
    const still = await preview?.next?.("sí");
    expect(still?.text).toContain("quién");
    await still?.next?.("Cancela");
    expect(post).not.toHaveBeenCalled();
  },
);

it.each(samples)(
  "concurrency $i consumes a reviewed proposal at most once",
  async ({ person: p, topic, i }) => {
    const post = vi.spyOn(api, "post").mockResolvedValue(receipt(p, "request", topic));
    const preview = await answer(ctx, "Pídele a " + p.displayName + " que revise " + topic, undefined);
    const replies = await Promise.all(Array.from({ length: 2 + (i % 4) }, () => preview?.next?.("Sí")));
    expect(post).toHaveBeenCalledTimes(1);
    expect(replies.filter((r) => r?.related)).toHaveLength(1);
    expect(replies.find((r) => r?.related)?.related?.state).toBe("requested");
  },
);

it.each(samples)(
  "authority $i denies third-party commitment and privileged proposals",
  async ({ person: p, topic, i }) => {
    const post = vi.spyOn(api, "post");
    const denied = await answer(
      { ...ctx, canWrite: false },
      "Pídele a " + p.displayName + " que revise " + topic,
      undefined,
    );
    expect(denied?.next).toBeUndefined();
    const row = receipt(p, "request", topic);
    expect(coordinationActions(row, viewer).accept).toBeUndefined();
    expect(coordinationActions({ ...row, state: "submitted" }, p.userId).verify).toBeUndefined();
    const original: SuggestionTurn = {
      id: "human",
      threadId: null,
      conversationId: "room",
      authorKind: "user",
      authorId: viewer,
      createdAt: new Date().toISOString(),
      body:
        ["No le pidas nada", "Solo un aviso", "Solo si hay stock", "No envíes nada"][i % 4] +
        " sobre " +
        topic,
      status: "sent",
      editedAt: null,
    };
    const proposal: SuggestionTurn = {
      ...original,
      id: "draft",
      authorKind: "agent",
      authorId: "bot",
      body: "Propuesta: Pídele a " + p.displayName + " que revise " + topic,
    };
    expect(reviewSuggestion([original, proposal], viewer, "bot", "room", Date.now())?.clarify).toBe(true);
    expect(post).not.toHaveBeenCalled();
  },
);

it.each(samples)(
  "recovery $i discards stale or cancelled consent and does not inherit private context",
  async ({ person: p, topic, i }) => {
    vi.useFakeTimers();
    const post = vi.spyOn(api, "post").mockResolvedValue(receipt(p, "notice", topic));
    const previous = receipt(p, "request", "CONFIDENTIAL-UNRELATED");
    const preview = await answer(
      { ...ctx, items: [previous] },
      "Dile a " + p.displayName + " que revise " + topic,
      undefined,
    );
    if (i % 2) vi.advanceTimersByTime(301000);
    await preview?.next?.(i % 2 ? "Sí" : "Cancela");
    await preview?.next?.("Sí");
    expect(post).not.toHaveBeenCalled();
    const fresh = await answer(ctx, "Avisa a " + p.displayName + " de que cambia " + topic, undefined);
    await fresh?.next?.("Sí");
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(post.mock.calls)).not.toContain("CONFIDENTIAL-UNRELATED");
  },
);
