import { randomUUID } from "node:crypto";
import { ROUTINE_TEMPLATES } from "@ocw/contracts";
import { expect, it } from "vitest";
import { routineKey, routineProblem, routineRequest } from "./routine-queries";

it("scopes by workspace and viewer and retains an unchanged request through retries", () => {
  const agent = randomUUID(),
    { cron, instructions } = ROUTINE_TEMPLATES[2];
  expect(routineKey(agent, "a/sam")).not.toEqual(routineKey(agent, "b/sam"));
  const terms = {
    instructions,
    cron,
    timeZone: "Europe/Madrid",
    model: null,
    delivery: "same" as const,
    sourceScope: "memory" as const,
    notifyDone: true,
  };
  const first = routineRequest(terms);
  expect(routineRequest(terms, first)).toEqual(first);
  expect(routineRequest({ ...terms, cron: "30 15 * * 5" }, first).requestId).not.toBe(first.requestId);
  expect(routineProblem(409)).toBe("This changed while you were reviewing it.");
  expect(routineProblem(400, "model_not_allowed")).toContain("allowed model");
});
