/**
 * ADR-0167: the social networks this platform has reviewed. Data only, like the connector directory: it says nothing
 * about what a person wrote.
 *
 * `chat`: the person's own message may stand for the one card of a publication there. Only where a post, a comment or an
 * answer is what a filled composer sends, and where the site's terms do not forbid posting through its website with a
 * tool. LinkedIn and X forbid it, so a publication on their websites always shows its card, with `warning`.
 */
export interface SocialSite {
  /** The registrable domain. */
  domain: string;
  /** How people call it, lower case. */
  names: readonly string[];
  /** Names that only count as written ("X"). */
  exactNames?: readonly string[];
  chat: boolean;
  /** Shown on the publication's card. */
  warning?: string;
}

const forbids = (name: string) =>
  `${name} does not allow automated use of its website and may restrict the account.`;

export const SOCIAL_SITES: readonly SocialSite[] = [
  { domain: "instagram.com", names: ["instagram", "insta", "ig"], chat: true },
  { domain: "facebook.com", names: ["facebook", "fb"], chat: true },
  { domain: "tiktok.com", names: ["tiktok", "tik tok"], chat: true },
  {
    domain: "linkedin.com",
    names: ["linkedin"],
    chat: false,
    warning: `${forbids("LinkedIn")} Prefer the LinkedIn connector.`,
  },
  { domain: "x.com", names: ["twitter"], exactNames: ["X"], chat: false, warning: forbids("X") },
];

/** The reviewed site a page's host belongs to: the domain itself or a name under it. */
export function socialSiteOf(
  host: string,
  sites: readonly SocialSite[] = SOCIAL_SITES,
): SocialSite | undefined {
  const h = host.toLowerCase().replace(/:\d+$/, "");
  return sites.find((s) => h === s.domain || h.endsWith(`.${s.domain}`));
}
