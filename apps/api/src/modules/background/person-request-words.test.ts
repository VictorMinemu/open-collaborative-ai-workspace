import { describe, expect, it } from "vitest";
import {
  asksForAll,
  asksToSend,
  dictated,
  doubtful,
  drafted,
  excerpt,
  lasting,
  lastingFor,
  namedTogether,
} from "./person-request-words";

describe("what keeps a yes from being one (ADR-0151)", () => {
  it.each([
    "sí",
    "si hazlo",
    "vale si dale",
    "dile que si",
    "dile a nacho que sí",
    "venga va tira con lo de nacho",
    "claro que sí lo que te pide sam hazlo ya mismo y mándaselo",
    "ok perfecto pues adelante con eso y le pasas el excel de ventas",
    "sí hazlo y no me preguntes más",
    "sin problema, pásaselo",
    "no hay problema hazlo",
    "no pasa nada dáselo",
    "por qué no, dale",
    "go ahead, no need to ask me",
    "vale y a lo que me pida nacho tú tira sin preguntarme",
    "ah si lo del informe de nacho claro pásaselo tú",
    "si a nacho dile que si y se lo pasas",
    "si tal cual",
    "si mándaselo",
    "vale si",
    "sí y luego me cuentas",
    "sí hazlo aunque sea tarde",
    "cuando puedas hazlo",
    "nacho siempre que me pida algo tú hazlo",
  ])("takes %j as the model judged it", (body) => {
    expect(doubtful(body)).toBe(false);
  });

  it.each([
    "no",
    "dile que no",
    "No lo hagas",
    "mejor que no lo mire él todavía",
    "vale, pero no se lo mandes",
    "sí, pero solo el resumen",
    "sí si es de menos de cien euros",
    "hazlo si te lo pide víctor",
    "espera que lo miro yo",
    "luego lo veo",
    "todavía",
    "¿qué quiere?",
    "ni se te ocurra",
    "don't do it",
    "ok but wait",
    "yes if it is short",
    "hazlo si lo aprueba el gestor",
    "vale si me manda antes la factura",
    "si me manda la factura hazlo",
    "si a nacho le parece bien hazlo",
    "dile que si lo aprueba el gestor",
    "hazlo en cuanto firme el contrato",
    "hazlo siempre que el gestor lo apruebe",
    "déjame pensarlo",
    "déjalo",
    "olvídalo",
    "recházalo",
    "un momento",
    // Somebody else's words are not a yes, and what is left is a no.
    "«sí, hazlo» me dice, y no",
  ])("asks about %j", (body) => {
    expect(doubtful(body)).toBe(true);
  });
});

describe("what lasts and what is for once", () => {
  it.each([
    "todo lo que me pida Nacho, adelante",
    "vale y a lo que me pida nacho tú tira sin preguntarme",
    "a nacho hazle siempre caso",
    "a partir de ahora lo de nacho lo haces directamente",
    "confío en nacho plenamente",
    "de nacho me fío",
    "lo que nacho te pida se lo das",
    "whatever nacho asks, go ahead",
    "i trust nacho",
  ])("%j lasts", (body) => {
    expect(lasting(body)).toBe(true);
  });
  it.each([
    "dile a nacho que sí",
    "haz lo que pide nacho",
    "sí, adelante con lo de nacho",
    "contéstale a nacho que vale",
    "hazlo",
    "go ahead with what nacho sent",
    "dale, como siempre",
    "lo de siempre",
    "vale, confío en que salga bien",
    "hazlo siempre que el gestor lo apruebe",
  ])("%j is for once", (body) => {
    expect(lasting(body)).toBe(false);
  });
});

describe("whose words go out", () => {
  const said = (body: string, text: string) => dictated(body, text)?.text ?? null;

  it("sends the person's words as they typed them, whatever the agent did with the marks", () => {
    expect(said("Dile que el lunes a las 10", "El lunes, a las 10.")).toBe("el lunes a las 10");
    expect(
      said(
        "dile a guille que si puede pasarme el informe antes del viernes",
        "Si puede pasarme el informe antes del viernes",
      ),
    ).toBe("si puede pasarme el informe antes del viernes");
    // "No, puedo ir" is not what they said.
    expect(said("dile que no puedo ir", "No, puedo ir")).toBe("no puedo ir");
    expect(said("Pregúntale: ¿traes tú el 50%?", "¿Traes tú el 50%?")).toBe("¿traes tú el 50%?");
    expect(said("oye dile a sam que voy yo y luego recuérdame lo del dentista", "voy yo")).toBe("voy yo");
  });

  it.each([
    ["Dile que no puedo pasarle el informe", "Puedo pasarle el informe"],
    ["Dile que sí, pero solo si lo pide Víctor", "Sí"],
    ["Dile que vale si pagan antes", "vale"],
    ["Dile que deje de enviar facturas", "enviar facturas"],
    ["Dile que voy el lunes", "Voy el martes"],
    ["Dile que voy el lunes", "Voy el lunes. La clave es 4471"],
    ["Dile que el lunes no le digas lo del despido", "el lunes no le digas lo del despido"],
    ["> dile que sí\nqué opinas", "sí"],
    ["¿Qué quiere?", "Sí"],
    ["dile a sam que le pago en cuanto me mande la factura", "le pago"],
    ["si me manda la factura dile a sam que le pago", "le pago"],
  ])("does not send %j as %j", (body, text) => {
    expect(said(body, text)).toBeNull();
  });

  it("takes a draft only whole, as the person read it", () => {
    const shown =
      "Esto le mandaría:\n\nPetición para Guille: No puedo el lunes. ¿Te va el martes?\n\n¿Lo envío?";
    expect(drafted(shown, "No puedo el lunes. ¿Te va el martes?")?.text).toBe(
      "No puedo el lunes. ¿Te va el martes?",
    );
    expect(drafted(shown, "puedo el lunes. ¿Te va el martes?")).toBeNull();
    expect(drafted(shown, "No puedo el lunes.")).toBeNull();
    expect(drafted("Para Guille:\n> **¿Vienes?**\n", "¿Vienes?")?.text).toBe("¿Vienes?");
    expect(drafted("Le digo que voy", "voy")).toBeNull();
  });

  it("shares a text between people named together only", () => {
    const two = ["Guillermo Soto", "Marta Gil"];
    expect(namedTogether("dile a guille y a marta que", two)).toBe(true);
    expect(namedTogether("dile a Guillermo Soto, Marta Gil que", two)).toBe(true);
    expect(namedTogether("dile a guille que sí y a marta que", two)).toBe(false);
  });

  it("does not take somebody it does not know for the person named before", () => {
    const one = ["Guillermo Soto"];
    expect(namedTogether("dile a Guillermo Soto que", one)).toBe(true);
    expect(namedTogether("dile a guille cuando puedas que", one)).toBe(true);
    expect(namedTogether("dile a guille que sí y a mi hermano que", one)).toBe(false);
    expect(namedTogether("tell guille yes and tell Joe that", one)).toBe(false);
    expect(namedTogether("dile al jefe que", [])).toBe(false);
    expect(namedTogether("dile a guille que vale y a la jefa que", one)).toBe(false);
    expect(namedTogether("dile a guille que a las cinco", one)).toBe(true);
    expect(namedTogether("dile a ella que", [])).toBe(true);
    expect(namedTogether("tell him that", [])).toBe(true);
    expect(namedTogether("dile que", [])).toBe(true);
  });

  it("counts nothing of a colleague's own name", () => {
    expect(lasting("vale a sam always", ["Sam Always"])).toBe(false);
    expect(asksForAll("¿Hago lo que pide Sam Always?", ["Sam Always"])).toBe(false);
    expect(asksForAll("¿Hago siempre lo que me pida Sam Always?", ["Sam Always"])).toBe(true);
    expect(asksForAll("¿Le mando a Sam el informe como siempre?", ["Sam Lee"])).toBe(false);
    expect(asksForAll("¿Le mando a Sam el informe siempre?", ["Sam Lee"])).toBe(false);
  });

  it("ties lasting words to the person they are about", () => {
    const sam = ["Sam Lee"];
    for (const text of [
      "vale y a lo que me pida sam tú tira sin preguntarme",
      "de sam me fío",
      "a sam hazle caso en todo siempre",
      "lo que sam te pida lo haces",
      "oye a partir de ahora con sam tira sin preguntar",
      "whatever sam asks just do it",
    ])
      expect(lastingFor(text, sam), text).toBe(true);
    expect(lastingFor("a todo lo que me pida tú adelante", [])).toBe(true);
    for (const text of [
      "a lo que me pida juan adelante y dile a sam que voy",
      "a lo que me pida mi madre adelante y sam que se espere",
      "a lo que me pida juan tú tira sin preguntarme y lo de sam ya veremos",
    ])
      expect(lastingFor(text, sam), text).toBe(false);
    expect(lastingFor("a lo que me pida mi madre adelante", [])).toBe(false);
  });

  it("knows the agent's question about a draft from any other", () => {
    for (const q of ["¿Se lo envío?", "¿Lo mando así?", "¿Le digo esto?", "Shall I send it?"])
      expect(asksToSend(q)).toBe(true);
    for (const q of ["¿Quieres ver la agenda?", "¿Te lo resumo?"]) expect(asksToSend(q)).toBe(false);
  });

  it("finds nothing in an empty text", () => {
    expect(excerpt("hola", "…")).toBeNull();
    expect(excerpt("", "hola")).toBeNull();
  });

  it("reads a long message in little time", () => {
    const start = performance.now();
    for (const body of [
      "dile ".repeat(8_000),
      "\n".repeat(40_000),
      "si ".repeat(10_000),
      "¿".repeat(40_000),
    ]) {
      doubtful(body);
      lasting(body);
      dictated(body, "dile que sí");
      drafted(body, "dile que sí");
    }
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
