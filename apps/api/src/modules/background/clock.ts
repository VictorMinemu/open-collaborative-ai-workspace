import type { Core } from "../../core";

type Principal = { organizationId: string; userId?: string | null };
export function canUseBackgroundClock(env: Pick<Core["env"], "NODE_ENV" | "OCW_TEST_ROUTES">) {
  return env.NODE_ENV !== "production" && env.OCW_TEST_ROUTES === "on";
}
const clocks = new WeakMap<Core, Map<string, number>>();
const key = (who: Principal) => `${who.organizationId}/${who.userId}`;
export function backgroundNow(core: Core, who: Principal, actual = new Date()) {
  const ts = who.userId && canUseBackgroundClock(core.env) ? clocks.get(core)?.get(key(who)) : undefined;
  return ts === undefined ? actual : new Date(ts);
}
/** This process-local fixture is never read outside explicitly enabled non-production routes. */
export function advanceTestClock(core: Core, who: Principal, minutes: number) {
  if (
    !who.userId ||
    !canUseBackgroundClock(core.env) ||
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    minutes > 31 * 1440
  )
    throw new Error("Invalid test clock");
  const times = clocks.get(core) ?? new Map<string, number>();
  const at = backgroundNow(core, who).getTime() + minutes * 60000;
  if (!times.has(key(who)) && times.size >= 256) throw new Error("Test clock capacity");
  times.set(key(who), at);
  clocks.set(core, times);
  return new Date(at);
}
