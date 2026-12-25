import { expect, it } from "vitest";
import { briefGuidance, workGuidance } from "./work-guidance.js";

it("gives agents executable, schema-valid examples in both languages", async () => {
  const { readWidget } = await import(
    new URL("../../../packages/contracts/src/chat-widget.ts", import.meta.url).href
  );
  for (const q of ["my statistics", "mis estadísticas"]) {
    const text = workGuidance(q);
    const examples = text.split("\n").filter((line) => line.startsWith("{"));
    expect(examples.length).toBeGreaterThanOrEqual(5);
    for (const example of examples)
      expect(readWidget(`\x60\x60\x60ocw-widget\n${example}\n\x60\x60\x60`), example).toBeTruthy();
    expect(text).toContain("never rank");
    expect(text).toContain("mail client");
  }
  expect(briefGuidance("Review", "accepted")).not.toContain("ocw-widget");
});
