import { BUILTIN_TOOLS, type ChatConsentRefusal, canonicalJson } from "@ocw/contracts";
import { type agentTurns, mcpServerTools, type Tx, vaultItems } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { actionTypeFor, approvalWords, forbiddenAction } from "../../lib/approval-actions";
import { sha256Hex } from "../../lib/crypto";
import {
  consentScope,
  consentUsed,
  destinationsAllowed,
  type ProvedConsent,
  personNamed,
  proveConsent,
  reportConsent,
} from "../approval";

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
/** Buying under another name. Only for a change: reading an order is a read. */
const PURCHASE =
  /(order|subscri|billing|invoice|donat|(?:^|_)(?:tip|bid|trade|swap|wire|book|reserve)(?:_|$)|compr|pedido|suscri|factur|reserv|contrat)/;
/** Element names that need the person's eyes, beside the shared risk words. */
const RISKY_ELEMENT =
  /(contrase|clave|tarjeta|iban|cvv|cvc|card_number|security_code|compr|pedido|suscri|contrat|factur|cancel|baja|acept|confirm|firmar|sign|autoriz|eliminar|borrar|enviar|publicar|submit|send|order)/;

/** The class of a named operation, or null when it needs a card. */
export function namedAction(name: string): ConsentAction | null {
  const action = actionTypeFor(name);
  if (!ALLOWED.has(action)) return null;
  if (action !== "read" && PURCHASE.test(approvalWords(name))) return null;
  return action as ConsentAction;
}

const plain = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "");

/** Filling in and moving around on a signed-in page. A button or a key can submit anything, so those keep the card. */
export function browserAction(args: Record<string, unknown>): ConsentAction | null {
  if (args.navigateTo !== undefined || typeof args.host !== "string" || args.secure === false) return null;
  const element = args.element as { role?: unknown; name?: unknown } | null | undefined;
  const words = approvalWords(plain(String(element?.name ?? "")));
  if (forbiddenAction(words) || RISKY_ELEMENT.test(words)) return null;
  if (args.action === "scroll") return "read";
  if (!element) return null;
  if (args.action === "type" || args.action === "select") return "write";
  if (args.action === "click" && (element.role === "link" || element.role === "tab")) return "read";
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
  // The provider's own name: ours may be shortened.
  const [tool] = await tx
    .select({ name: mcpServerTools.name })
    .from(mcpServerTools)
    .where(and(eq(mcpServerTools.serverId, c.source.id), eq(mcpServerTools.openclawName, c.tool)));
  return namedAction(tool?.name ?? c.tool);
}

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
    if (!(await personNamed(tx, proof, String(c.args.host)))) return refuse("recipient");
    if (!(await destinationsAllowed(tx, proof, { value: c.args.value, option: c.args.option }, "addresses")))
      return refuse("recipient");
  } else {
    const strict = proof.outside === "turn" && action !== "read" && action !== "write";
    if (!(await destinationsAllowed(tx, proof, c.args, strict ? "strict" : "addresses")))
      return refuse("recipient");
  }
  const digest = sha256Hex(
    canonicalJson([c.tool, c.argumentsSha256, c.source.kind, c.source.id, c.connectionId]),
  );
  if (await consentUsed(tx, proof.messageId, "tool.call", digest)) return refuse("used");
  return { proof, digest };
}
