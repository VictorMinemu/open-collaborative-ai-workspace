import { unlinkAddresses } from "@ocw/contracts";

/**
 * Phase 07.21 (PD-09; ADR-0056): stored names and labels (people, routes, payees, members) interpolated into a message
 * the HR agent posts with no model turn are made markdown-inert and bounded first, so they can never add a link, an
 * image, an autolink or emphasis to it. Same rule as the onboarding sentences (07.21-07 `onboarding-text.ts`).
 */

/**
 * Markdown-inert text (review WR-01):
 * - whitespace collapses to one space, so a name never opens a new block (a thematic break, a list, a heading);
 * - every markdown control character is escaped, and so are an entity (`https&colon;//…` would be read as an address)
 *   and a leading list marker (`- `, `+ `, `1. `, `1) `);
 * - GFM literal autolinks (`https://…`, `www.…`, `name@host`) and `@name` are broken by `unlinkAddresses`.
 *
 * Parentheses stay as typed: without an unescaped `[` they can never form a link.
 */
export const inert = (v: string): string =>
  unlinkAddresses(
    v
      .replace(/\s+/g, " ")
      .replace(/[\\`*_[\]<>~|!#]/g, (c) => `\\${c}`)
      .replace(/&(?=\w+;)/g, "\\&")
      .replace(/^( ?)([-+])/, "$1\\$2")
      .replace(/^( ?\d+)([.)])/, "$1\\$2"),
  );

/** At most `max` characters, an ellipsis marking a cut. */
export const clip = (v: string, max: number): string => (v.length <= max ? v : `${v.slice(0, max - 1)}…`);

/** A stored string as an agent message shows it: clipped to `max`, then markdown-inert. */
export const safeText = (v: string, max = 120): string => inert(clip(v, max));
