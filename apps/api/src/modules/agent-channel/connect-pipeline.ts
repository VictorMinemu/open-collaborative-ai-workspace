import {
  type AgentChannelConnect,
  type ConnectAudienceWords,
  type ConnectLanguage,
  type ConnectOutcome,
  connectorLabelKey,
} from "@ocw/contracts";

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
  | { kind: "people"; names: string[] };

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
}

/** How a name or a service is compared: NFKC, lowercase, inner whitespace collapsed, trimmed. */
export function serviceKeyOf(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function audienceOf(words: ConnectAudienceWords | undefined): ConnectAudienceDraft {
  switch (words?.kind) {
    case undefined:
    case "me":
      return { kind: "owner" };
    case "company":
      return { kind: "company" };
    case "teams":
      return { kind: "teams", names: [...words.names] };
    case "people":
      return { kind: "people", names: [...words.names] };
  }
}

/** Station 1: the call's words as the pipeline reads them (the body is already strictly parsed). */
export function understand(
  body: Pick<AgentChannelConnect, "service" | "account" | "for" | "language" | "workspace">,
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
  };
}

/** True when the draft names anyone but the asker (R-05: never after outside content). */
export const widensAccess = (draft: ConnectAudienceDraft): boolean => draft.kind !== "owner";

/** One server of the company catalog the asker may use, as station 3 compares it. */
export interface ConnectCatalogEntry {
  serverId: string;
  name: string;
  authMode: string;
}

/**
 * Station 3 (company catalog): the asker's usable server whose name equals the service as said (normalised). Ties
 * (two servers with the same name) keep the catalog's order (name, then id), so the answer is stable. Null = no match.
 */
export function rankCatalog<T extends ConnectCatalogEntry>(
  entries: readonly T[],
  serviceKey: string,
): T | null {
  return entries.find((e) => serviceKeyOf(e.name) === serviceKey) ?? null;
}

/** What the way-in preview found (`connectors/connect-api.ts` `previewWayIn`): a direct sign-in, the company's app, or a stop. */
export type WayInPreview =
  | { kind: "direct" }
  | { kind: "company_app" }
  | { kind: "stop"; code: "needs_client" | "https_required" | "unreachable" };

/** How the person gets in: the vendor's sign-in (`direct`), the company's own app, or a key (plans 15, 21). */
export type ConnectWayIn = "direct" | "company_app" | "key";

/** Station 4: the way in, or the closed stop the model reads. */
export function wayInOf(
  preview: WayInPreview,
): { wayIn: ConnectWayIn } | { stop: Extract<ConnectOutcome, "advanced_not_yet" | "not_available_here"> } {
  switch (preview.kind) {
    case "direct":
      return { wayIn: "direct" };
    case "company_app":
      return { wayIn: "company_app" };
    case "stop":
      // No client the company could use (07.43's advanced connections); no HTTPS or no answer: not on this workspace.
      return { stop: preview.code === "needs_client" ? "advanced_not_yet" : "not_available_here" };
  }
}

/** How the sign-in card's account hint reads: an address-like label is a mailbox, anything else an account. */
export const labelKindOf = (label: string): "mailbox" | "account" =>
  label.includes("@") ? "mailbox" : "account";
