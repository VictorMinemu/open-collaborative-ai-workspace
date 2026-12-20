import { expect, it } from "vitest";
import { exportLimit } from "./export-limit";

it("bounds in-flight memory before querying or rendering and releases the slot on every path", async () => {
  const run = exportLimit(1);
  let finish: () => void = () => {};
  const first = run(
    async () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  await expect(run(async () => "second")).rejects.toMatchObject({ code: "export_busy" });
  finish();
  await first;
  await expect(
    run(async () => {
      throw new Error("render failed");
    }),
  ).rejects.toThrow("render failed");
  expect(await run(async () => "ready")).toBe("ready");
});
