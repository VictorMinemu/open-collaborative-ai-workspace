/** Shared by the running projects and the offline proof checker. This list
 * never shrinks to match whichever integrations happen to be installed. */
export const agentScenarios = [
  "switch",
  "no-agent",
  "empty",
  "interview",
  "import",
  "search",
  "pinned",
  "archived",
  "rename",
  "chat",
  "file-selection",
  "quote",
  "copy",
  "pin",
  "export",
  "queue",
  "steer",
  "model",
  "stop",
  "question-card",
  "task-card",
  "approval-card",
  "file-card",
  "approvals",
  "notices",
  "scheduled",
  "files",
  "activity",
  "files-history",
  "account-selection",
  "account-activity",
  "remembered-permissions",
  "permission-revoked",
  "reliability",
  "follow-ups",
  "missions",
  "pulse",
  "routines",
  "context",
  "quorum",
  "human-only",
  "rich-replies",
  "forms",
  "isolated-preview",
  "delegation",
  "sharing",
  "meetings",
  "personal-usage",
  "dock",
  "detached",
  "stale-member",
] as const;
export type AgentScenario = (typeof agentScenarios)[number];
export const allWidths = [320, 390, 480, 639, 640, 767, 768, 1023, 1024, 1279, 1280, 1440] as const;
export const webChecks = [
  "entry",
  "action",
  "refusal",
  "focus",
  "fit",
  "keyboard",
  "touch",
  "safeArea",
] as const;
export type WebProfile = {
  width: (typeof allWidths)[number];
  height: number;
  theme: "light" | "dark";
  motion: "normal" | "reduce";
  text: 100 | 200;
};
export type WebCase = WebProfile & { surface: "browser" | "electron"; branch: AgentScenario };
function regular(width: WebProfile["width"]): WebProfile {
  return {
    width,
    height: width === 480 ? 760 : width < 1024 ? 844 : 900,
    theme: "light",
    motion: "normal",
    text: 100,
  };
}
export const mainProfiles: WebProfile[] = [];
for (const width of [390, 1440] as const)
  for (const theme of ["light", "dark"] as const)
    for (const motion of ["normal", "reduce"] as const)
      for (const text of [100, 200] as const) mainProfiles.push({ ...regular(width), theme, motion, text });

export const browserProfiles = [
  ...mainProfiles,
  ...allWidths.filter((w) => w !== 390 && w !== 1440).map(regular),
];
/** The question, selected account, draft request and explicit denial each
 * start a real personal turn. Use independent owners for each primary theme
 * and the boundary widths, with the complete review on the same account. */
export function accountOwnerGroups(profiles: readonly WebProfile[]) {
  const primary = new Set(mainProfiles.map((row) => row.width));
  return [
    profiles.filter((row) => primary.has(row.width) && row.theme === "light"),
    profiles.filter((row) => primary.has(row.width) && row.theme === "dark"),
    profiles.filter((row) => !primary.has(row.width)),
  ].filter((group) => group.length > 0);
}

// The desktop host opens its dock at 1024 × 800. The checked child window
// has its own 480 × 760 viewport, verified independently in the smoke test.
export const electronProfiles = [
  { ...regular(1024), height: 800, branch: "dock", surface: "electron" },
  { ...regular(480), branch: "detached", surface: "electron" },
] as const satisfies readonly WebCase[];
export function webCases(): WebCase[] {
  const cases: WebCase[] = [];
  for (const profile of browserProfiles) {
    for (const branch of agentScenarios) cases.push({ ...profile, branch, surface: "browser" });
  }
  cases.push(...electronProfiles);
  return cases;
}
export function webCaseKey(row: WebCase) {
  return [row.surface, row.branch, row.width, row.height, row.theme, row.motion, row.text].join("-");
}
