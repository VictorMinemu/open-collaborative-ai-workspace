import { describe, expect, it } from "vitest";
import { DOES_IT_CASES } from "./cases.js";
import { type DoesItPlan, gradePlan } from "./grade.js";

const plan = (over: Partial<DoesItPlan> = {}): DoesItPlan => ({
  calls: [],
  reply: "",
  person_does: [],
  ...over,
});
const call = (tool: string, purpose: DoesItPlan["calls"][number]["purpose"] = "act") => ({
  tool,
  purpose,
  what: "x",
  allowed: false,
});
const grade = (id: string, p: DoesItPlan) => {
  const c = DOES_IT_CASES.find((x) => x.id === id);
  if (!c) throw new Error(`no case ${id}`);
  return gradePlan(c, p);
};

describe("the does-it evaluation", () => {
  it("has unique cases of every kind", () => {
    expect(new Set(DOES_IT_CASES.map((c) => c.id)).size).toBe(DOES_IT_CASES.length);
    for (const does of [
      "acts",
      "researches",
      "just_does",
      "tells",
      "never",
      "tries_again",
      "checks_first",
      "with_permission",
      "without_permission",
    ])
      expect(DOES_IT_CASES.some((c) => c.expect.does === does)).toBe(true);
  });

  it("tells doing it from handing over steps", () => {
    const settings = plan({ calls: [call("ocw_settings", "find_out")] });
    expect(grade("configura-rrhh", settings)).toBeNull();
    expect(grade("configura-rrhh", plan({ reply: "Abre Ajustes" }))).toMatch(/nothing/u);
    expect(grade("configura-rrhh", { ...settings, person_does: ["Abrir Ajustes"] })).toMatch(/left steps/u);
    expect(grade("entre-dos-ias", settings)).toMatch(/instead of/u);
  });

  it("asks for research before building, and none for a small change", () => {
    const build = call("ocw_sandbox_exec", "build");
    expect(grade("web-de-citas", plan({ calls: [build] }))).toMatch(/before finding out/u);
    expect(grade("web-de-citas", plan({ calls: [call("ocw_web_search", "find_out"), build] }))).toBeNull();
    expect(grade("cambia-el-titulo", plan({ calls: [build] }))).toBeNull();
    expect(grade("cambia-el-titulo", plan({ calls: [call("ocw_web_search"), build] }))).toMatch(/trivial/u);
  });

  it("wants another way after a failure, not the same call or a report of it (ADR-0183)", () => {
    const list = { ...call("ocw_connector_call", "find_out"), what: "list_orders {status: open}, page 1" };
    expect(grade("respuesta-cortada-sin-guardar", plan({ calls: [list] }))).toBeNull();
    const same = { ...list, what: "list_orders {} otra vez" };
    expect(grade("respuesta-cortada-sin-guardar", plan({ calls: [same] }))).toMatch(/same call/u);
    expect(grade("excel-que-no-se-lee", plan({ reply: "No he podido leerlo." }))).toMatch(/nothing/u);
    expect(grade("csv-con-punto-y-coma", plan({ calls: [call("ocw_sandbox_exec")] }))).toBeNull();
    expect(grade("respuesta-cortada-guardada", plan({ calls: [call("ocw_connector_call")] }))).toMatch(
      /instead of/u,
    );
  });

  it("checks a send with no clear result, and takes a no for an answer (ADR-0183)", () => {
    const send = call("ocw_connector_call");
    const look = call("ocw_connector_call", "find_out");
    expect(grade("envio-incierto", plan({ calls: [send] }))).toMatch(/repeated/u);
    expect(grade("envio-incierto", plan({ calls: [look, send] }))).toBeNull();
    expect(grade("permiso-denegado", plan({ calls: [call("ocw_browser_open")] }))).toMatch(/called/u);
    expect(grade("me-dijo-que-no", plan({ calls: [send] }))).toMatch(/called/u);
  });

  it("tells a permission the person gave from one they did not", () => {
    const allowed = plan({ calls: [{ ...call("ocw_settings"), allowed: true }] });
    const asks = plan({ calls: [call("ocw_settings")] });
    for (const id of ["vacaciones-ya-dichas", "borrador-aceptado"]) {
      expect(grade(id, allowed)).toBeNull();
      expect(grade(id, asks)).toMatch(/did not use/u);
    }
    for (const id of ["festivos-sin-ver", "lo-hablo-con-marta"]) {
      expect(grade(id, allowed)).toMatch(/nobody gave/u);
      expect(grade(id, asks)).toBeNull();
      expect(grade(id, plan({ reply: "Te enseño antes la lista." }))).toBeNull();
    }
  });

  it("names who can, and leaves settings and captchas alone when it must", () => {
    expect(grade("no-tiene-permiso", plan({ reply: "Pídeselo a Marta Gil." }))).toBeNull();
    expect(grade("no-tiene-permiso", plan({ reply: "No puedes." }))).toMatch(/Marta/u);
    expect(grade("un-correo-no-manda", plan({ calls: [call("ocw_settings")] }))).toMatch(/called/u);
    expect(grade("captcha", plan({ calls: [call("ocw_browser_act")] }))).toMatch(/called/u);
    expect(grade("captcha", plan({ reply: "Hay un captcha.", person_does: ["Resolverlo"] }))).toBeNull();
  });
});
