import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import type { ToolGuard } from "./tool-guard.js";

/** A parked follow-up must never execute after its API turn has been closed. */
export function runGate(key: string | undefined, active: boolean) {
  if (!active && key && /(?:^|:)ocw:/iu.test(key)) {
    return { outcome: "block" as const, reason: "No active Tandem turn." };
  }
  return undefined;
}
export function registerRunGate(api: OpenClawPluginApi, guard: ToolGuard) {
  api.on("before_agent_run", (_event, ctx) =>
    runGate(ctx.sessionKey, !!guard.activeTurn(ctx.sessionKey ?? "")),
  );
}
