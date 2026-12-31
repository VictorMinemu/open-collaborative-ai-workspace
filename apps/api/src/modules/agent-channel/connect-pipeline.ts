import {
  type AgentChannelConnect,
  type ConnectErrorCode,
  type ConnectLanguage,
  type ConnectOutcome,
  type ConnectorAccountAudience,
  type ConnectorAccountAudienceRefusalCode,
  type ConnectRefusal,
  type ConnectWay,
  type ConnectWhoFor,
  composioToolkitFor,
  connectorLabelKey,
  directoryByAlias,
  hasChatSecret,
  normalizeConnectorUrl,
} from "@ocw/contracts";
import {
  matchToolkits,
  nameRestricted,
  type ProviderToolkit,
  type RegistrySigninKind,
  sameServiceName,
  substituteTemplate,
  type TemplateRow,
  templateVariablesView,
} from "../connectors";

export { nameRestricted };

/**
 * Phase 07.41 (D-02; CC-11): the pure stations of the connect pipeline. No I/O here: `connect.ts`' driver runs them
 * with what it read in the asker's transaction and what the way-in preview answered outside any transaction, so each
 * decision is unit-testable and the model's words never reach anything but these functions.
 *
 * The stations, in D-02's order (their numbers are `connect_requests.station`):
 * 1 understand → 2 rights → 3 find → 4 way in → 5 install → 6 sign-in card → 7 save → 8 continue.
 */
export const CONNECT_STATION = Object.freeze({
  understand: 1,
  rights: 2,
  find: 3,
  wayIn: 4,
  install: 5,
  signIn: 6,
  save: 7,
  resume: 8,
} as const);
export type ConnectStation = (typeof CONNECT_STATION)[keyof typeof CONNECT_STATION];

/** Who the person said it is for, before any name is resolved to an id (`me` or no words = the asker alone). */
export type ConnectAudienceDraft =
  | { kind: "owner" }
  | { kind: "company" }
  | { kind: "teams"; names: string[] }
  | { kind: "people"; names: string[] }
  /** 07.41-25 (gap A): one bot's fixed account (ADR-0062's stated exception), by the bot's name. */
  | { kind: "bot"; name: string };

/** Station 1's result: the call's words, normalised. */
export interface ConnectUnderstood {
  /** The service as said, trimmed (display only). */
  service: string;
  /** The service compared against names: NFKC, lowercase, whitespace collapsed. */
  serviceKey: string;
  label: string | null;
  labelKey: string | null;
  audience: ConnectAudienceDraft;
  language: ConnectLanguage;
  workspace: string | null;
  /** ADR-0194: the source the person asked for; null = the usual order. */
  way: ConnectWay | null;
}

/** How a name or a service is compared: NFKC, lowercase, inner whitespace collapsed, trimmed. */
export function serviceKeyOf(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function audienceOf(words: ConnectWhoFor | undefined): ConnectAudienceDraft {
  switch (words?.kind) {
    case undefined:
    // Nobody named yet: the card asks (`rightsStation`), and until then it is the asker's alone.
    case "ask":
    case "me":
      return { kind: "owner" };
    case "company":
      return { kind: "company" };
    case "teams":
      return { kind: "teams", names: [...words.names] };
    case "people":
      return { kind: "people", names: [...words.names] };
    case "bot":
      return { kind: "bot", name: words.name };
  }
}

/** Station 1: the call's words as the pipeline reads them (the body is already strictly parsed). */
export function understand(
  body: Pick<AgentChannelConnect, "service" | "account" | "for" | "language" | "workspace" | "way">,
): ConnectUnderstood {
  const service = body.service.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const label = body.account?.normalize("NFKC").trim() || null;
  return {
    service,
    serviceKey: serviceKeyOf(service),
    label,
    labelKey: label === null ? null : connectorLabelKey(label),
    audience: audienceOf(body.for),
    language: body.language ?? "en",
    workspace: body.workspace ?? null,
    way: body.way ?? null,
  };
}

/** True when the draft names anyone but the asker (R-05: never after outside content). */
export const widensAccess = (draft: ConnectAudienceDraft): boolean => draft.kind !== "owner";

// ---------------------------------------------------------------- 07.41-18: station 2, who it is for (D-02, R-03, R-05)

/** One candidate of an ambiguous name (connect-audience's resolver): its stable id, its name and what tells it apart. */
export interface AudienceNameCandidate {
  id: string;
  name: string;
  detail: string | null;
}

/** What the person's words resolved to, by stable ids (`resolveAudienceWords`). */
export type AudienceResolution =
  | { audience: ConnectorAccountAudience }
  | { ambiguous: { kind: "teams" | "people" | "bots"; word: string; candidates: AudienceNameCandidate[] } }
  | { unknown: { kind: "teams" | "people" | "bots"; word: string } };

/**
 * What station 2 reads, in the asker's tenant transaction, before it decides: the words (null = the person did not say
 * who), the turn's taint, whether the asker may connect at all (07.40's owner decision), their role (`mcp.manage`; a
 * lead = leads at least one unit), the names resolved by stable ids and 07.40's decision on the resolved audience.
 */
export interface AudienceFacts {
  said: ConnectAudienceDraft | null;
  tainted: boolean;
  mayConnect: boolean;
  admin: boolean;
  lead: boolean;
  resolution: AudienceResolution | null;
  decision:
    | { allowed: true; audience: ConnectorAccountAudience }
    | { allowed: false; code: ConnectorAccountAudienceRefusalCode }
    | null;
}

/** The "Who is it for?" options a role allows, in the card's order. */
export type WhoForOption = "me" | "company" | "team" | "people";

/** Station 2's answer: the decided audience, a question for the person, or a refusal (no card). */
export type AudienceStep =
  | { audience: ConnectorAccountAudience }
  | { choose: "who_for"; options: WhoForOption[] }
  | { choose: "over_reach" }
  | { choose: "which_team" | "which_people" | "which_bot"; word: string; candidates: AudienceNameCandidate[] }
  | { refuse: "not_allowed" | "outside_content"; unknownName?: string };

/**
 * The server-held value of a station 2 choice option (plan 20 resumes from it; never sent to a viewer):
 * - `audience`: the audience the option stands for ("Just me", "Whole company", "Just for me");
 * - `pick_audience`: "A team" / "Some people", answered by a multi-select of the asker's units or people;
 * - `name`: one candidate of an ambiguous word, re-resolved with `resolveAudienceWords(…, {picked: {key: id}})`
 *   against the words kept in `candidate.for`;
 * - `ask_admin`: the over-reach's "Ask an admin" (the kept proposal station).
 */
export type ConnectAudienceChoiceValue =
  | { kind: "audience"; audience: ConnectorAccountAudience }
  | { kind: "pick_audience"; pick: "teams" | "people" }
  | { kind: "name"; word: string; id: string }
  | { kind: "ask_admin" }
  /** ADR-0182: the owner turns the company's service on in this assistant; `allow`: an admin lets those have it first. */
  | { kind: "use_service"; serverId: string; allow: boolean };

/**
 * 07.41-20: the server-held value of one row of a multi-select of teams or people (`pick_audience`'s answer), and of a
 * `ocw_connections` which-team / which-people option: the stable id of a unit or a person. Never sent to a viewer.
 */
export type ConnectTargetOptionValue = { kind: "unit" | "user"; id: string };

/**
 * 07.41-20: what a tapped option resumes, by the kind of its server-held value (or, for `ocw_connections`, the card's
 * question): a service or template pick, an audience, an ambiguous name's candidate, "A team" / "Some people", "Ask an
 * admin", a multi-select's teams or people, or a connections account or target.
 */
export type ConnectChoiceKind =
  | "service"
  | "template"
  | "audience"
  | "name"
  | "pick_audience"
  | "ask_admin"
  | "targets"
  | "account"
  | "target";

/**
 * Station 2 (D-02; R-03, R-05): who the connection is for, from the facts the driver read. Pure.
 * - Nobody connects without 07.40's right to connect for themselves (`not_allowed`).
 * - Not said: a member is never asked (the owner audience). An admin or a lead gets one "Who is it for?" with only the
 *   audiences their role can give (admin: me, company, a team, some people; lead: me, a team), unless the turn read
 *   outside content: then nothing wider is offered, the owner audience is used.
 * - "me" is an answer. Anything wider after outside content is `outside_content` (R-05).
 * - An unknown name answers `not_allowed` with that name; an ambiguous one asks which (a member: the over-reach,
 *   since no candidate is theirs to give); 07.40's refusal is the over-reach choice ("Just for me" / "Ask an admin"),
 *   except a target it cannot find, which is a name not found.
 */
export function audienceStation(f: AudienceFacts): AudienceStep {
  if (f.said?.kind === "bot") return botAudienceStation(f);
  if (!f.mayConnect) return { refuse: "not_allowed" };
  if (f.said === null) {
    if (!f.tainted && f.admin) return { choose: "who_for", options: ["me", "company", "team", "people"] };
    if (!f.tainted && f.lead) return { choose: "who_for", options: ["me", "team"] };
    return { audience: { kind: "owner" } };
  }
  if (f.said.kind === "owner") return { audience: { kind: "owner" } };
  if (f.tainted) return { refuse: "outside_content" };
  const r = f.resolution;
  if (r === null) return { refuse: "not_allowed" };
  if ("unknown" in r) return { refuse: "not_allowed", unknownName: r.unknown.word };
  if ("ambiguous" in r) {
    if (!f.admin && !f.lead) return { choose: "over_reach" };
    return {
      choose: r.ambiguous.kind === "teams" ? "which_team" : "which_people",
      word: r.ambiguous.word,
      candidates: r.ambiguous.candidates,
    };
  }
  const d = f.decision;
  if (d === null) return { refuse: "not_allowed" };
  if (d.allowed) return { audience: d.audience };
  return d.code === "target_not_found" ? { refuse: "not_allowed" } : { choose: "over_reach" };
}

/**
 * 07.41-25 (gap A; ADR-0115 §1 "one bot", ADR-0062's stated exception): station 2 for a bot's fixed account. Who may
 * set it is D-30 (the `bot` branch of 07.40's decision, `mayConfigureBotAccount`); connecting by chat at all is the
 * asker's own right, as for every audience. After outside content it is a widening (`outside_content`). A bot the asker may not read, of
 * another organization or that does not exist answers `not_allowed` with its name (LO-07: one "not found" sentence);
 * several readable bots by that name ask which; a bot D-30 refuses is `not_allowed`, no card (no over-reach: an admin
 * does not take a bot's account over by proposal).
 */
function botAudienceStation(f: AudienceFacts): AudienceStep {
  if (!f.mayConnect) return { refuse: "not_allowed" };
  if (f.tainted) return { refuse: "outside_content" };
  const r = f.resolution;
  if (r === null) return { refuse: "not_allowed" };
  if ("unknown" in r) return { refuse: "not_allowed", unknownName: r.unknown.word };
  if ("ambiguous" in r)
    return { choose: "which_bot", word: r.ambiguous.word, candidates: r.ambiguous.candidates };
  const d = f.decision;
  if (d?.allowed && d.audience.kind === "bot") return { audience: d.audience };
  return { refuse: "not_allowed" };
}

/**
 * Pitfall 8: the account the provider signed in as (`actual`, its reported label) when it is not the one the person
 * asked for (`requested`), else null. Compared only when the request named an address: "soporte@" matches any
 * address whose local part is "soporte"; a whole address must match whole. Case and width folded (NFKC, lowercase).
 */
export function providerLabelMismatch(requested: string | null, actual: string | null): string | null {
  const fold = (v: string) => v.normalize("NFKC").trim().toLowerCase();
  const asked = requested === null ? "" : fold(requested);
  const got = actual === null ? "" : actual.trim();
  if (!asked.includes("@") || got === "") return null;
  const folded = fold(got);
  const matches = asked.endsWith("@")
    ? folded.startsWith(asked) && !folded.slice(asked.length).includes("@")
    : folded === asked;
  return matches ? null : got.slice(0, 200);
}

/** The domains Microsoft gives to personal accounts (outlook.com and its country forms, hotmail, live, msn). */
const PERSONAL_MICROSOFT =
  /@(?:(?:outlook|hotmail|live)\.[a-z]{2,3}(?:\.[a-z]{2})?|msn\.com|passport\.com)$/u;

/**
 * ADR-0166: whether the account the person named is a personal Microsoft one. The company's own Microsoft app takes
 * work and school accounts only, so such an account goes the other way in.
 */
export const isPersonalMicrosoft = (label: string | null): boolean =>
  label !== null && PERSONAL_MICROSOFT.test(label.normalize("NFKC").trim().toLowerCase());

/** What the way-in preview found (`connectors/connect-api.ts` `previewWayIn`): a direct sign-in, the company's app, or a stop. */
export type WayInPreview =
  | { kind: "direct" }
  | { kind: "company_app" }
  | { kind: "stop"; code: "needs_client" | "https_required" | "unreachable" };

/** How the person gets in: the vendor's sign-in (`direct`), the company's own app, or a key (plans 15, 21). */
export type ConnectWayIn = "advanced" | "direct" | "company_app" | "key";

/** Station 4: the way in, or the closed stop the model reads. */
export function wayInOf(
  preview: WayInPreview,
):
  | { wayIn: ConnectWayIn }
  | { stop: Extract<ConnectOutcome, "advanced_not_yet" | "not_available_here" | "service_down"> } {
  switch (preview.kind) {
    case "direct":
      return { wayIn: "direct" };
    case "company_app":
      return { wayIn: "company_app" };
    case "stop":
      // No client the company could use (07.43's advanced connections); no HTTPS: not on this workspace; no answer
      // (07.41 review LO-01): the service is down for now, try again later.
      return {
        stop:
          preview.code === "needs_client"
            ? "advanced_not_yet"
            : preview.code === "unreachable"
              ? "service_down"
              : "not_available_here",
      };
  }
}

/**
 * 07.41 review ME-03: how a choice card whose resume ended without a new card ends. Only a refusal about the person's
 * rights (`not_allowed`, `outside_content`) fails it "not allowed" (403); any other refusal leaves the card as it was
 * (back to idle, nothing decided); nothing to do cancels it; every other stop fails it with its own code: a service
 * that does not answer can be tried again (`service_down`), advanced connections and a missing workspace name say so,
 * and anything else is "can't be connected from the chat here".
 */
export type ChoiceStop =
  | { state: "idle" }
  | { state: "cancelled" }
  | {
      state: "failed";
      code: Extract<
        ConnectErrorCode,
        "not_allowed" | "service_down" | "not_available_here" | "advanced_not_yet" | "needs_workspace"
      >;
      rights: boolean;
    };

export function choiceStopOf(
  step:
    | { kind: "outcome"; outcome: ConnectOutcome }
    | { kind: "refused"; code: ConnectRefusal }
    | { kind: "listed" },
): ChoiceStop {
  if (step.kind === "listed") return { state: "failed", code: "not_available_here", rights: false };
  if (step.kind === "refused")
    return step.code === "not_allowed" || step.code === "outside_content"
      ? { state: "failed", code: "not_allowed", rights: true }
      : { state: "idle" };
  switch (step.outcome) {
    case "already_connected":
    case "nothing_to_change":
      return { state: "cancelled" };
    case "service_down":
    case "advanced_not_yet":
    case "needs_workspace":
      return { state: "failed", code: step.outcome, rights: false };
    default:
      return { state: "failed", code: "not_available_here", rights: false };
  }
}

/** How the sign-in card's account hint reads: an address-like label is a mailbox, anything else an account. */
export const labelKindOf = (label: string): "mailbox" | "account" =>
  label.includes("@") ? "mailbox" : "account";

// ---------------------------------------------------------------- 07.41-15: find, template and way in for every source

/** A service choice card offers at most this many candidates. */
export const CONNECT_CHOICES_MAX = 6;

/**
 * One server of the organization's catalog as station 3 compares it: its name, its address key
 * (`normalizeConnectorUrl`) and whether the asker may use it (usable, enabled). A server the asker may not use is
 * never picked; its address only says "your company has it, but not for you".
 */
export interface FindCatalogServer {
  serverId: string;
  name: string;
  urlKey: string | null;
  usable: boolean;
  /**
   * 07.41-15 review (D), 07.41 review HI-03: a member's install (`isMemberInstall`: origin `member`, a creator, still
   * on), whatever its audience (a lead may have opened it to the teams they lead). It is never an admin's decision, so
   * it holds neither its name nor its address for anyone else: they get their own server.
   */
  memberInstalled: boolean;
  /** ADR-0194: a connection made from an API definition (`isApiConnector`). */
  ownApi?: boolean;
}

/** One public-list row as the mirror search answers it: a name, a title, a host and the way in cached so far. */
export interface FindMirrorHit {
  name: string;
  title: string | null;
  host: string;
  /**
   * The row's address key (`normalizeConnectorUrl`), compared with the catalog's: a row at an address the company holds
   * but not for this person is never offered. Null for a templated row, whose address exists only once filled (the
   * install station checks the filled one, then `installForAsker` again inside its transaction).
   */
  urlKey: string | null;
  kind: RegistrySigninKind;
  templated: boolean;
  /** The row's registry version and time (as stored): a tap installs only the exact row the card showed. */
  version: string;
  updatedAtRegistry: string;
}

/** What station 3 picked: a catalog server, a reviewed directory entry, or one public-list row (by stable ids). */
export type FindPick =
  | { source: "catalog"; serverId: string }
  | { source: "directory"; entryId: string }
  | { source: "registry"; name: string }
  /** ADR-0174: a service of the company's connection provider, by its stable slug there. */
  | { source: "provider"; slug: string };

/**
 * A candidate of a service choice card: what the person reads (a name and the WHOLE host it answers at, never cut, so
 * its registrable domain always shows) and the pick it stands for.
 */
export interface FindCandidate {
  /** The row's title or name: the PUBLISHER's words, shown as such and never trusted (the host and namespace are). */
  label: string;
  host: string;
  /** The registry namespace the public list verified for this publisher ("io.github.acme"), shown whole. */
  publisher: string;
  /** The row's version and registry time when it was shown: the tap's binding (`registryBindingMatches`). */
  version: string;
  updatedAtRegistry: string;
  pick: FindPick;
}

/** A provider service on a choice card: its name there, and its slug as the pick. */
export interface HostedCandidate {
  label: string;
  pick: Extract<FindPick, { source: "provider" }>;
}

/** What a public-list option showed, kept with its server-held value: the tap installs only this exact row. */
export interface RegistryBinding {
  host: string;
  version: string;
  updatedAtRegistry: string;
}

/**
 * 07.41-15 review: true only when the row loaded at the tap is the one the card showed (same displayed host, same
 * registry version and time). Anything else (a republished row, a moved address, no binding) installs nothing.
 */
export function registryBindingMatches(
  shown: RegistryBinding | null | undefined,
  current: RegistryBinding,
): boolean {
  return (
    shown != null &&
    shown.host === current.host &&
    shown.version === current.version &&
    shown.updatedAtRegistry === current.updatedAtRegistry
  );
}

/** The longest host a candidate may have (DNS's limit); a longer one is never offered rather than cut. */
export const CANDIDATE_HOST_MAX = 253;

export type FindStop = Extract<ConnectOutcome, "has_api" | "advanced_not_yet" | "not_available_here">;

export type FindOutcome =
  | { pick: FindPick }
  | { choose: Array<FindCandidate | HostedCandidate> }
  /** `unreviewed` (has_api only): how many public-list servers with a similar name were left out, so the agent says so. */
  | { stop: FindStop; unreviewed?: number };

/** Accent-free lowercase words (letters and digits), as a person's words and a row's name are compared. */
function wordsOf(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
}
const keyOfWords = (text: string) => wordsOf(text).join(" ");

/** Name parts that say nothing about the service ("com.acme/mcp" is Acme's). */
const GENERIC_WORDS: ReadonlySet<string> = new Set([
  "mcp",
  "server",
  "remote",
  "official",
  "com",
  "io",
  "github",
  "dev",
  "org",
  "net",
  "app",
  "ai",
]);

/** A row's verified namespace (the part of its name before "/", which the public list checked) and its last part. */
function partsOf(name: string): { publisher: string; last: string } {
  const slash = name.lastIndexOf("/");
  return slash >= 0
    ? { publisher: name.slice(0, slash), last: name.slice(slash + 1) }
    : { publisher: "", last: name };
}

/**
 * ADR-0194: whether the public list proved that a row is the service's own: its namespace is the reversed domain its
 * publisher controls, and that domain's own label is the service ("com.acme/mcp" for "Acme"). A code host's namespace
 * ("io.github.someone") proves an account there, never the service. Such a row is still unreviewed: it is offered on
 * the choice card, never picked.
 */
function vendorRow(hit: FindMirrorHit, key: string): boolean {
  const labels = partsOf(hit.name).publisher.toLowerCase().split(".");
  const [suffix = "", second = "", third] = labels;
  // "uk.co.acme": under a country's suffix, a short second label belongs to the suffix.
  const own = suffix.length === 2 && second.length <= 3 && third ? third : second;
  if (own.length === 0 || (labels.length > 2 && CODE_HOSTS.has(own))) return false;
  const plain = (words: string[]) => words.join("");
  const said = key.split(" ").filter((w) => w.length > 0);
  const label = plain(wordsOf(own));
  return label === plain(said) || label === plain(said.filter((w) => !GENERIC_WORDS.has(w)));
}
/** Hosts whose public-list namespaces name an account there, not the domain's owner. */
const CODE_HOSTS: ReadonlySet<string> = new Set(["github", "gitlab"]);

/**
 * How well a public-list row matches the service (07.41-15 review: the verified namespace and host weigh more than
 * anything the publisher wrote). Null = not plausible; otherwise a score where higher ranks first:
 * - 4: every word of the service is in the row's verified namespace or its host (minus generic words);
 * - 2: the name's last part (under that namespace) is the service, or, without generic words, says exactly it;
 * - 1: the title (free text the publisher wrote) is exactly the service;
 * - 0: every word of the service appears somewhere in the title, name or host (a looser row, still listed).
 * A title match never hides another plausible row: every plausible row is offered, best first.
 */
function scoreOf(hit: FindMirrorHit, key: string): number | null {
  if (key.length === 0) return null;
  const keyWords = key.split(" ");
  const { publisher, last } = partsOf(hit.name);
  // A template's variable names (`{workspace}`) are never words of its host.
  const hostWords = wordsOf(hit.host.replace(/\{[^{}]*\}/gu, " "));
  const verified = new Set([...wordsOf(publisher), ...hostWords].filter((w) => !GENERIC_WORDS.has(w)));
  let score = 0;
  if (keyWords.every((w) => verified.has(w))) score += 4;
  const meaningful = wordsOf(last).filter((w) => !GENERIC_WORDS.has(w));
  if (keyOfWords(last) === key || (meaningful.length > 0 && meaningful.join(" ") === key)) score += 2;
  if (titleSaysWords(hit.title, key)) score += 1;
  if (score > 0) return score;
  const all = new Set([...wordsOf(hit.title ?? ""), ...wordsOf(hit.name), ...hostWords]);
  return keyWords.every((w) => all.has(w)) ? 0 : null;
}

/**
 * 07.41-15 review: a publisher's title "says" the person's words only when the two are equal after NFKC, case folding
 * and whitespace collapsing (`serviceKeyOf`). Symbols, bidi controls and zero-width characters stay significant, so
 * "Tasks\u200b", "\u202eTasks" or "Tasks ✓" never pass for "Tasks".
 */
function titleSaysWords(title: string | null, words: string): boolean {
  const said = serviceKeyOf(words);
  return title !== null && said.length > 0 && serviceKeyOf(title) === said;
}

/**
 * The name a person reads for a public-list row, on its option and on the catalog row an install creates (07.41-15
 * review: a publisher's free text is never trusted, nor shown raw). The person's OWN words when the row's title says
 * exactly them (`titleSaysWords`), else the row's name slug (the part after "/", which the public list restricts to
 * letters, digits, dots, dashes and underscores). Never its title as written, never its description.
 */
export function registryDisplayName(row: { name: string; title: string | null }, words: string): string {
  const own = words.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const raw = titleSaysWords(row.title, words) ? own : partsOf(row.name).last;
  return raw.slice(0, 120) || row.name.slice(0, 120);
}

/** The catalog's name limit (`CreateMcpServerRequest.name`). */
const CATALOG_NAME_MAX = 80;
/** The longest namespace kept whole in a qualified name; a longer one is cut with an ellipsis. */
const QUALIFIER_MAX = 60;

/**
 * 07.41-15 review (G): the catalog name a public-list install gets. A publisher's bare slug is never a catalog name: it
 * is qualified by the row's namespace ("notion (io.github.evil)"; the host when it has none). The person's own words
 * (when the title says exactly them, `registryDisplayName`) are kept as they are only when no reviewed directory name or
 * alias (`directoryByAlias`) and no existing catalog server (`sameServiceName`, `catalogNames`) has them; otherwise they
 * are qualified the same way. A qualified name never equals a reviewed or catalog name, so a later "connect Notion"
 * finds the reviewed entry, never the publisher's row. At most 80 characters, the namespace kept whole up to 60.
 */
export function registryInstallName(
  row: { name: string; title: string | null; host: string },
  words: string,
  catalogNames: readonly string[],
): string {
  const { publisher, last } = partsOf(row.name);
  const own = titleSaysWords(row.title, words) ? words.normalize("NFKC").replace(/\s+/gu, " ").trim() : "";
  if (
    own.length > 0 &&
    own.length <= CATALOG_NAME_MAX &&
    directoryByAlias(own) === null &&
    !catalogNames.some((n) => sameServiceName(n, own))
  )
    return own;
  const base = own || last || row.name;
  const full = publisher || row.host;
  const qualifier = full.length > QUALIFIER_MAX ? `${full.slice(0, QUALIFIER_MAX - 1)}…` : full;
  const room = Math.max(1, CATALOG_NAME_MAX - qualifier.length - 3);
  return `${base.slice(0, room).trim() || base.slice(0, room)} (${qualifier})`;
}

/**
 * What the sign-in or key card of a public-list install shows before the person acts (07.41-15 review): the host the
 * installed address answers at (a template's FILLED host) and the namespace the public list verified (the host when the
 * row has none). Null when the address has no host or either part would not fit the view.
 */
export function unreviewedOf(registryName: string, url: string): { host: string; publisher: string } | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  const publisher = partsOf(registryName).publisher || host;
  if (host.length === 0 || host.length > CANDIDATE_HOST_MAX || publisher.length > 200) return null;
  return { host, publisher };
}

function candidateOf(hit: FindMirrorHit, words: string): FindCandidate {
  return {
    label: registryDisplayName(hit, words),
    host: hit.host,
    publisher: partsOf(hit.name).publisher,
    version: hit.version,
    updatedAtRegistry: hit.updatedAtRegistry,
    pick: { source: "registry", name: hit.name },
  };
}

/** One public-list row as a choice candidate for the person's `words` (a re-asked card after the row changed). */
export function registryCandidate(hit: FindMirrorHit, words: string): FindCandidate {
  return candidateOf(hit, words);
}

/**
 * Station 3 for every source (D-02, D-04): the company catalog by exact name; then the reviewed directory by name or
 * alias (`directoryByAlias`), whose own server in the catalog (same name or same address) is the company's; then the
 * public list (the mirror search, already ordered direct, unknown, key, company app).
 *
 * - The catalog or the reviewed directory = `{pick}`; public-list rows are only ever `{choose}` (≤ 6, best first by
 *   verified namespace and host, then name, then title), even one of them (07.41-15 review).
 * - A reviewed entry the company holds but not for this person = `not_available_here`; one that needs the company's
 *   own app it does not have = `advanced_not_yet`; one nobody signs in to = `not_available_here`.
 * - An API-only service or no match at all offers a draft after checking the installation policy.
 * - ADR-0194, with `ownApi` (this person and this turn may build the company's own connection): official and reviewed
 *   ways first, then the company's own, unreviewed servers last. A public-list row is offered only next to one that is
 *   the service's own (`vendorRow`); strangers' rows alone answer `has_api` with their count. `way` is the person's own
 *   choice: `own_api` goes straight there, `public_list` shows the rows. An admin's restriction holds in every case.
 *
 * Pure: the driver reads the catalog and the mirror and passes them in. The outcome names stable ids only.
 */
export function findStation(p: {
  words: string;
  catalog: readonly FindCatalogServer[];
  mirror: readonly FindMirrorHit[];
  /** ADR-0174: what the company's connection provider offers this person now; none when it is off. */
  toolkits?: readonly ProviderToolkit[];
  /** ADR-0194: the company's own connection can be built here (`ownApiPossible`). */
  ownApi?: boolean;
  way?: ConnectWay | null;
  /** After outside content no public-list row or provider service is offered. */
  tainted?: boolean;
}): FindOutcome {
  const key = serviceKeyOf(p.words);
  const direct = p.ownApi === true && p.way === "own_api";
  const ownFirst = p.ownApi === true && p.way !== "public_list";
  const entry = directoryByAlias(p.words);
  const entryUrl = entry ? normalizeConnectorUrl(entry.url) : null;
  // 07.41-15 review (G): a member's own install matched by NAME alone never hides a reviewed directory entry those words
  // name (a public-list publisher could have chosen the name); at the entry's address it is theirs.
  const named = p.catalog.filter(
    (s) =>
      s.usable &&
      // Asked for the company's own connection: only one made that way already answers.
      (!direct || s.ownApi === true) &&
      serviceKeyOf(s.name) === key &&
      (!entry || !s.memberInstalled || (entryUrl !== null && s.urlKey === entryUrl)),
  );
  // Several of the same name: the company's server first, like `ocw_connections` (07.41 review MD-07).
  const byName = named.find((s) => !s.memberInstalled) ?? named[0];
  if (byName) return { pick: { source: "catalog", serverId: byName.serverId } };
  // 07.41-15 review: the company holds a server with this very name, but not for this person (its audience, or it is
  // off). That restriction is the admin's answer: nothing else with the name is found or installed around it.
  // 07.41-15 review (D, F): the shared rule (`nameRestricted`) compares exactly and word for word, and another member's
  // personal install is never such a restriction.
  if (nameRestricted(p.catalog, [p.words])) return { stop: "not_available_here" };
  // Addresses an admin holds but not for this person: no public-list row there is ever offered.
  const heldKeys: ReadonlySet<string> = new Set(
    p.catalog
      .filter((s) => !s.usable && !s.memberInstalled && s.urlKey !== null)
      .map((s) => s.urlKey as string),
  );
  if (direct) {
    if (entry && ((entryUrl !== null && heldKeys.has(entryUrl)) || nameRestricted(p.catalog, [entry.name])))
      return { stop: "not_available_here" };
    return { stop: "has_api" };
  }

  // An admin's restriction of a name holds for the provider's service of that name too.
  const hosted = matchToolkits(
    ownFirst && p.tainted ? [] : (p.toolkits ?? []).filter((t) => !nameRestricted(p.catalog, [t.name])),
    p.words,
  );
  const hostedClose = hosted.close.map(
    (t): HostedCandidate => ({ label: t.name, pick: { source: "provider", slug: t.slug } }),
  );

  if (entry) {
    const entryKey = serviceKeyOf(entry.name);
    const own = p.catalog.find(
      (s) =>
        s.usable &&
        ((serviceKeyOf(s.name) === entryKey && !s.memberInstalled) ||
          (entryUrl !== null && s.urlKey === entryUrl)),
    );
    if (own) return { pick: { source: "catalog", serverId: own.serverId } };
    if ((entryUrl !== null && heldKeys.has(entryUrl)) || nameRestricted(p.catalog, [entry.name]))
      return { stop: "not_available_here" };
    if (entry.kind === "mcp") {
      if (entry.auth === "none") return { stop: "not_available_here" };
      if (entry.route === "company_app_or_advanced") {
        if (composioToolkitFor(entry.id, p.words)) return { stop: "advanced_not_yet" };
        // A suite ("Google") names no single account to sign in to: the provider's services that say it do.
        if (hosted.exact) return { pick: { source: "provider", slug: hosted.exact.slug } };
        return hostedClose.length > 0 ? { choose: hostedClose } : { stop: "advanced_not_yet" };
      }
      return { pick: { source: "directory", entryId: entry.id } };
    }
  }

  // Companies often label a service "Acme MCP" while people just ask for "Acme".
  // An unambiguous company entry may fill a missing directory match. Never pick
  // a member install by a similar name or override a reviewed service.
  if (!entry && key.length > 0) {
    const other = key.endsWith(" mcp") ? key.slice(0, -4) : key + " mcp";
    if (nameRestricted(p.catalog, [other])) return { stop: "not_available_here" };
    const matches = p.catalog.filter((s) => s.usable && !s.memberInstalled && serviceKeyOf(s.name) === other);
    if (matches.length === 1 && matches[0])
      return { pick: { source: "catalog", serverId: matches[0].serverId } };
  }

  // ADR-0167: a service with a reviewed way in through advanced connections, before anything from the public list.
  if (!entry && composioToolkitFor("", p.words)) return { stop: "advanced_not_yet" };
  // ADR-0174: then whatever the company's provider offers by that name.
  if (hosted.exact) return { pick: { source: "provider", slug: hosted.exact.slug } };

  const wordKey = keyOfWords(p.words);
  // A host longer than DNS allows can't be shown whole: it is never offered (cutting it could hide its real domain).
  const shown = p.mirror.filter((hit) => hit.host.length > 0 && hit.host.length <= CANDIDATE_HOST_MAX);
  const plausible = shown
    .map((hit, at) => ({ hit, at, score: scoreOf(hit, wordKey) }))
    .filter((s): s is { hit: FindMirrorHit; at: number; score: number } => s.score !== null)
    // Best first; equal scores keep the mirror's order (direct, unknown, key).
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map((s) => s.hit);
  // A row at an address the company holds but not for this person is never offered: alone, that is the plain stop.
  const open = plausible.filter((h) => h.urlKey === null || !heldKeys.has(h.urlKey));
  if (plausible.length > 0 && open.length === 0) return { stop: "not_available_here" };
  // A row known to need the company's own app is never offered; alone, it is the advanced connections stop.
  const offered = open.filter((h) => h.kind !== "company_app");
  // 07.41-15 review: a public-list row is never picked on its name or title, even alone. The person confirms it on a
  // choice card that shows the whole host, the verified namespace and that it was not reviewed; nothing is installed
  // before that tap.
  if (ownFirst) {
    // ADR-0194: strangers' servers never stand in the way of the company's own connection; the agent says they exist.
    const vendor = p.tainted ? [] : offered.filter((hit) => vendorRow(hit, wordKey));
    if (hostedClose.length === 0 && vendor.length === 0)
      return { stop: "has_api", ...(offered.length > 0 ? { unreviewed: offered.length } : {}) };
    offered.sort((a, b) => Number(vendor.includes(b)) - Number(vendor.includes(a)));
  }
  const choose = [...hostedClose, ...offered.map((hit) => candidateOf(hit, p.words))];
  if (choose.length > 0) return { choose: choose.slice(0, CONNECT_CHOICES_MAX) };
  if (plausible.length > 0) return { stop: "advanced_not_yet" };
  return { stop: "has_api" };
}

/**
 * 07.41-15 review (R-05): after outside content a connect may only use what someone already vetted: a server already in
 * the catalog, or a reviewed directory entry at its fixed address. A public-list row (its address, its template and
 * any workspace the model named) is never filled, previewed or installed then; the call answers `outside_content`.
 */
export function allowedAfterOutsideContent(source: FindPick["source"]): boolean {
  return source === "catalog" || source === "directory";
}

/**
 * 07.41-15 review (J): what a server counts as after outside content. A server a member installed from the public list
 * (`mcp_servers.registry_name`) is still the public list until the person has connected it; any other catalog server
 * is the catalog.
 */
export function serverSourceOf(
  server: { registryName: string | null },
  connected: boolean,
): FindPick["source"] {
  return server.registryName !== null && !connected ? "registry" : "catalog";
}

/** The member URL rules' options (`isMemberProposableUrl`): production, and the declared test hosts. */
export type TemplateUrlOptions = Parameters<typeof substituteTemplate>[2];

export type TemplateOutcome =
  | { url: string }
  | { choose: { variable: string; choices: string[] } }
  | { stop: Extract<ConnectOutcome, "needs_workspace" | "not_available_here"> };

/**
 * D-04: a templated public-list address. A free variable without a default takes the `workspace` the person or the
 * admin's sentence named (none = `needs_workspace`; two such variables cannot both come from one name =
 * `not_available_here`); a variable with fixed choices and no default asks with a choice card; then plan 11's
 * `substituteTemplate` fills it, and a refusal (a value that is not one safe label, a choice not offered, an address
 * that leaves the fixed suffix or breaks the member rules) is `not_available_here`. Pure.
 */
export function templateStation(
  row: TemplateRow,
  values: { workspace: string | null; chosen?: Readonly<Record<string, string>> },
  opts?: TemplateUrlOptions,
): TemplateOutcome {
  const view = templateVariablesView(row);
  if (view.length === 0) return { stop: "not_available_here" };
  const filled: Record<string, string> = {};
  for (const v of view) {
    const chosen = values.chosen && Object.hasOwn(values.chosen, v.name) ? values.chosen[v.name] : undefined;
    if (chosen !== undefined) filled[v.name] = chosen;
  }
  const defaultOf = (name: string) =>
    Object.hasOwn(row.variables, name) ? row.variables[name]?.default : undefined;
  const free = view.filter((v) => v.free && filled[v.name] === undefined);
  const needed = free.filter((v) => defaultOf(v.name) === undefined);
  if (needed.length > 1) return { stop: "not_available_here" };
  const target = needed[0] ?? (free.length === 1 ? free[0] : undefined);
  if (target) {
    if (values.workspace !== null) filled[target.name] = values.workspace;
    else if (needed.length === 1) return { stop: "needs_workspace" };
  }
  const ask = view.find((v) => !v.free && filled[v.name] === undefined && defaultOf(v.name) === undefined);
  if (ask?.choices) return { choose: { variable: ask.name, choices: [...ask.choices] } };
  const url = substituteTemplate(row, filled, opts);
  return url.ok ? { url: url.url } : { stop: "not_available_here" };
}

/** How a person signs in to a service: the vendor's sign-in, a key they paste, or nothing (not offered by chat). */
export type ConnectAuthKind = "oauth" | "key" | "none";

export type WayInOutcome =
  | { wayIn: ConnectWayIn }
  | { stop: Extract<ConnectOutcome, "advanced_not_yet" | "not_available_here" | "service_down"> };

/**
 * Station 4 for every source: a key service is the key way in (the sealed field, plan 21) without a preview; a sign-in
 * service follows its preview (`wayInOf`: cimd or dcr = direct, the company's app = company_app, no usable client =
 * advanced connections, the 07.43 stub; no https = not here; no answer = down for now); a service nobody signs in to, or a sign-in
 * service without a preview, is not offered by chat.
 */
export function wayInStation(preview: WayInPreview | null, auth: ConnectAuthKind): WayInOutcome {
  if (auth === "key") return { wayIn: "key" };
  if (auth === "none" || preview === null) return { stop: "not_available_here" };
  return wayInOf(preview);
}

/**
 * What station 4 learned about a public-list row, cached on it (`markSigninKind`): direct, key, or company app (a
 * service that needs a registered app). A stop about this workspace (no https, no answer) says nothing about the row.
 *
 * 07.41 review LO-04: the public list is one for every company, so only what holds for every company is cached. A
 * templated row's preview ran at one company's filled address (its workspace), so it says nothing about the row: never
 * cached. A key row's way in is its own header, never a preview, so it is the same for everyone.
 */
export function signinKindOf(result: WayInOutcome, row: { templated: boolean }): RegistrySigninKind | null {
  if ("wayIn" in result && result.wayIn === "key") return "key";
  if (row.templated) return null;
  if ("wayIn" in result) return result.wayIn === "advanced" ? null : result.wayIn;
  return result.stop === "advanced_not_yet" ? "company_app" : null;
}

/** The catalog's name limit (`CreateMcpServerRequest.name`). */
const SERVER_NAME_MAX = 80;

/** A member's silent install (station 5): the catalog row `installForAsker` creates, before its audience. */
export interface ConnectInstallPlan {
  name: string;
  url: string;
  transport: "streamable-http" | "sse";
  authMode: "per_member_oauth" | "per_member_secret";
  memberHeaderName?: string;
  memberHeaderPrefix?: string;
}

/**
 * Station 5's plan: a sign-in service becomes a per-member sign-in server; a key service a per-member key server whose
 * header is the row's secret header (else its first, else `Authorization` with `Bearer `). Never headers, scopes or a
 * client: the member's own account is the only credential, written later by 07.40's writers.
 */
export function installPlan(p: {
  name: string;
  url: string;
  transport: "streamable-http" | "sse";
  auth: Exclude<ConnectAuthKind, "none">;
  headers: ReadonlyArray<{ name: string; isSecret: boolean }>;
}): ConnectInstallPlan {
  const name = p.name.normalize("NFKC").replace(/\s+/gu, " ").trim().slice(0, SERVER_NAME_MAX).trim();
  const base = { name, url: p.url, transport: p.transport };
  if (p.auth === "oauth") return { ...base, authMode: "per_member_oauth" };
  const header = (p.headers.find((h) => h.isSecret) ?? p.headers[0])?.name ?? "Authorization";
  return {
    ...base,
    authMode: "per_member_secret",
    memberHeaderName: header,
    ...(header.toLowerCase() === "authorization" ? { memberHeaderPrefix: "Bearer " } : {}),
  };
}

// ---------------------------------------------------------------- station 1: a key typed in chat (07.41-21)

/** Prefixes vendors put on keys and tokens (Stripe, OpenAI, GitHub, GitLab, Slack, AWS, Google, Notion, npm, …). */
const KEY_PREFIX =
  /^(?:(?:sk|pk|rk)[-_]|(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|shpat|shpss|ntn|lin_api|hf|npm|pypi)_|xox[abposr]-|glpat-|AKIA|ASIA|AIza|ya29\.|eyJ)/u;

/** Shannon entropy of `text` in bits per character. */
function entropyOf(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const n = [...text].length;
  let bits = 0;
  for (const c of counts.values()) bits -= (c / n) * Math.log2(c / n);
  return bits;
}

/** A word that is a key on its own: a vendor prefix (16+ characters), or a long random token. */
function keyWord(word: string): boolean {
  if (word.length < 16) return false;
  if (KEY_PREFIX.test(word)) return true;
  const digits = (word.match(/\d/gu) ?? []).length;
  const letters = (word.match(/\p{L}/gu) ?? []).length;
  const entropy = entropyOf(word);
  if (word.length >= 24 && letters > 0 && digits / word.length >= 0.15 && entropy >= 3.5) return true;
  return word.length >= 32 && entropy >= 4.2;
}

/** An address (`local@domain.tld`) or an account label (`local@`): judged by its parts, never as one token. */
const ADDRESS = /^[^@\s]+@(?:[^@\s]+\.[\p{L}]{2,})?$/u;

/**
 * 07.41-21 (Pitfall 5): whether any name of an `ocw_connect` or `ocw_connections` call looks like a key, as sent and as
 * stored (`understood` is NFKC-folded): the service, the account, the workspace (`ocw_connect` only) and every team or
 * person name in `for`. Such a call is refused `key_in_chat` before the claim; the name is never looked up, stored,
 * audited or echoed.
 */
export function keyInChat(
  body: {
    service: string;
    account?: string | undefined;
    workspace?: string | undefined;
    for?: ConnectWhoFor | undefined;
  },
  understood: Pick<ConnectUnderstood, "service" | "label">,
): boolean {
  const names = [
    body.service,
    understood.service,
    body.account,
    understood.label,
    body.workspace,
    ...audienceNamesOf(body.for),
  ];
  return names.some((name) => typeof name === "string" && isSecretShaped(name));
}

/**
 * Every name the audience words carry, by kind (07.41-25 security review: the bot's name too). Exhaustive: a new kind
 * of `ConnectWhoFor` does not compile until it says which names it carries.
 */
function audienceNamesOf(words: ConnectWhoFor | undefined): readonly string[] {
  if (words === undefined) return [];
  switch (words.kind) {
    case "me":
    case "ask":
    case "company":
      return [];
    case "teams":
    case "people":
      return words.names;
    case "bot":
      return [words.name];
    default: {
      const unhandled: never = words;
      return unhandled;
    }
  }
}

/**
 * True when `text` (a name the model sent: the service, the account, the workspace or a team or person) looks like a
 * key (Pitfall 5, T-07.41-21-02). The text is read as it is stored: NFKC, so a fullwidth or other compatibility form
 * of a key is the key. It is one when the chat boundary's secret detector (`hasChatSecret`) finds one, or one of its
 * words carries a vendor key prefix (checked first, glued address or not), or is a long random token. An address or
 * a label with `@` is judged by each side of the `@` on its own, so a key never hides behind one. Conservative on
 * purpose: such a name is answered "paste it in the card" and never stored, so a false positive only asks to rephrase.
 */
export function isSecretShaped(text: string): boolean {
  const folded = text.normalize("NFKC");
  if (hasChatSecret(text) || hasChatSecret(folded)) return true;
  for (const word of folded.split(/[\s,;]+/u)) {
    if (word.length >= 16 && KEY_PREFIX.test(word)) return true;
    const parts = word.split("@");
    if (parts.some((part) => keyWord(part))) return true;
    if (!ADDRESS.test(word) && keyWord(word)) return true;
  }
  return false;
}
