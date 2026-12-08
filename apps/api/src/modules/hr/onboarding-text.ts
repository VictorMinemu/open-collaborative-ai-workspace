/**
 * Phase 07.21-07 (D-01, D-22, PD-08, PD-09; ADR-0056): the fixed sentences of the onboarding conversation, posted by
 * the HR agent with no model turn (`onboarding-notify.ts`). Composed from the person's first name, their stored name
 * and the organization's field labels only: never a profile value, an email or a link to an invitation. Stored names
 * and labels are made markdown-inert first, so they can never add a link, an image or emphasis to the message.
 */

/**
 * Markdown-inert text: a stored name or label never becomes a link, an image, an autolink or emphasis in the agent's
 * message. Parentheses stay as typed (a label like "Emergency contact (name and phone)"): without an unescaped `[`
 * they can never form a link.
 */
export const inert = (v: string): string => v.replace(/[\\`*_[\]<>~|!#]/g, (c) => `\\${c}`);

const clip = (v: string, max: number): string => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

/** Labels as one list (each bounded; the field list itself is bounded by the contracts). */
const labelList = (labels: readonly string[]): string => labels.map((l) => inert(clip(l, 60))).join(", ");

/** The first word of a display name (the welcome's greeting); "there" when the name is empty. */
export function firstNameOf(displayName: string): string {
  return displayName.trim().split(/\s+/)[0] || "there";
}

/**
 * D-01, D-22, PD-08: the welcome in the new member's 1:1 DM with the HR agent: the fields still to collect (labels
 * only) and My HR › Profile as the private way to fill them in.
 */
export function welcomeText(p: {
  firstName: string;
  labels: readonly string[];
  profilePath: string;
}): string {
  return (
    `Welcome, ${inert(clip(p.firstName, 60))}! I'm the HR agent. To finish your record I need: ` +
    `${labelList(p.labels)}. You can answer here one at a time, or fill them in privately in My HR › Profile ` +
    `(${p.profilePath}).`
  );
}

/** D-22: the managers' notice after the person confirmed their profile (labels only, never a value). */
export function profileStatusText(p: { name: string; missing: readonly string[] }): string {
  const name = inert(clip(p.name, 120));
  return p.missing.length === 0
    ? `${name}'s profile is complete.`
    : `${name}'s profile is missing: ${labelList(p.missing)}.`;
}

/** D-01: the managers' notice when a hire is linked and the organization collects no profile fields. */
export function joinedNoFieldsText(name: string): string {
  return `${inert(clip(name, 120))} joined and is linked. There are no profile fields to collect.`;
}

/** PD-08: what a managers' conversation that a non-manager also reads gets instead (no name, no label). */
export const PROFILE_POINTER_TEXT = "A new person's profile changed. Open HR › People.";

/** The person's own profile page in the panel (the welcome's private way). */
export const MY_PROFILE_PATH = "/hr/me/profile";
