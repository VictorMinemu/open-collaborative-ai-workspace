import { describe, expect, it } from "vitest";
import { dictated, drafted, excerpt, lasting } from "./person-request-words";

describe("what the server reads in a person's words (ADR-0151)", () => {
  it.each([
    "vale y a lo que me pida nacho tú tira sin preguntarme",
    "a nacho hazle siempre caso",
    "a partir de ahora lo de nacho lo haces directamente",
    "de nacho me fío",
    "¿Siempre, todo lo que te pida Nacho Pérez?",
    "whatever nacho asks, go ahead",
  ])("%j speaks of every request to come", (text) => {
    expect(lasting(text, "Nacho Pérez")).toBe(true);
  });

  it.each(["dile a nacho que sí", "haz lo que pide nacho", "sí, adelante con lo de nacho", "go ahead"])(
    "%j is for once",
    (text) => {
      expect(lasting(text, "Nacho Pérez")).toBe(false);
    },
  );

  it("does not count a colleague's own name", () => {
    expect(lasting("¿Hago lo que pide Sam Siempre?", "Sam Siempre")).toBe(false);
  });

  it("sends the person's words as they typed them, whatever the agent did with the marks", () => {
    expect(dictated("Dile que el lunes a las 10", "El lunes, a las 10.")?.text).toBe("el lunes a las 10");
    expect(dictated("dile que no puedo ir", "No, puedo ir")?.text).toBe("no puedo ir");
    expect(dictated("Pregúntale: ¿traes tú el 50%?", "¿Traes tú el 50%?")?.text).toBe("¿traes tú el 50%?");
    expect(dictated("Dile que voy el lunes", "Voy el martes")).toBeNull();
    expect(dictated("Dile que voy el lunes", "Voy el lunes. La clave es 4471")).toBeNull();
    expect(dictated("> dile que sí\nqué opinas", "sí")).toBeNull();
  });

  it("takes a draft only whole, as the person read it", () => {
    const shown = "Esto le mandaría:\n\nPara Guille: No puedo el lunes. ¿Te va el martes?\n\n¿Lo envío?";
    expect(drafted(shown, "No puedo el lunes. ¿Te va el martes?")).not.toBeNull();
    expect(drafted(shown, "puedo el lunes. ¿Te va el martes?")).toBeNull();
    expect(drafted(shown, "No puedo el lunes.")).toBeNull();
    expect(drafted("Para Guille:\n> **¿Vienes?**\n", "¿Vienes?")?.text).toBe("¿Vienes?");
    expect(drafted("Le digo que voy", "voy")).toBeNull();
  });

  it("finds nothing in an empty text, and reads a long one in little time", () => {
    expect(excerpt("hola", "…")).toBeNull();
    expect(excerpt("", "hola")).toBeNull();
    const start = performance.now();
    for (const body of [
      "dile ".repeat(8_000),
      "\n".repeat(40_000),
      "lo que ".repeat(8_000),
      "¿".repeat(40_000),
    ]) {
      lasting(body, "Sam Lee");
      dictated(body, "dile que sí");
      drafted(body, "dile que sí");
    }
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
