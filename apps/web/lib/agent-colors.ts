import type { AgentColor } from "@ocw/contracts";

/**
 * The agent identity colours (07.23 D-08, UI-SPEC § 3.3, A2): one closed palette of 8 categorical colours, declared as
 * CSS variables in `app/globals.css` (`--agent-<key>` and `--agent-<key>-soft`, both themes). These are the same oklch
 * strings, so `agent-colors.test.ts` can prove every solid ≥ 4.5:1 on `--background`, `--card` and `--sidebar` and the
 * swatch check mark readable; a drift between this table and the CSS fails that test.
 *
 * Where a colour may appear is closed too (§ 3.3): the colour dot, the emoji tile (soft), the dock/window top border,
 * the unread and working dots and the Colour swatches. Never text, buttons, links, focus rings or the nav, and never
 * without the agent's name beside it (N5).
 */
export const AGENT_COLOR_VALUES = {
  light: {
    indigo: "oklch(0.511 0.262 276.97)",
    violet: "oklch(0.541 0.281 293.01)",
    fuchsia: "oklch(0.518 0.253 323.95)",
    rose: "oklch(0.514 0.222 16.94)",
    amber: "oklch(0.555 0.163 49)",
    emerald: "oklch(0.508 0.118 165.61)",
    sky: "oklch(0.5 0.134 242.75)",
    slate: "oklch(0.446 0.043 257.28)",
  },
  dark: {
    indigo: "oklch(0.673 0.182 276.94)",
    violet: "oklch(0.702 0.183 293.54)",
    fuchsia: "oklch(0.74 0.238 322.16)",
    rose: "oklch(0.712 0.194 13.43)",
    amber: "oklch(0.828 0.189 84.43)",
    emerald: "oklch(0.765 0.177 163.22)",
    sky: "oklch(0.746 0.16 232.66)",
    slate: "oklch(0.704 0.04 256.79)",
  },
} as const satisfies Record<"light" | "dark", Record<AgentColor, string>>;

/** The agent's solid colour (dots, the 2 px top border, swatches). */
export function agentColorVar(key: AgentColor): string {
  return `var(--agent-${key})`;
}

/** The agent's soft mix (the emoji tile, the collapsed dock tile): 14 % in light, 22 % in dark. */
export function agentSoftVar(key: AgentColor): string {
  return `var(--agent-${key}-soft)`;
}
