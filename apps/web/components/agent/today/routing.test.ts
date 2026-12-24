import type { Member } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { answer } from "./dialogue";
import { type Context, language } from "./language";
import { decision, handoff } from "./people";
import { routingCommand } from "./routing";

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
const ana = person("Ana García"),
  jo = person("Jo Sánchez"),
  teo = person("Teo Ruiz");
const ctx: Context = {
  viewer: crypto.randomUUID(),
  items: [],
  people: [ana, jo, teo],
  say: language(true),
  hours: 24,
  zone: "UTC",
  canWrite: true,
  name: () => ana.displayName,
  setHours: vi.fn(),
  prepare: vi.fn(),
  refreshHr: vi.fn(),
  refreshWork: vi.fn(),
};
const unit = { name: "Compras", handle: "compras", id: crypto.randomUUID(), kind: "department" };
const members = [
  { ...ana, role: "lead" },
  { ...jo, role: "lead" },
  { ...teo, role: "member" },
];
afterEach(() => vi.restoreAllMocks());
it("asks which lead, preserves edits and submits the selected unit and role", async () => {
  const get = vi
    .spyOn(api, "get")
    .mockResolvedValueOnce({ units: [unit] })
    .mockResolvedValueOnce({ members });
  const post = vi.spyOn(api, "post").mockResolvedValue({});
  expect(routingCommand(ctx, "No avises al responsable de Compras que llegó")).toBeUndefined();
  const first = await routingCommand(ctx, "Pídele al responsable de Compras que revise el pedido");
  expect(first?.text).toContain(ana.displayName);
  expect(first?.text).toContain(jo.displayName);
  expect(first?.text).not.toContain(teo.displayName);
  const pick = await first?.next?.("la segunda");
  expect(pick?.text).toContain("revise el pedido");
  const edit = await pick?.next?.("mejor que diga confirma la fecha");
  expect(post).not.toHaveBeenCalled();
  await edit?.next?.("envíalo");
  expect(get).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledWith(
    "/api/v1/coordination",
    expect.objectContaining({
      body: expect.objectContaining({
        kind: "request",
        recipientId: jo.userId,
        subject: "confirma la fecha",
        routing: { unitId: unit.id, unitName: unit.name, role: "lead" },
      }),
    }),
  );
});
it("offers a colleague as an explicit alternative without claiming they are a lead", async () => {
  vi.spyOn(api, "get")
    .mockResolvedValueOnce({ units: [unit] })
    .mockResolvedValueOnce({ members: members.slice(2) });
  const post = vi.spyOn(api, "post");
  const result = await routingCommand(ctx, "Avisa a la responsable de Compras de que llegó");
  expect(result?.text).toContain("Teo Ruiz");
  const select = await result?.next?.("Teo");
  expect(select?.text).toContain("sin pedirle trabajo");
  expect(select?.text).toContain("llegó");
  await select?.next?.("sí, si no cuesta nada");
  expect(post).not.toHaveBeenCalled();
});
it("saves a correction privately, resumes on another device and requires a fresh review", async () => {
  const payload = { kind: "request", recipientId: ana.userId, subject: "Confirma la recepción", dueAt: null };
  vi.spyOn(api, "get")
    .mockResolvedValueOnce({ version: 0, payload: null })
    .mockResolvedValueOnce({ version: 1, payload });
  const post = vi.spyOn(api, "post").mockResolvedValueOnce({ version: 1, payload }).mockResolvedValueOnce({});
  const first = handoff(ctx, { kind: "request", recipientId: ana.userId, subject: "Confirma el envío" });
  expect(first.text).toContain("borrador");
  const second = await first.next?.("cambia el mensaje a Confirma la recepción");
  await second?.next?.("guárdalo como borrador");
  expect(post).toHaveBeenCalledWith(
    "/api/v1/coordination/draft",
    expect.objectContaining({ body: { version: 0, payload } }),
  );
  const resumed = await routingCommand({ ...ctx }, "Recupera mi borrador");
  expect(resumed?.text).toContain(payload.subject);
  expect(post).toHaveBeenCalledTimes(1);
  await resumed?.next?.("envíalo");
  expect(post).toHaveBeenLastCalledWith(
    "/api/v1/coordination",
    expect.objectContaining({ body: expect.objectContaining({ ...payload, draftVersion: 1 }) }),
  );
});
it("keeps conditional acceptance out of the affirmative decision path", async () => {
  const post = vi.spyOn(api, "post");
  const result = await decision(
    ctx,
    {
      id: crypto.randomUUID(),
      recipientId: ctx.viewer,
      senderId: jo.userId,
      subject: "Revisar la entrega",
      version: 1,
      state: "requested",
      kind: "request",
      dueAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      events: [],
    },
    "Sí, si llega antes del viernes",
  );
  expect(result?.text).toContain("condición");
  expect(result?.text).not.toContain("Aceptarías");
  expect(post).not.toHaveBeenCalled();
});

it("requires disambiguation between departments with identical names and honors cancellation", async () => {
  const other = { ...unit, id: crypto.randomUUID(), handle: "compras-norte" };
  const get = vi.spyOn(api, "get").mockResolvedValueOnce({ units: [unit, other] });
  const post = vi.spyOn(api, "post");
  const first = await answer(ctx, "Oye, avisa al responsable de Compras del retraso", undefined);
  expect(first?.text).toContain("@compras-norte");
  const unclear = await answer(ctx, "Sí", first);
  expect(unclear?.text).toContain("@compras-norte");
  const cancelled = await answer(ctx, "Cancela", unclear);
  expect(cancelled?.next).toBeUndefined();
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
});

it("lets a member choose an alternate after editing the request and excludes inactive candidates", async () => {
  vi.spyOn(api, "get")
    .mockResolvedValueOnce({ units: [unit] })
    .mockResolvedValueOnce({ members: [members[0], { ...members[1], status: "deactivated" }, members[2]] })
    .mockResolvedValueOnce({ members: [members[0], members[2]] });
  const post = vi.spyOn(api, "post").mockResolvedValue({});
  const first = await routingCommand(ctx, "Ask the Compras lead to review the order");
  expect(first?.text).toContain(ana.displayName);
  const edit = await first?.next?.("say review the budget");
  const list = await edit?.next?.("someone else");
  expect(list?.text).toContain(teo.displayName);
  const chosen = await list?.next?.("1");
  expect(chosen?.text).toContain("review the budget");
  expect(post).not.toHaveBeenCalled();
  await chosen?.next?.("send it");
  expect(post).toHaveBeenCalledWith(
    "/api/v1/coordination",
    expect.objectContaining({
      body: expect.objectContaining({
        recipientId: teo.userId,
        routing: { unitId: unit.id, unitName: unit.name, role: "member" },
      }),
    }),
  );
});

it("does not silently replace a different draft or send a stale one", async () => {
  const payload = { kind: "request", recipientId: ana.userId, subject: "Check the delivery", dueAt: null };
  vi.spyOn(api, "get").mockResolvedValue({ version: 2, payload });
  const post = vi.spyOn(api, "post");
  const prompt = handoff(ctx, { kind: "notice", recipientId: jo.userId, subject: "It arrived" });
  const replace = await prompt.next?.("save draft");
  expect(replace?.text).toContain("reemplazarlo");
  await replace?.next?.("no");
  const resume = await routingCommand({ ...ctx, people: [jo] }, "resume my draft");
  expect(resume?.text).not.toContain("Check the delivery");
  expect(resume?.next).toBeUndefined();
  const discard = await routingCommand(ctx, "borra mi borrador");
  await discard?.next?.("cancela");
  expect(post).not.toHaveBeenCalled();
});

it("deletes the reviewed draft only after an explicit confirmation, without creating a case", async () => {
  const payload = { kind: "notice", recipientId: ana.userId, subject: "Package arrived", dueAt: null };
  vi.spyOn(api, "get").mockResolvedValue({ version: 4, payload });
  const post = vi.spyOn(api, "post").mockResolvedValue({ version: 5, payload: null });
  const review = await routingCommand(ctx, "recupera mi borrador");
  const remove = await review?.next?.("borra el borrador");
  expect(post).not.toHaveBeenCalled();
  await remove?.next?.("bórralo");
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(
    "/api/v1/coordination/draft",
    expect.objectContaining({ body: { version: 4, payload: null } }),
  );
});
