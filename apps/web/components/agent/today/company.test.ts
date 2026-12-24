import type { Member } from "@ocw/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { type Context, language } from "./language";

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

import { answer, isDeskCommand } from "./dialogue";
import type { Reply } from "./language";

const steps = [
  { stage: 1, work: "prepare un portátil", role: "Sistemas", when: "internal", hours: 12 },
  { stage: 1, work: "organice la bienvenida", role: "RRHH", when: "always", hours: 24 },
  { stage: 2, work: "reserve la sala", role: "Operaciones", when: "always", hours: 24 },
];
const definition = { name: "alta", id: crypto.randomUUID(), unitId: null, version: 1, editions: [steps] };
const desk = { scopes: [{ id: null, name: "", canPublish: true }], definitions: [definition], runs: [] };
afterEach(() => vi.restoreAllMocks());
async function turn(input: string, prior?: Reply) {
  const reply = await answer(ctx, input, prior);
  if (!reply) throw new Error("Unrecognized turn " + input);
  return reply;
}
it("teaches parallel and gated work and previews two branches without sending", async () => {
  vi.spyOn(api, "get").mockResolvedValue({ ...desk, definitions: [] });
  const post = vi.spyOn(api, "post").mockResolvedValue(desk);
  const body =
    "Aprende el flujo de alta: pide a Sistemas que prepare un portátil en 12 horas solo si es interno y pide a RRHH que organice la bienvenida. Después pide a Operaciones que reserve la sala";
  expect(isDeskCommand(body)).toBe(true);
  const preview = await turn(body);
  expect(preview.text).toContain("Sistemas");
  expect(preview.text).toContain("Externo");
  expect(post).not.toHaveBeenCalled();
  await turn("Publícalo", preview);
  expect(post).toHaveBeenCalledWith(
    "/api/v1/company-processes",
    expect.objectContaining({ body: { action: "publish", version: 0, unitId: null, name: "alta", steps } }),
  );
});
it("reviews names and conditional recipients, permits correction and rejects a second send", async () => {
  vi.spyOn(api, "get").mockResolvedValue(desk);
  const post = vi.spyOn(api, "post").mockResolvedValue(desk);
  let draft = await turn("Inicia el flujo de alta para EXT-7");
  draft = await turn("Externo", draft);
  expect(draft.text).not.toContain("portátil");
  draft = await turn("Ana", draft);
  draft = await turn("Jo", draft);
  draft = await turn("Cambia el paso 2 a Teo", draft);
  expect(draft.text).toContain("Teo Ruiz");
  expect(post).not.toHaveBeenCalled();
  await Promise.all([turn("Sí", draft), turn("Sí", draft)]);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith(
    "/api/v1/company-processes",
    expect.objectContaining({
      body: expect.objectContaining({
        action: "start",
        reference: "EXT-7",
        recipients: [ana.userId, teo.userId],
      }),
    }),
  );
});
it("restores by publishing a new reviewed version and rejects hidden writes", async () => {
  vi.spyOn(api, "get").mockResolvedValue({
    ...desk,
    definitions: [{ ...definition, version: 2, editions: [steps, steps.slice(1)] }],
  });
  const post = vi.spyOn(api, "post").mockResolvedValue(desk);
  const preview = await turn("Restaura el flujo de alta a la versión 1");
  await turn("No", preview);
  expect(post).not.toHaveBeenCalled();
  await turn("Sí", await turn("Restaura el flujo de alta a la versión 1"));
  expect(post).toHaveBeenCalledWith(
    "/api/v1/company-processes",
    expect.objectContaining({ body: expect.objectContaining({ action: "publish", version: 2, steps }) }),
  );
});
it("starts with a plain company question and reviews the chosen audience without changing policy privately", async () => {
  const unit = { name: "Taller", id: crypto.randomUUID(), canPublish: true };
  vi.spyOn(api, "get").mockResolvedValue({ ...desk, scopes: [...desk.scopes, unit] });
  const post = vi.spyOn(api, "post").mockResolvedValue(desk);
  let draft = await turn("Quiero configurar mi empresa");
  expect(draft.text).toContain("Taller");
  draft = await turn("montaje", draft);
  draft = await turn(
    "Pide a Compras que confirme el pedido en 6 horas y luego pide a Taller que reserve un turno",
    draft,
  );
  draft = await turn("Taller", draft);
  expect(draft.text).toContain("Compras → Taller");
  expect(draft.text).not.toContain("horas y");
  expect(post).not.toHaveBeenCalled();
  await turn("Sí", draft);
  expect(post).toHaveBeenCalledWith(
    "/api/v1/company-processes",
    expect.objectContaining({
      body: expect.objectContaining({
        name: "montaje",
        unitId: unit.id,
        version: 0,
        steps: [expect.objectContaining({ hours: 6 }), expect.objectContaining({ stage: 2 })],
      }),
    }),
  );
});
it("explains which rules changed and only suggests a backup from repeated owner history", async () => {
  const past = {
    definitionId: definition.id,
    definitionVersion: 2,
    steps: [{ ...steps[1], previous: ["old-case"] }],
  };
  const get = vi.spyOn(api, "get").mockResolvedValue({
    ...desk,
    definitions: [{ ...definition, version: 2, editions: [steps, steps.slice(1)] }],
    runs: [past, past],
  });
  const post = vi.spyOn(api, "post");
  const history = await turn("¿Qué cambió en el flujo de alta?");
  expect(history.text).toContain("v1");
  expect(history.text).toContain("v2");
  expect(history.text).toContain("portátil");
  expect((await turn("Mejora el flujo de alta")).text).toContain("suplente");
  get.mockResolvedValue({ ...desk, runs: [past, past] });
  expect((await turn("Mejora el flujo de alta")).text).not.toContain("suplente");
  expect(post).not.toHaveBeenCalled();
});
it("teaches a routine without defining keywords or activating a trigger", async () => {
  vi.spyOn(api, "get").mockResolvedValue(desk);
  const post = vi.spyOn(api, "post");
  const draft = await turn(
    "Cuando haya una incorporación, pide a Soporte que prepare el acceso y luego pide a RRHH que confirme la fecha",
  );
  expect(draft.text).toContain("Soporte → RRHH");
  expect(draft.text).toContain("manualmente");
  await turn("Cancela", draft);
  expect(post).not.toHaveBeenCalled();
});
