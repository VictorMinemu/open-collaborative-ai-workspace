export const BACKGROUND_SCREENS = [
  "recovery-action",
  "recovery-redacted",
  "pulse-off",
  "pulse-review",
  "pulse-limit",
  "pulse-enabled",
  "routines-interview",
  "routine-review",
  "routine-saved",
  "follow-edit",
  "follow-active",
  "follow-evidence",
  "follow-paused",
  "mission-draft",
  "mission-progress",
  "mission-partial",
  "mission-complete",
  "helpers-parallel",
  "helper-approval",
  "helper-result",
  "helpers-stopped",
] as const;
export type Screen = (typeof BACKGROUND_SCREENS)[number];
export const filenames = (name: Screen, width: number) =>
  ["", "-dark"].map((mode) => `0732-${name}-${width}${mode}.png`);
export const backgroundScreenshots = () =>
  BACKGROUND_SCREENS.flatMap((name) => [390, 1440].flatMap((width) => filenames(name, width)));
