import { z } from "zod";
import { Id } from "./common";
import {
  ClientCredentialsInput,
  ConnectorAccountCreate,
  type ConnectorAuthMode,
  isOrgCredentialMode,
  isPerMemberMode,
  isProviderHostedMode,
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
export const ConnectorAccountMethod = z.enum(["oauth", "secret", "client_credentials", "provider"]);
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
 * connector proxy; `watched_record` = a watched record's check or write-back; `settings_probe` = Settings › MCP servers
 * Re-probe (07.40 review MD-03); `work_zone` = a Work Zone prompt over the connector bridge (07.42); `mini_app` = a mini app
 * its viewer has open (ADR-0186). Later phases add
 * surfaces additively.
 */
export const ConnectorCallSurface = z.enum([
  "bot_turn",
  "watched_record",
  "settings_probe",
  "work_zone",
  "mini_app",
]);
export type ConnectorCallSurface = z.infer<typeof ConnectorCallSurface>;

/**
 * The sign-in method a server's mode implies for an account connected on it, or null for a mode that holds no account
 * (headers rendered in the cell, the credential-free inventory adapter). Built only from the mode predicates, never a
 * literal mode comparison (Semgrep `ocw.raw-auth-mode`).
 */
export function accountMethodForMode(mode: ConnectorAuthMode): ConnectorAccountMethod | null {
  if (isProviderHostedMode(mode)) return "provider";
  if (!usesConnectorProxy(mode)) return null;
  if (usesOAuthSignIn(mode)) return "oauth";
  if (isOrgCredentialMode(mode)) return "client_credentials";
  if (isPerMemberMode(mode)) return "secret";
  return null;
}

// ---------------------------------------------------------------- D-06: audiences, requests and answers (07.40-05)

/** The most units or people one account's audience names (D-01). */
export const CONNECTOR_ACCOUNT_AUDIENCE_TARGETS_MAX = 50;

/** 1..50 distinct stable ids (principle 11: never names). */
const audienceTargets = () =>
  z
    .array(Id)
    .min(1)
    .max(CONNECTOR_ACCOUNT_AUDIENCE_TARGETS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, { message: "Duplicate target" });

const ownerAudience = z.strictObject({ kind: z.literal("owner") });
const companyAudience = z.strictObject({ kind: z.literal("company") });
const unitsAudience = z.strictObject({ kind: z.literal("units"), unitIds: audienceTargets() });
const peopleAudience = z.strictObject({ kind: z.literal("people"), userIds: audienceTargets() });
const botAudience = z.strictObject({ kind: z.literal("bot"), agentId: Id });

/**
 * Who may use an account, as a request names it (D-01, D-02). Decided only by `decideAccountAudience` in the API's
 * connectors module: a member gives an account only to themselves, a lead only to the units they lead (and below), an
 * admin (`mcp.manage`) to anyone, a bot's account follows D-30.
 */
export const ConnectorAccountAudience = z.discriminatedUnion("kind", [
  ownerAudience,
  companyAudience,
  unitsAudience,
  peopleAudience,
  botAudience,
]);
export type ConnectorAccountAudience = z.infer<typeof ConnectorAccountAudience>;

/** Re-targeting a shared account (R-03): a personal or a bot account keeps its audience (`audience_fixed`). */
export const ConnectorAccountAudienceChange = z.discriminatedUnion("kind", [
  companyAudience,
  unitsAudience,
  peopleAudience,
]);
export type ConnectorAccountAudienceChange = z.infer<typeof ConnectorAccountAudienceChange>;

/** Removing one unit or one person from an account's audience, by stable id. */
export const ConnectorAccountAccessRevoke = z.strictObject({
  kind: z.enum(["unit", "user"]),
  targetId: Id,
});
export type ConnectorAccountAccessRevoke = z.infer<typeof ConnectorAccountAccessRevoke>;

/** The name shown for a unit or person that is gone (deleted unit, deactivated member). */
export const FORMER_TEAM_NAME = "Former team";
export const FORMER_MEMBER_NAME = "Former member";

const namedTargets = z
  .array(z.strictObject({ id: Id, name: z.string() }))
  .min(1)
  .max(CONNECTOR_ACCOUNT_AUDIENCE_TARGETS_MAX);

/**
 * An audience as one viewer sees it (mirrors `McpAudienceView`): targets are named per viewer, and a viewer who may not
 * see them gets the kind alone.
 */
export const ConnectorAccountAudienceView = z.discriminatedUnion("kind", [
  ownerAudience,
  companyAudience,
  z.strictObject({ kind: z.literal("units"), units: namedTargets.optional() }),
  z.strictObject({ kind: z.literal("people"), people: namedTargets.optional() }),
  z.strictObject({ kind: z.literal("bot"), agentId: Id, name: z.string() }),
]);
export type ConnectorAccountAudienceView = z.infer<typeof ConnectorAccountAudienceView>;

/** A new account's OAuth client credentials: unlike the organization connection's PUT, the secret is required. */
const NewClientCredentials = z.strictObject({
  ...ClientCredentialsInput.shape,
  clientSecret: ClientCredentialsInput.shape.clientSecret.unwrap(),
});

/**
 * `POST` a connector account (D-06): the named-account create plus an optional audience (omitted = `owner`) and
 * optional client credentials. A key and client credentials are two sign-in methods, never both.
 */
export const ConnectorAccountCreateRequest = z
  .strictObject({
    ...ConnectorAccountCreate.shape,
    audience: ConnectorAccountAudience.optional(),
    clientCredentials: NewClientCredentials.optional(),
  })
  .refine((r) => r.secret === undefined || r.clientCredentials === undefined, {
    message: "A key and client credentials cannot be sent together",
    path: ["clientCredentials"],
  });
export type ConnectorAccountCreateRequest = z.infer<typeof ConnectorAccountCreateRequest>;

/** One account in "who can use X" (D-06, R-04). `people` = how many may use it; null when the viewer may not count. */
export const ConnectorAccountEntry = z.strictObject({
  id: Id,
  label: z.string().min(1).max(60),
  audience: ConnectorAccountAudienceView,
  status: z.enum(["connected", "needs_reconnect"]),
  /** The viewer created it. */
  own: z.boolean(),
  /** The viewer may change its audience or remove it. */
  canManage: z.boolean(),
  people: z.number().int().nonnegative().nullable(),
});
export type ConnectorAccountEntry = z.infer<typeof ConnectorAccountEntry>;

/** The most accounts one "who can use X" answer lists. */
export const CONNECTOR_WHO_CAN_USE_MAX = 200;

/**
 * "Who can use X" for one server (D-06, R-07): the shared accounts the viewer may see, how many personal accounts exist
 * (managers only, else null) and whether the server's credential is rendered in the cell (`org_secret`).
 */
export const ConnectorWhoCanUse = z.strictObject({
  serverId: Id,
  accounts: z.array(ConnectorAccountEntry).max(CONNECTOR_WHO_CAN_USE_MAX),
  personalAccounts: z.number().int().nonnegative().nullable(),
  cellManaged: z.boolean(),
});
export type ConnectorWhoCanUse = z.infer<typeof ConnectorWhoCanUse>;

/** A create's answer: the account, or the URL the person signs in at. */
export const ConnectorAccountCreated = z.union([
  z.strictObject({ account: ConnectorAccountEntry }),
  z.strictObject({ authorizeUrl: z.string().max(16384) }),
]);
export type ConnectorAccountCreated = z.infer<typeof ConnectorAccountCreated>;

/**
 * Why an audience was refused: fixed (409), empty (409: an account's last target stays), not allowed (403), a target
 * missing in this tenant (404).
 */
export const CONNECTOR_ACCOUNT_AUDIENCE_REFUSAL_CODES = [
  "audience_fixed",
  "audience_empty",
  "audience_not_allowed",
  "target_not_found",
] as const;
export type ConnectorAccountAudienceRefusalCode = (typeof CONNECTOR_ACCOUNT_AUDIENCE_REFUSAL_CODES)[number];

/**
 * ADR-0166: one account as the agent tells it apart. `name` is what `account` takes. `address` is what the provider
 * calls the person's own account (a mailbox), only when it says more than the name.
 */
export const AgentChannelAccount = z.object({
  name: z.string().min(1).max(60),
  address: z.string().min(1).max(200).optional(),
});
export type AgentChannelAccount = z.infer<typeof AgentChannelAccount>;

/**
 * ADR-0191: how many accounts one answer names. `accounts` keeps the bound a plugin from before ADR-0191 reads (it
 * refuses a longer list), the rest go in `moreAccounts`, and what fits in neither is counted in `accountsNotShown`.
 */
export const ACCOUNT_LIST_LIMITS = Object.freeze({
  accounts: 5,
  more: 45,
  teams: 5,
  /** Characters of `moreAccounts` in a refusal: a plugin reads the first 4,000 of an error's body. */
  refusalChars: 2_500,
});

/** ADR-0191: an account the person may use, and whose it is, so the agent can tell which one they mean. */
export const AgentChannelUsableAccount = AgentChannelAccount.extend({
  /** `teams`: shared with a team the person is in. `people`: shared with them by name. */
  whose: z.enum(["own", "company", "teams", "people"]).optional(),
  /** Those teams by name, never another one, and only in the person's private chat. */
  teams: z.array(z.string().min(1).max(80)).max(ACCOUNT_LIST_LIMITS.teams).optional(),
  /** This account must sign in again before it can answer; the others keep working. */
  needsReconnect: z.literal(true).optional(),
});
export type AgentChannelUsableAccount = z.infer<typeof AgentChannelUsableAccount>;
