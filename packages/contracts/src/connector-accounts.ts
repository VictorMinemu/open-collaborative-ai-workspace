import { z } from "zod";
import {
  type ConnectorAuthMode,
  isOrgCredentialMode,
  isPerMemberMode,
  usesConnectorProxy,
  usesOAuthSignIn,
} from "./connectors";

/**
 * Connector accounts with audiences (Phase 07.40, ADR-0115 §1; D-01, D-05; CC-01, CC-05). A server is a catalog entry;
 * each account on it carries its own custody, sign-in method and audience. Every account lives in one table
 * (`app.connector_accounts`); the three earlier tables (member, organization, bot) are mirrored into it with the same ids
 * until they are retired.
 */

/** Who holds the sealed credential: one member, the organization, or one bot (ADR-0062's fixed account). */
export const ConnectorAccountCustody = z.enum(["member", "org", "bot"]);
export type ConnectorAccountCustody = z.infer<typeof ConnectorAccountCustody>;

/** How the credential was obtained: an OAuth sign-in, a key, or OAuth client credentials. */
export const ConnectorAccountMethod = z.enum(["oauth", "secret", "client_credentials"]);
export type ConnectorAccountMethod = z.infer<typeof ConnectorAccountMethod>;

/**
 * Who may use an account (D-01): its creator only (`owner`), every member (`company`), one or more org units with their
 * subtrees (`units`), named people (`people`), or one bot (`bot`). Unit and person targets are stable ids.
 */
export const ConnectorAccountAudienceKind = z.enum(["owner", "company", "units", "people", "bot"]);
export type ConnectorAccountAudienceKind = z.infer<typeof ConnectorAccountAudienceKind>;

/**
 * The AAD a sealed credential was bound to, stored per account so no secret is ever re-encrypted (D-05). Forms 1, 2, 3
 * and 5 are the exact strings sealed before 07.40; form 4 is the one new string, for every shared account created since,
 * because one server may now hold several organization accounts.
 */
export const CONNECTOR_ACCOUNT_AAD_FORMS = Object.freeze({
  /** `${org}:${user}:connector:${server}`: a member account migrated from before named accounts. */
  memberLegacy: 1,
  /** `${org}:${user}:connector:${server}:${account}`: a member account. */
  member: 2,
  /** `${org}:org:connector:${server}`: the one organization account a server had before 07.40. */
  orgLegacy: 3,
  /** `${org}:org:connector:${server}:${account}`: a shared organization-custody account. */
  org: 4,
  /** `${org}:agent:${agent}:connector:${server}`: a bot's fixed account. */
  bot: 5,
} as const);
export type ConnectorAccountAadForm =
  (typeof CONNECTOR_ACCOUNT_AAD_FORMS)[keyof typeof CONNECTOR_ACCOUNT_AAD_FORMS];

/**
 * Where a connector call ran, audited with every call through a shared account (D-04). `bot_turn` = the Agent Channel
 * connector proxy; later phases add surfaces additively.
 */
export const ConnectorCallSurface = z.enum(["bot_turn"]);
export type ConnectorCallSurface = z.infer<typeof ConnectorCallSurface>;

/**
 * The sign-in method a server's mode implies for an account connected on it, or null for a mode that holds no account
 * (headers rendered in the cell, the credential-free inventory adapter). Built only from the mode predicates, never a
 * literal mode comparison (Semgrep `ocw.raw-auth-mode`).
 */
export function accountMethodForMode(mode: ConnectorAuthMode): ConnectorAccountMethod | null {
  if (!usesConnectorProxy(mode)) return null;
  if (usesOAuthSignIn(mode)) return "oauth";
  if (isOrgCredentialMode(mode)) return "client_credentials";
  if (isPerMemberMode(mode)) return "secret";
  return null;
}
