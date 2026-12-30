import { describe, expect, it } from "vitest";
import { namedFurther } from "./personal-send";

// ADR-0189: a word that names a chat stops naming it when the person went on with another name right after it.
describe("namedFurther", () => {
  it("is true when a capitalised word that is not part of the chat's name follows the way", () => {
    expect(namedFurther("Dile a Bea Martín que llego tarde", "Bea", "Bea Ruiz")).toBe(true);
    expect(namedFurther("Dile a Ana García que ya está", "Ana", "Ana")).toBe(true);
    expect(namedFurther("Dile a Ana María López que ya está", "Ana María", "Ana María")).toBe(true);
  });

  it("is false for the chat's own next name, a lower-case word, punctuation or the end of the message", () => {
    expect(namedFurther("Dile a Bea Ruiz que llego tarde", "Bea", "Bea Ruiz")).toBe(false);
    expect(namedFurther("Dile a Bea que llego tarde", "Bea", "Bea Ruiz")).toBe(false);
    expect(namedFurther("Escribe a Bea. Mañana no hay reunión", "Bea", "Bea Ruiz")).toBe(false);
    expect(namedFurther("Escribe a Bea, Mañana no hay reunión", "Bea", "Bea Ruiz")).toBe(false);
    expect(namedFurther("Mándaselo a Bea", "Bea", "Bea Ruiz")).toBe(false);
  });

  it("checks every place the way appears, whole words only, ignoring accents and decomposed text", () => {
    expect(namedFurther("Bea y luego Bea Martín", "Bea", "Bea Ruiz")).toBe(true);
    expect(namedFurther("Beatriz Martín", "Bea", "Bea Ruiz")).toBe(false);
    expect(namedFurther("Dile a ANA Garci\u0301a hola", "Ana", "Ana")).toBe(true);
  });
});
