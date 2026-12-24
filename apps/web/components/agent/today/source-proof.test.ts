import type { CoordinationCase } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { answer } from "./dialogue";
import { type Context, language } from "./language";
import { isSourceProofCommand, sourceProofCommand } from "./source-proof";

const item: CoordinationCase = {
  id: crypto.randomUUID(),
  senderId: crypto.randomUUID(),
  recipientId: crypto.randomUUID(),
  subject: "Delivery",
  kind: "request",
  state: "requested",
  dueAt: null,
  version: 2,
  events: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
const ctx: Context = {
  say: language(true),
  viewer: item.senderId,
  items: [item],
  people: [],
  agentId: crypto.randomUUID(),
  zone: "UTC",
  hours: 24,
  canWrite: true,
  name: () => "",
  setHours: vi.fn(),
  prepare: vi.fn(),
  refreshHr: vi.fn(),
  refreshWork: vi.fn(),
};
const source = { kind: "board", label: "Revisión de fechas", id: crypto.randomUUID() };
const current = { status: "observed", source, caseVersion: 2, version: 1, sourceVersion: "5" };
afterEach(() => vi.restoreAllMocks());

it("selects a named source privately and binds its reviewed revision once, never deciding the request", async () => {
  const get = vi.spyOn(api, "get").mockResolvedValue({ items: [source], nextCursor: null });
  const post = vi.spyOn(api, "post").mockResolvedValue(current);
  const review = await sourceProofCommand(ctx, "Vincula la tarjeta Revisión de fechas", item);
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledTimes(1);
  expect(review?.text).toContain("Revisión de fechas");
  expect(review?.text).toContain("Delivery");
  await Promise.all([review?.next?.("Sí"), review?.next?.("Sí")]);
  expect(post).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenLastCalledWith(
    `/api/v1/coordination/${item.id}/source-proof`,
    expect.objectContaining({
      body: {
        action: "bind",
        source: { kind: "board", id: source.id },
        agentId: ctx.agentId,
        caseVersion: 2,
        version: 1,
        sourceVersion: "5",
        matched: true,
      },
    }),
  );
});
it("never selects ambiguous labels or confirms a stale result", async () => {
  vi.spyOn(api, "get")
    .mockResolvedValueOnce({ items: [source, { ...source, id: crypto.randomUUID() }], nextCursor: null })
    .mockResolvedValueOnce({ ...current, status: "changed" });
  const post = vi.spyOn(api, "post");
  const choices = await sourceProofCommand(ctx, "Vincula la tarjeta Revisión de fechas", item);
  expect(choices?.text).toContain("2.");
  const changed = await sourceProofCommand(ctx, "¿Qué dice la fuente?", item);
  expect(changed?.text).toContain("cambiado");
  expect(post).not.toHaveBeenCalled();
});
it("does not mistake a notice or a delivery decision for evidence", async () => {
  expect(isSourceProofCommand("Avisa a Nacho de la tarjeta")).toBe(false);
  expect(isSourceProofCommand("Verifico la entrega")).toBe(false);
  expect(isSourceProofCommand("Check the source")).toBe(true);
  const get = vi.spyOn(api, "get");
  expect((await sourceProofCommand(ctx, "Comprueba la fuente", { ...item, kind: "notice" }))?.text).toContain(
    "encargo",
  );
  expect(get).not.toHaveBeenCalled();
});
it("drops the claim after lost access and requests consent before withdrawal", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ status: "unavailable", version: 2, caseVersion: 2 });
  const post = vi.spyOn(api, "post").mockResolvedValue({ status: "unbound", version: 3, caseVersion: 2 });
  const check = await sourceProofCommand(ctx, "Comprueba la fuente", item);
  expect(check?.text).toContain("acceso");
  const ask = await sourceProofCommand(ctx, "Desvincula la fuente", item);
  expect(post).not.toHaveBeenCalled();
  await ask?.next?.("Sí");
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining("source-proof"),
    expect.objectContaining({ body: { action: "withdraw", version: 2, caseVersion: 2 } }),
  );
});
it("rechecks an existing reference in the dialogue without making someone choose the same source again", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ ...current, status: "changed" });
  const post = vi.spyOn(api, "post").mockResolvedValue(current);
  const update = await answer(ctx, "Actualiza la fuente", undefined, item);
  expect(post).toHaveBeenCalledWith(
    expect.stringContaining("source-proof"),
    expect.objectContaining({
      body: {
        action: "preview",
        caseVersion: 2,
        agentId: ctx.agentId,
        source: { kind: "board", id: source.id },
      },
    }),
  );
  expect(update?.text).toContain("terminada");
  await answer(ctx, "No", update);
  expect(post).toHaveBeenCalledTimes(1);
});
it("does not project a live fact onto a different request revision", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ ...current, caseVersion: 3 });
  const response = await sourceProofCommand(ctx, "Comprueba la fuente", item);
  expect(response?.text).not.toContain(source.label);
  expect(response?.text).toContain("cambiado");
});
