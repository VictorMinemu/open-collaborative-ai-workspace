import { BUILTIN_TOOLS, type ConnectLanguage, connectText } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { askerCatalog, sameServiceName } from "../connectors";
import type { PermissionService } from "../organization";
import type { AgentTurnRow } from "./claim";
import { whatsappTurnState } from "./personal-whatsapp";

/**
 * "Connect my WhatsApp" means Tandem's own personal WhatsApp (ADR-0145), never a service of the public list: those are
 * strangers' servers that would hold the person's whole WhatsApp. The person's words are compared as names, so
 * "WhatsApp Business API" or a service that only contains the word stay an ordinary search.
 */
const OWN_NAMES = [
  "WhatsApp",
  "WhatsApp Web",
  "WhatsApp personal",
  "Personal WhatsApp",
  "My WhatsApp",
  "Mi WhatsApp",
] as const;
export const isOwnWhatsApp = (words: string): boolean =>
  OWN_NAMES.some((name) => sameServiceName(name, words));

/**
 * What the model reads instead of a card when the person asked for their WhatsApp, or null when the ordinary stations
 * answer: another service, or a server by that name the company itself registered for this person. In the asker's
 * transaction; `turn` is null for a Work Zone prompt, which never reaches the person's WhatsApp.
 */
export async function ownWhatsAppSentence(
  tx: Tx,
  d: { core: Core; perms: PermissionService },
  p: { service: string; asker: string; language: ConnectLanguage; turn: AgentTurnRow | null },
): Promise<string | null> {
  if (!isOwnWhatsApp(p.service)) return null;
  const registered = (await askerCatalog(tx, p.asker)).some(
    ({ server, usable, memberInstalled }) =>
      usable && !memberInstalled && sameServiceName(server.name, p.service),
  );
  if (registered) return null;
  if (!p.turn) return connectText(p.language, "model_whatsapp_private_chat");
  const state = await whatsappTurnState(tx, d, p.turn);
  if (!state.ok) return connectText(p.language, "model_whatsapp_off");
  if (state.offer.readActions.length > 0 && state.link?.status !== "attention")
    return connectText(p.language, "model_whatsapp_linked");
  return state.offer.draftActions.includes("offer_link") && p.turn.tools.includes(BUILTIN_TOOLS.whatsappDraft)
    ? connectText(p.language, "model_whatsapp_link")
    : connectText(p.language, "model_whatsapp_private_chat");
}
