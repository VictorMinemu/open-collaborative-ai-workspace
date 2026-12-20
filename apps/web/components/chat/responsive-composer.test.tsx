import { expect, it } from "vitest";
import { composerBounds, dispatchOnce } from "./composer-viewport";

it("measures the visual keyboard once across viewport resize, panning and zoom", () => {
  const available = (height: number, offsetTop = 0, scale = 1) =>
    composerBounds(844, { height, offsetTop, scale });
  expect(available(844)).toMatchObject({ inset: 0 });
  expect(available(484)).toMatchObject({ inset: 360 });
  expect(available(484, 80)).toMatchObject({ inset: 280 });
  expect(available(484, 0, 2).inset).toBe(0);
  expect(composerBounds(360, { height: 360, offsetTop: 0, scale: 1 }).inset).toBe(0);
  expect(composerBounds(640, null).inset).toBe(0);
  for (const h of [200, 300, 390, 480, 760, 844, 1280]) {
    const bounds = available(h);
    expect(bounds.editor).toBeLessThanOrEqual(Math.min(240, h / 3));
    expect(bounds.editor).toBeGreaterThanOrEqual(44);
    expect(bounds.inset).toBeGreaterThanOrEqual(0);
  }
});
it("accepts one dispatch per uncommitted draft and can send identical text again after it clears", () => {
  const gate = dispatchOnce();
  expect(gate.claim()).toBe(true);
  expect(gate.claim()).toBe(false);
  gate.reset();
  expect(gate.claim()).toBe(true);
  expect(gate.claim()).toBe(false);
});

it("caps the whole tray against the remaining visual height even when layout media queries stay wide", () => {
  const compact = composerBounds(844, { height: 320, offsetTop: 28, scale: 1 });
  expect(compact).toMatchObject({ tray: 169, compact: true });
  expect(composerBounds(844, { height: 640, offsetTop: 0, scale: 1 }).compact).toBe(false);
  expect(composerBounds(520, null).compact).toBe(true);
  expect(composerBounds(844, { height: 320, offsetTop: 0, scale: 2 }).compact).toBe(false);
  for (const offsetTop of [Number.NaN, Number.POSITIVE_INFINITY, -40])
    expect(composerBounds(844, { height: 390, offsetTop, scale: 1 }).inset).toBe(454);
});
