/**
 * Phase 07.21 (PD-09; ADR-0056): stored names and labels (people, routes, payees, members) interpolated into a message
 * the HR agent posts with no model turn are made markdown-inert and bounded first, so they can never add a link, an
 * image, an autolink or emphasis to it. Same rule as the onboarding sentences (07.21-07 `onboarding-text.ts`).
 */

/**
 * Markdown-inert text: every markdown control character is escaped. Parentheses stay as typed: without an unescaped `[`
 * they can never form a link.
 */
export const inert = (v: string): string => v.replace(/[\\`*_[\]<>~|!#]/g, (c) => `\\${c}`);

/** At most `max` characters, an ellipsis marking a cut. */
export const clip = (v: string, max: number): string => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

/** A stored string as an agent message shows it: clipped to `max`, then markdown-inert. */
export const safeText = (v: string, max = 120): string => inert(clip(v, max));
