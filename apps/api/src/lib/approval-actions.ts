import {
  type ApprovalActionType,
  type ConnectorAuthMode,
  type ConnectorTransport,
  isApiConnector,
  isPerMemberMode,
  isProviderHostedMode,
} from "@ocw/contracts";

/** Only reviewed member connectors qualify for the personal assistant's direct action default. */
export function personalMcpActions(server: {
  authMode: ConnectorAuthMode;
  transport: ConnectorTransport;
  registryName: string | null;
}): boolean {
  return (
    server.registryName === null &&
    !isApiConnector(server.transport) &&
    (isPerMemberMode(server.authMode) || isProviderHostedMode(server.authMode))
  );
}

export function approvalWords(s: string): string {
  return s
    .replace(/^m[0-9a-f]{8}__/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
}

/** Normalize spelling and separators once for aliases of the platform fullAccess mode. */
export function unrestrictedMode(words: string): boolean {
  return /(?:bypass|unrestricted|danger_?full|full_?access|no_?sandbox|sudo|unconfined|skip_?(?:approval|permission|review))/.test(
    words,
  );
}

/** Risk terms only ever narrow eligibility. Unknown operations never become eligible by omission. */
export function forbiddenAction(s: string): ApprovalActionType | null {
  if (/(delete|remove|trash|purge|destroy|erase|wipe|drop|truncate|revoke|borrar|eliminar)/.test(s))
    return "delete";
  if (
    /(payment|pay|purchase|refund|transfer|charge|checkout|withdraw|remit|payout|bank|invoice_pay|buy|pagar|cobrar)/.test(
      s,
    )
  )
    return "payment";
  if (/(memory|memoria)/.test(s)) return "memory";
  if (unrestrictedMode(s)) return "unrestricted";
  if (/(permission|privilege|access|grant|invite|role|acl|admin|authoriz|permis)/.test(s))
    return "permission";
  if (
    /(secret|credential|password|passcode|token|api_?key|private_?key|bearer|cookie|session_?key|signin|login|oauth|auth|keychain|vault)/.test(
      s,
    )
  )
    return "secret";
  if (/(work_?(zone|session)|start_session)/.test(s)) return "work_zone";
  return null;
}

export function actionTypeFor(tool: string): ApprovalActionType {
  const s = approvalWords(tool);
  const prohibited = forbiddenAction(s);
  if (prohibited) return prohibited;
  if (/(send|deliver|forward|reply|enviar|mandar)/.test(s)) return "send";
  if (/(share|compartir)/.test(s)) return "share";
  if (/(post|publish|publicar|broadcast)/.test(s)) return "publish";
  if (/(^|_)(get|read|list|find|search|lookup|fetch)(_|$)/.test(s)) return "read";
  if (/(^|_)(add|create|update|write|edit|save|set|append|tag|draft)(_|$)/.test(s)) return "write";
  return "other";
}

const READ_VERB = /(?:^|_)(?:get|list|search|find|fetch|read|lookup|query|count)(?:_|$)/;
const ACTION_VERB =
  /(?:^|_)(?:send|reply|forward|share|post|publish|delete|remove|trash|purge|clear|pay|charge|refund|transfer|grant|revoke|invite|add|create|update|edit|set)(?:_|$)/;

/**
 * Whether an owner's action on their own connector is announced on a card and waits for their acceptance (ADR-0125):
 * sending, sharing, publishing, deleting, paying, and changes to access or credentials. Reads and everyday edits run
 * directly. A name led by a read verb is a read whatever it lists (LIST_SENT_MESSAGES, GET_POSTS), unless an action
 * comes before or is chained (FETCH_AND_SEND). `destructive` is also the catalog's value for a missing hint, so it
 * decides only when the name says nothing.
 */
export function dangerousAction(tool: string, destructive = false): boolean {
  const action = actionTypeFor(tool);
  if (action === "read" || action === "write") return false;
  const words = approvalWords(tool);
  const verb = READ_VERB.exec(words);
  if (verb && !ACTION_VERB.test(words.slice(0, verb.index)) && !/_(?:and|then|or)_/.test(words)) return false;
  return action !== "other" || destructive;
}
