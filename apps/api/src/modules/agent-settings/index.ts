/** Settings a person changes by asking their own agent (ADR-0161). */
export { companySettings } from "./company";
export { mySettings } from "./me";
export { distinctNames, type SettingsFact, type SettingsPart } from "./rows";
export { type AgentSettings, createAgentSettings } from "./service";
export { memberNames, namesToAsk, type SettingsAreaHandler, type SettingsAreas } from "./types";
