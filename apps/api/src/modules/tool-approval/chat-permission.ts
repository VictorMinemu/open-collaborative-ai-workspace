import {
  BUILTIN_TOOLS,
  type ChatConsentRefusal,
  canonicalJson,
  isApiConnector,
  socialSiteOf,
  TOOL_CALL_KIND,
} from "@ocw/contracts";
import {
  type agentTurns,
  approvalRequests,
  mcpServers,
  mcpServerTools,
  type Tx,
  toolCallApprovals,
  vaultItems,
} from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { actionTypeFor, approvalWords, forbiddenAction } from "../../lib/approval-actions";
import { sha256Hex } from "../../lib/crypto";
import {
  accountNamed,
  consentScope,
  consentUsed,
  corrects,
  destinationsAllowed,
  filesGiven,
  finishedTextShown,
  type ProvedConsent,
  personNamed,
  proveConsent,
  publicationRead,
  publishedWith,
  reportConsent,
  textShown,
} from "../approval";
import { accountCandidates } from "../connectors";
import { neutralButton, overlaps, type PublicationFile } from "./publication";

/**
 * ADR-0150: whether the person's message may stand for their tap on this one call. Only actions the API positively
 * recognises qualify, so an unknown tool, a payment or an access change shows its card.
 */

export type ConsentAction = "read" | "write" | "send" | "share" | "publish" | "delete";

interface Call {
  tool: string;
  args: Record<string, unknown>;
  source: { kind: "builtin" | "mcp" | "plugin" | "vault"; id: string | null };
}

const ALLOWED: ReadonlySet<string> = new Set(["read", "write", "send", "share", "publish", "delete"]);
/** Buying, moving money or reaching other people's rights under another name. */
const NEVER =
  /(order|subscri|billing|invoice|donat|money|fund|cash|salar|payroll|credit|wallet|crypto|bizum|iban|(?:^|_)(?:tip|bid|trade|swap|wire|book|reserve)(?:_|$)|compr|pedido|suscri|factur|reserv|contrat|dinero|nomina|transaction|deposit|settle|beneficiar|gift_?card|usd[ct]|(?:^|_)bills?(?:_|$)|(?:^|_)(?:ads?|adsets?|boost|advert[a-z]*)(?:_|$))/;
const RIGHTS =
  /(collaborat|member|owner|guest|follower|participant|visib|public|domain|(?:^|_)(?:users?|groups?|teams?|people)(?:_|$))/;
/** Settings that keep acting after the call: a mail filter forwards everything from then on. */
const STANDING =
  /(filter|(?:^|_)rules?(?:_|$)|webhook|forwarding|redirect|delegat|integration|workflow|automation|hook|trigger|deploy|autorespon|auto_reply|vacation|(?:^|_)dns(?:_|$))/;
/** A name with any of these changes something, whatever verb it starts with. */
const CHANGES =
  /(?:^|_)(?:add|append|approve|archive|assign|book|buy|cancel|clear|close|create|delete|disable|drop|edit|empty|enable|execute|insert|invite|mark|merge|modify|move|new|post|publish|rename|replace|reply|reset|run|save|send|set|share|start|stop|submit|subscribe|sync|trigger|unmark|unsubscribe|update|upload|write)(?:_|$)/;
/** "list_and_…" does something else as well. */
const CHAINED = /_(?:and|then|or|y|e)_/;
const DELETES = /(delete|remove|trash|purge|destroy|erase|wipe|drop|truncate|revoke|borrar|eliminar)/g;
/** Element names that need the person's eyes, beside the shared risk words. */
const RISKY_ELEMENT =
  /(contrase|clave|tarjeta|iban|cvv|cvc|card_number|security_code|compr|pedido|suscri|contrat|factur|cancel|baja|acept|confirm|firmar|sign|autoriz|eliminar|borrar|enviar|publicar|submit|send|order)/;

/** The class of a named operation, or null when it needs a card. Every risk word in the name counts, not the first. */
export function namedAction(name: string): ConsentAction | null {
  const action = actionTypeFor(name);
  if (!ALLOWED.has(action)) return null;
  const words = approvalWords(name);
  if (action === "read") return CHANGES.test(words) || CHAINED.test(words) ? null : "read";
  if (NEVER.test(words) || STANDING.test(words) || forbiddenAction(words.replace(DELETES, ""))) return null;
  if ((action === "write" || action === "delete") && RIGHTS.test(words)) return null;
  return action as ConsentAction;
}

const plain = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "");

/**
 * Filling in and moving around on a signed-in page. A button or a key can submit anything, so those keep the card. On a
 * reviewed social network (ADR-0167) a whole publication and the buttons that only move around count too.
 */
export function browserAction(args: Record<string, unknown>): ConsentAction | null {
  if (args.navigateTo !== undefined || typeof args.host !== "string" || args.secure === false) return null;
  const social = args.signedIn === true && socialSiteOf(args.host)?.chat === true;
  if (args.action === "publish") return social ? "publish" : null;
  const element = args.element as { role?: unknown; name?: unknown } | null | undefined;
  const words = approvalWords(plain(String(element?.name ?? "")));
  // The page chooses this name. Without readable words there is nothing to judge.
  if (element && !/[a-z]{2}/.test(words)) return null;
  if (forbiddenAction(words) || RISKY_ELEMENT.test(words)) return null;
  if (args.action === "scroll") return "read";
  if (!element) return null;
  if (args.action === "type" || args.action === "select") return "write";
  if (args.action === "click" && (element.role === "link" || element.role === "tab")) return "read";
  if (args.action === "click" && element.role === "button" && social && neutralButton(String(element.name)))
    return "read";
  return null;
}

async function classify(tx: Tx, c: Call): Promise<ConsentAction | null> {
  if (c.tool === BUILTIN_TOOLS.httpRequest) {
    // A personal key has its own confirmation, and a raw write says nothing about what it does.
    if (c.args.method !== "GET" && c.args.method !== "HEAD") return null;
    if (!c.source.id) return null;
    const [item] = await tx
      .select({ scope: vaultItems.scope })
      .from(vaultItems)
      .where(eq(vaultItems.id, c.source.id));
    return item && item.scope !== "personal" ? "read" : null;
  }
  if (c.tool === BUILTIN_TOOLS.browserAct) return browserAction(c.args);
  if (c.tool === BUILTIN_TOOLS.recordUpdate) return "write";
  if (c.source.kind === "plugin") return namedAction(c.tool);
  if (c.source.kind !== "mcp" || !c.source.id) return null;
  // The provider's own name: ours may be shortened. An API definition's names are its author's, often the agent, so
  // only what the definition declares as a read counts there.
  const [tool] = await tx
    .select({ name: mcpServerTools.name, readOnly: mcpServerTools.readOnly, transport: mcpServers.transport })
    .from(mcpServerTools)
    .innerJoin(mcpServers, eq(mcpServers.id, mcpServerTools.serverId))
    .where(and(eq(mcpServerTools.serverId, c.source.id), eq(mcpServerTools.openclawName, c.tool)));
  if (!tool) return null;
  if (isApiConnector(tool.transport)) return tool.readOnly ? "read" : null;
  return namedAction(tool.name);
}

/** Whether a stored call is one the API recognises, for an answer in words after outside content. */
export const recognised = async (
  tx: Tx,
  t: Pick<typeof toolCallApprovals.$inferSelect, "tool" | "sourceKind" | "sourceId" | "argumentsCanonical">,
): Promise<boolean> =>
  (await classify(tx, {
    tool: t.tool,
    args: JSON.parse(t.argumentsCanonical),
    source: { kind: t.sourceKind, id: t.sourceId },
  })) !== null;

export async function chatPermission(
  tx: Tx,
  turn: typeof agentTurns.$inferSelect,
  c: Call & { connectionId: string | null; argumentsSha256: string },
  /** A rule, a reviewer, a schedule or the person's own "always ask" already decides this call. */
  ruled: boolean,
): Promise<ProvedConsent | null> {
  const scope = consentScope();
  if (!scope || scope.claim.eventId !== turn.eventId) return null;
  const refuse = (reason: ChatConsentRefusal) => {
    reportConsent({ card: reason });
    return null;
  };
  if (ruled) return refuse("rule");
  const action = await classify(tx, c);
  if (!action || (action === "delete" && scope.claim.scope !== "once")) return refuse("action");
  const proved = await proveConsent(tx, scope.claim);
  if (!proved.ok) return refuse(proved.reason);
  const { proof } = proved;
  if (c.tool === BUILTIN_TOOLS.browserAct) {
    const publishes = action === "publish";
    if (!(await personNamed(tx, proof, String(c.args.host), publishes))) return refuse("recipient");
    if (!(await destinationsAllowed(tx, proof, { value: c.args.value, option: c.args.option }, "addresses")))
      return refuse("recipient");
    if (publishes) {
      // Everyone will read it as the person's own: they wrote the text or read it, and gave or saw the files.
      const files = ((c.args.files ?? []) as PublicationFile[]).map((f) => f.id);
      if (
        !(await publicationRead(tx, proof, String(c.args.value ?? ""))) ||
        !(await filesGiven(tx, proof, files))
      )
        return refuse("outside_content");
      // One message publishes the same thing on a site once, wherever the agent says it goes.
      if ((await publishedWith(tx, proof)).some((before) => overlaps(before, c.args))) return refuse("used");
    }
  } else {
    // ADR-0166: permission to act is not a choice of account. The card shows the one the agent chose.
    if (action !== "read" && c.source.kind === "mcp" && c.source.id && c.connectionId) {
      const { userId, agentId } = turn;
      const accounts = await accountCandidates(tx, { serverId: c.source.id, userId, agentId });
      const fixed = accounts.some((a) => a.audienceKind === "bot");
      if (!fixed && accounts.length > 1 && !(await accountNamed(tx, proof, c.connectionId, accounts, c.args)))
        return refuse("account");
    }
    const now = proof.outside === "turn";
    const goesOut = action === "send" || action === "share" || action === "publish";
    const level = !now || action === "read" ? "addresses" : action === "write" ? "ids" : "strict";
    if (!(await destinationsAllowed(tx, proof, c.args, level))) return refuse("recipient");
    // What was read a moment ago must not choose the text either: the person wrote it or read the draft.
    if (now && goesOut && !(await textShown(tx, proof, c.args))) return refuse("outside_content");
    // ADR-0198: nor does a yes send a draft of Pulse that lacked something, where no text is compared.
    if (!now && goesOut && !(await finishedTextShown(tx, proof, c.args))) return refuse("outside_content");
  }
  const digest = sha256Hex(
    canonicalJson([c.tool, c.argumentsSha256, c.source.kind, c.source.id, c.connectionId]),
  );
  const declined = await tx
    .select({ args: toolCallApprovals.argumentsCanonical })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(eq(approvalRequests.consentMessageId, proof.messageId), eq(approvalRequests.status, "denied")),
    );
  const corrected =
    declined.length > 0 &&
    (await corrects(
      tx,
      proof,
      c.args,
      declined.map((d) => JSON.parse(d.args)),
    ));
  if (await consentUsed(tx, proof.messageId, TOOL_CALL_KIND, digest, corrected)) return refuse("used");
  return { proof, digest };
}
