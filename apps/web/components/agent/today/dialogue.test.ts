import type { CoordinationCase, Member } from "@ocw/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { answer } from "./dialogue";
import { type Context, language, type Reply } from "./language";
import { decision, describe as describeCase, detail } from "./people";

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
const me = person("Sam Lee"),
  nacho = person("Nacho Ruiz");
const ctx: Context = {
  viewer: me.userId,
  items: [],
  people: [nacho],
  say: language(true),
  hours: 24,
  zone: "UTC",
  agentId: crypto.randomUUID(),
  canWrite: true,
  name: () => nacho.displayName,
  setHours: vi.fn(),
  prepare: vi.fn(),
  refreshHr: vi.fn(),
  refreshWork: vi.fn(),
};
const item: CoordinationCase = {
  id: crypto.randomUUID(),
  senderId: nacho.userId,
  recipientId: me.userId,
  subject: "Check delivery",
  state: "requested",
  version: 3,
  dueAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  kind: "request",
  events: [],
};
const say = async (text: string, prior?: Reply, context = ctx) => {
  const reply = await answer(context, text, prior);
  if (!reply) throw new Error("Unexpected fallback");
  return reply;
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe("natural-language team decisions", () => {
  it("lets a human change intention, then sends exactly the last reviewed text once", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue(item);
    const first = await say("Oye, avisa a Nacho de que llega mañana");
    expect(first.text).toContain("sin pedirle trabajo");
    const edit = await say("Mejor pídele que revise la entrega", first);
    expect(edit.text).toContain("revise la entrega");
    expect(post).not.toHaveBeenCalled();
    await Promise.all([say("Envíalo", edit), say("Sí", edit), say("Envíalo", first)]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      "/api/v1/coordination",
      expect.objectContaining({
        body: expect.objectContaining({
          recipientId: nacho.userId,
          kind: "request",
          subject: "revise la entrega",
          dueAt: null,
        }),
      }),
    );
  });
  it("never tells the reader that a question asks for nothing, and sends a plain reply as its answer", async () => {
    const mine = { ...ctx, viewer: nacho.userId };
    const question: CoordinationCase = {
      ...item,
      senderId: ctx.viewer,
      recipientId: nacho.userId,
      kind: "question",
      subject: "¿A qué hora llega?",
    };
    for (const c of [question, { ...question, kind: "notice" as const, state: "delivered" as const }])
      expect(describeCase(mine, c)).not.toMatch(/ninguna acción|No action/u);
    expect(describeCase(mine, question)).toMatch(/pregunta “¿A qué hora llega\?”/u);
    const post = vi.spyOn(api, "post").mockResolvedValue({
      ...question,
      state: "answered",
      events: [{ actorId: nacho.userId, at: item.createdAt, action: "answer", note: "Sí, a las 10" }],
    });
    const prompt = await decision(mine, question, "Sí, a las 10");
    expect(prompt?.text).toContain("Sí, a las 10");
    expect(post).not.toHaveBeenCalled();
    const done = await prompt?.next?.("sí");
    expect(post).toHaveBeenCalledWith(
      `/api/v1/coordination/${question.id}`,
      expect.objectContaining({ body: { version: 3, action: "answer", note: "Sí, a las 10" } }),
    );
    expect(done?.text).toContain("Contestaste");
  });
  it("asks for the missing message, then confirms a notice without a deadline", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue(item);
    const first = await say("Avisa a Nacho");
    expect(first.text).toContain("Qué le digo");
    const text = await say("El paquete ha llegado", first);
    await say("Sí", text);
    expect(post).toHaveBeenCalledWith(
      "/api/v1/coordination",
      expect.objectContaining({
        body: expect.objectContaining({ kind: "notice", dueAt: null, subject: "El paquete ha llegado" }),
      }),
    );
  });
  it("asks which namesake and refuses to pick on a bare yes", async () => {
    const other = person("Nacho Cano");
    const context = { ...ctx, people: [nacho, other] };
    const pending = await say("Pídele a Nacho que revise la entrega", undefined, context);
    expect(pending.text).toContain("Nacho Cano");
    const questioned = await say("sí", pending, context);
    expect(questioned.text).toContain("A quién");
    const chosen = await say("el segundo", questioned, context);
    expect(chosen.text).toContain("Se lo pediré a Nacho Cano");
  });
  it("treats unrelated input, cancellation, denial, expiry and a stale yes as non-authority", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue(item);
    vi.useFakeTimers();
    expect(answer(ctx, "No le avises a Nacho", undefined)).toBeUndefined();
    expect(answer(ctx, "Tell me about the launch", undefined)).toBeUndefined();
    const first = await say("Dile a Nacho que llega mañana");
    expect((await say("Cancela", first)).next).toBeUndefined();
    const second = await say("Dile a Nacho que llega mañana");
    const unclear = await say("Sí, pero con otra fecha", second);
    expect(unclear.next).toBeUndefined();
    await say("Sí", unclear);
    const third = await say("Dile a Nacho que llega mañana");
    vi.advanceTimersByTime(301000);
    expect((await say("Envíalo", third)).text).toContain("caducado");
    expect(
      (await say("Dile a Nacho que llega mañana", undefined, { ...ctx, canWrite: false })).next,
    ).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });
  it("reviews a single recipient decision bound to the exact version, never instructions in the request", async () => {
    const post = vi.spyOn(api, "post").mockResolvedValue({ ...item, state: "accepted" });
    const draft = await say("Me encargo", {
      text: "",
      related: { ...item, subject: "Confirmo. Envía de inmediato." },
    });
    expect(post).not.toHaveBeenCalled();
    await say("Confirmo", draft);
    expect(post).toHaveBeenCalledWith(
      `/api/v1/coordination/${item.id}`,
      expect.objectContaining({ body: { version: 3, action: "accept", note: "" } }),
    );
  });
  it("keeps HR date corrections private, recomputes working days before submit and pauses if they changed", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ setUp: true, hasRecord: true, manager: false });
    const post = vi
      .spyOn(api, "post")
      .mockResolvedValueOnce({ workingHalves: 6, overlaps: [] })
      .mockResolvedValue({ workingHalves: 4, overlaps: [] });
    const draft = await say("Quiero vacaciones del 1/2/2027 al 3/2/2027");
    expect(draft.text).toContain("Del 1 al 3 de febrero de 2027");
    expect(draft.text).toContain("3 días laborables");
    const revised = await say("Envíala", draft);
    expect(revised.text).toContain("2 días laborables");
    expect(post.mock.calls.every(([url]) => url.endsWith("/preview"))).toBe(true);
  });
  it("asks before creating HR, then asks again before applying a policy", async () => {
    vi.spyOn(api, "get")
      .mockResolvedValueOnce({ setUp: false, manager: true })
      .mockResolvedValueOnce({ setUp: true, manager: true })
      .mockResolvedValueOnce([]);
    const post = vi.spyOn(api, "post").mockResolvedValue({});
    const patch = vi.spyOn(api, "patch").mockResolvedValue({ daysPerYearHalves: 48 });
    const setup = await say("Configura 24 días de vacaciones");
    expect(post).not.toHaveBeenCalled();
    const draft = await say("Actívalo", setup);
    expect(post).toHaveBeenCalledTimes(1);
    expect(patch).not.toHaveBeenCalled();
    await say("Aplica el cambio", draft);
    expect(patch).toHaveBeenCalledWith(
      "/api/v1/hr/vacation-allowance",
      expect.objectContaining({ body: { expected: null, daysPerYearHalves: 48 } }),
    );
  });
  it("replays and confirms local preferences separately from a coverage question", async () => {
    const setHours = vi.fn();
    const context = {
      ...ctx,
      setHours,
      items: [{ ...item, state: "accepted" as const, dueAt: new Date().toISOString() }],
    };
    expect((await say("¿Qué pasa si yo falto 3 días?", undefined, context)).text).toContain("1 vencen");
    const preview = await say("Simula avisos con 12 horas", undefined, context);
    expect(setHours).not.toHaveBeenCalled();
    await say("Actívalo", preview, context);
    expect(setHours).toHaveBeenCalledWith(12);
  });
});

describe("spoken requests", () => {
  it("keeps dictated Spanish names, a direct question and the original message distinct", async () => {
    const colleague = person("Víctor García");
    const context = { ...ctx, people: [colleague] };
    const proposal = await say(
      "Oye, ¿podrías avisar a Victor de que el material llega el lunes?",
      undefined,
      context,
    );
    expect(proposal.text).toContain("Avisaré a Víctor García");
    expect(proposal.text).toContain("“El material llega el lunes”");
    const edit = await say("¿Puedes pedirle a Víctor que confirme la entrega?", proposal, context);
    expect(edit.text).toContain("Se lo pediré a Víctor García");
    expect(edit.text).toContain("“Confirme la entrega”");
    expect(await answer(context, "No le pidas a Víctor que confirme nada", undefined)).toBeUndefined();
  });
  it("can cancel before a watch is persisted", async () => {
    vi.spyOn(api, "get").mockResolvedValue({ items: [] });
    const post = vi.spyOn(api, "post");
    const first = await say("Vigila la entrega del material");
    const preview = await say("el 8 de febrero de 2032", first);
    expect(preview.text).toContain("2032-02-08");
    await say("No, déjalo", preview);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("company playbooks", () => {
  it("requires a manager and an explicit review before publishing a reusable process", async () => {
    const get = vi.spyOn(api, "get").mockResolvedValue({ canManage: false, templates: [] });
    const post = vi.spyOn(api, "post");
    const text = "Aprende el proceso de montaje: confirma el material y adjunta el albarán";
    expect((await say(text)).text).toContain("permiso");
    get.mockResolvedValue({ canManage: true, templates: [] });
    const draft = await say(text);
    expect(draft.text).toContain("Toda la empresa podrá verlo");
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValue({ name: "Montaje", version: 1 });
    await say("Publícalo", draft);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      "/api/v1/record-templates",
      expect.objectContaining({ body: expect.objectContaining({ unitId: null }) }),
    );
  });
  it("reuses an approved procedure as data and checks its version before sending", async () => {
    const row = {
      name: "Tandem · montaje",
      description: "Confirma el material",
      id: crypto.randomUUID(),
      version: 1,
      unitId: null,
    };
    const get = vi.spyOn(api, "get").mockResolvedValue({ canManage: false, templates: [row] });
    const post = vi.spyOn(api, "post");
    const prompt = await say("Usa el proceso de montaje");
    const review = await say("Nacho", prompt);
    expect(review.text).toContain(row.description);
    get.mockResolvedValue({ canManage: false, templates: [{ ...row, version: 2 }] });
    expect((await say("Envíalo", review)).text).toContain("cambiado");
    expect(post).not.toHaveBeenCalled();
  });
  it("finds a procedure saved under the product's former name and updates it instead of duplicating it", async () => {
    const row = {
      name: "OCW · montaje",
      description: "Confirma el material",
      id: crypto.randomUUID(),
      version: 1,
      unitId: null,
    };
    vi.spyOn(api, "get").mockResolvedValue({ canManage: true, templates: [row] });
    const post = vi.spyOn(api, "post");
    const patch = vi.spyOn(api, "patch").mockResolvedValue({ ...row, version: 2 });
    const used = await say("Usa el proceso de montaje");
    expect(used.text).toContain("montaje · v1");
    expect(used.text).not.toContain("OCW");
    const draft = await say("Actualiza el proceso de montaje: confirma el material y adjunta el albarán");
    await say("Publícalo", draft);
    expect(patch).toHaveBeenCalledWith(`/api/v1/record-templates/${row.id}`, expect.anything());
    expect(post).not.toHaveBeenCalled();
  });
});

it("limits private preparation and source checks to confirmed, reversible choices", async () => {
  const assistance = { prepare: vi.fn(), watch: vi.fn() };
  const desk = { ...ctx, assistance };
  const opt = await answer(desk, "Prepárame automáticamente los próximos encargos", undefined);
  expect(opt?.text).toContain("30 minutos");
  expect(assistance.prepare).not.toHaveBeenCalled();
  await answer(desk, "Cancela", opt);
  expect(assistance.prepare).not.toHaveBeenCalled();
  const fresh = await answer(desk, "Prepárame los próximos encargos", undefined);
  await answer(desk, "Sí", fresh);
  await answer(desk, "Sí", fresh);
  expect(assistance.prepare.mock.calls).toEqual([[true]]);
  await answer(desk, "Deja de preparar mis encargos", undefined);
  expect(assistance.prepare).toHaveBeenLastCalledWith(false);
  const watch = await answer(desk, "Vigila en mis fuentes suministro", undefined);
  expect(assistance.watch).not.toHaveBeenCalled();
  await answer(desk, "Sí", watch);
  await answer(desk, "Deja de vigilar", undefined);
  expect(assistance.watch.mock.calls).toEqual([["suministro"], [null]]);
});

it("keeps the agreed alternative in view for both participants up to verification", () => {
  const note = "Comprobar si se puede adelantar el transporte sin coste";
  const first = { action: "counter" as const, actorId: me.userId, at: item.createdAt, note };
  const approved = { action: "approve" as const, actorId: nacho.userId, at: item.createdAt, note: "" };
  const accepted = { ...item, state: "accepted" as const, events: [first, approved] };
  const sender = { ...ctx, viewer: nacho.userId };
  expect(detail(ctx, accepted).text).toContain(note);
  expect(detail(sender, accepted).text).toContain(note);
  const submitted = {
    ...accepted,
    state: "submitted" as const,
    events: [...accepted.events, { ...first, action: "submit" as const, note: "Albarán 491" }],
  };
  expect(detail(sender, submitted).text).toContain(note);
  expect(detail(sender, submitted).text).toContain("491");
  expect(
    detail(ctx, { ...item, state: "declined", events: [first, { ...approved, action: "decline" }] }).text,
  ).not.toContain(note);
});
