import { DEFAULT_SKILL_FILE_BYTES, loadSystemSkills, type SystemSkills } from "./loader";

export {
  DEFAULT_SKILL_FILE_BYTES,
  INTERNAL_SKILL_NAMES,
  type LoadSystemSkillsOptions,
  loadSystemSkills,
  type SkillFile,
  type SkillRead,
  type SystemSkill,
  type SystemSkills,
} from "./loader";

/**
 * Skills (the PRD's Skills service, first slice; Phase 07.26 D-21, D-22): server-shipped, read-only system skills.
 * `about-ocw` is listed (plan 12 serves it through `ocw_skill_read`, plan 27 lists it in every turn); `onboarding` is
 * internal (plan 10 injects it into interview turns through `internal("onboarding")`). No route writes a skill, and the
 * module never logs skill text.
 */

let loading: Promise<SystemSkills> | undefined;

/**
 * The shipped system skills, loaded once per process; a rejected load is not kept, so the next call retries. An invalid
 * skill rejects (07.26-12, D-21): `buildApp` awaits this once before any module, so a broken shipped skill stops the API
 * at start-up instead of failing turns later.
 */
export function systemSkills(): Promise<SystemSkills> {
  if (!loading) {
    const pending = loadSystemSkills({
      dir: new URL("./system/", import.meta.url),
      maxFileBytes: DEFAULT_SKILL_FILE_BYTES,
    });
    loading = pending;
    pending.catch(() => {
      if (loading === pending) loading = undefined;
    });
  }
  return loading;
}
