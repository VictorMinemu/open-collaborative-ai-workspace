import {
  type CardFile,
  type CardListEntry,
  detectSensitive,
  hasBlockingFinding,
  redactSecrets,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyRequest } from "fastify";
import type { PermissionService } from "../modules/organization";

/** Virtual documents never become FileRefs. Every view goes back through the owning module's current decision. */
export interface CardReader {
  req: FastifyRequest;
  tx: Tx;
  agentId: string;
  userId: string;
  perms: PermissionService;
}
export interface CardFileProvider {
  describeForFiles: (reader: CardReader) => Promise<CardListEntry[]>;
  cardOf: (reader: CardReader, id: string) => Promise<CardFile | null>;
  textOf: (reader: CardReader, id: string) => Promise<string | null>;
}

/** No addresses, absolute paths, credentials or inline HTML in a projected fact or a generated Markdown line.
 * Untrusted remote text does not become a link. Fail closed on a remaining blocking finding. */
export function cardFact(input: string) {
  const cleaned = redactSecrets(input)
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]+/giu, "[address hidden]")
    .replace(/(?:^|[\s("'=])(?:[a-z]:[\\/]|\\\\|\/|~\/)[^\s)>"']*/gimu, " [path hidden]")
    .replace(
      /(?:password|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|token|secret|authorization)\s*[:=]\s*[^\n]+/giu,
      "[credential hidden]",
    )
    .replace(/<[^>]*>/gu, "")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : " "));
  return hasBlockingFinding(detectSensitive(cleaned).findings) ? "[hidden]" : cleaned;
}
export function cardTitle(title: string) {
  return cardFact(title).replace(/\s+/gu, " ").trim().slice(0, 500) || "Untitled";
}
export function cardMarkdown(card: CardFile) {
  const facts: Array<[string, string]> = [];
  if (card.kind === "automation") {
    facts.push(["Schedule", card.schedule], ["Next runs", card.next.join(" · ") || "Not scheduled"]);
    if (card.reminder !== undefined) facts.push(["Says", card.reminder]);
    else
      facts.push(
        ["Model", card.model ?? "Default model"],
        ["Notifies you", card.notify ? "When it finishes" : "Only when it fails"],
        ["May do alone", card.permissions.join(" · ") || "Nothing without asking"],
        ["Last run", card.lastRun ? card.lastRun.status + " · " + card.lastRun.at : "Not run yet"],
      );
    facts.push(["Its chat", card.chat ?? "A chat you can’t open"]);
  } else if (card.kind === "connector") {
    facts.push(
      ["Service", card.host ?? card.title],
      ["Status", card.status],
      [
        "Your accounts",
        card.organizationAccount
          ? "The organization’s account"
          : card.accounts.map((a) => a.label + (a.isDefault ? " (default)" : "")).join(" · ") ||
            "Not connected",
      ],
      ["Tools", card.breakdown ?? String(card.tools)],
      ["Asks before", card.approvals ?? String(card.asks)],
    );
  } else {
    facts.push(
      ["Description", card.description],
      ["Scope", card.scope],
      ["Version", card.version + " · " + card.label],
      ["In use", card.required ? "Required" : "Installed"],
      ["Allowed tools", card.allowedTools.join(" · ") || "The chat’s tools"],
      ["Files", String(card.files.length)],
    );
  }
  const escapeText = (s: string) => s.replace(/[\\`*_{}[\]()#!|]/gu, "\\$&").replaceAll("\n", " ");
  const body = facts.map(([key, value]) => "- **" + key + "** — " + escapeText(value)).join("\n");
  return (
    "kind: " +
    card.kind +
    "\ntitle: " +
    escapeText(card.title) +
    "\n\n# " +
    escapeText(card.title) +
    "\n\n" +
    body +
    "\n" +
    (card.kind === "skill" && card.body ? "\n" + card.body + "\n" : "")
  );
}
