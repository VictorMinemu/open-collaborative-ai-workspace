import { expect, it } from "vitest";
import { currentBoot } from "./boot-session.js";

it("names this start of the system, the same one every time", () => {
  const boot = currentBoot();
  expect(boot.session).toMatch(process.platform === "win32" ? /^windows-[0-9a-f]+$/ : /^[0-9a-f-]{36}$/);
  expect(currentBoot().session).toBe(boot.session);
  expect(boot.at).toBeLessThan(Date.now());
});
