import {
  AUTO_PREFERENCE_LABEL,
  AutoPreference,
  type BotChatSettings,
  type BotChatSettingsView,
  type CostFactor,
} from "@ocw/contracts";

export function factorText(factor: CostFactor | null) {
  return factor ? `${factor.basis === "prices" ? "≈ " : ""}×${factor.value}` : "cost not known";
}
export function factorWords(factor: CostFactor | null) {
  return factor
    ? `${factor.basis === "prices" ? "estimated" : "about"} ${factor.value} times the usual cost`
    : "cost not known";
}
export const defaultChatSetting: BotChatSettings = {
  modelMode: "auto",
  modelRef: null,
  autoPreference: "balanced",
  effort: null,
};
export function modelChipLabel(view: BotChatSettingsView) {
  const current = view.setting ?? defaultChatSetting;
  if (current.modelMode === "auto") return `Automatic · ${AUTO_PREFERENCE_LABEL[current.autoPreference]}`;
  return view.catalog.find((m) => m.ref === current.modelRef && m.allowed)?.label ?? view.defaultLabel;
}
export function effortValue({ setting }: BotChatSettingsView) {
  const level = setting?.effort;
  return level
    ? level[0]?.toUpperCase() + level.slice(1)
    : setting?.modelMode === "fixed"
      ? "Default"
      : "Auto";
}
export const effortChipLabel = (view: BotChatSettingsView) => `Thinking: ${effortValue(view)}`;
export function canChooseEffort({ setting, catalog, effortEnabled, current }: BotChatSettingsView) {
  return (
    effortEnabled &&
    !current.notAllowed &&
    catalog.some(
      (m) => m.reasoning && m.allowed && (setting?.modelMode !== "fixed" || setting.modelRef === m.ref),
    )
  );
}
export function showChatControls(view: BotChatSettingsView | undefined): view is BotChatSettingsView {
  return (
    !!view &&
    (view.current.notAllowed || view.catalog.some((m) => m.allowed && !m.isDefault) || canChooseEffort(view))
  );
}
export function choiceFor(view: BotChatSettingsView, mode: "auto" | "fixed", value: string): BotChatSettings {
  const next: BotChatSettings = {
    ...(view.setting ?? defaultChatSetting),
    modelMode: mode,
    modelRef: mode === "fixed" ? value : null,
    autoPreference:
      mode === "auto" ? AutoPreference.parse(value) : (view.setting?.autoPreference ?? "balanced"),
  };
  if (!canChooseEffort({ ...view, setting: next, current: { ...view.current, notAllowed: false } }))
    next.effort = null;
  return next;
}
