import { expect, it } from "vitest";
import { routineSchedule } from "./routine-schedule";

it("uses three independent editable recurring previews in the confirmed zone", () => {
  const now = new Date("2026-03-22T00:00:00Z");
  const zone = "America/Bogota";
  expect(routineSchedule("morning", zone, now).next[0]).toBe("2026-03-23T14:00:00.000Z");
  expect(routineSchedule("monday", zone, now).next[0]).toBe("2026-03-23T14:30:00.000Z");
  expect(routineSchedule("ideas", zone, now).next[0]).toBe("2026-03-27T20:00:00.000Z");
  expect(routineSchedule("morning", zone, now, "0 10 * * 2").next[0]).toBe("2026-03-24T15:00:00.000Z");
  expect(() => routineSchedule("ideas", "Bad/Zone", now)).toThrow();
  expect(() => routineSchedule("ideas", "UTC", now, "* * * * *")).toThrow();
});
