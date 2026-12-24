import type { AgentColor } from "@ocw/contracts";
import { agentColorVar } from "@/lib/agent-colors";
import { cn } from "@/lib/utils";

/**
 * The agent's identity colour as an 10 px dot (07.23 D-08, UI-SPEC § 3.3 place 1), beside or on the agent's avatar.
 * Decorative: the agent's name always says who it is (A2, N5), so the dot is hidden from assistive technology.
 */
export function AgentColorDot({ color, className }: { color: AgentColor; className?: string }) {
  return (
    <span
      aria-hidden
      data-color={color}
      className={cn("inline-block size-2.5 shrink-0 rounded-full ring-2", className)}
      style={{ backgroundColor: agentColorVar(color) }}
    />
  );
}
