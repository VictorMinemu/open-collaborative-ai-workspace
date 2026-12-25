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

const READS = "get|list|search|find|fetch|read|lookup|query|count";
const READ_VERB = new RegExp(`(?:^|_)(?:${READS})(?:_|$)`);
const EDIT_VERB = /(?:^|_)(?:add|append|create|draft|edit|save|set|tag|update|write)(?:_|$)/;
/** Reversible housekeeping: a provider's explicit "not destructive" keeps these direct. */
const TIDY = "archive|close|merge|move|stop";
const ALWAYS =
  "broadcast|buy|cancel|charge|clear|deliver|delete|destroy|disable|drop|empty|erase|forward|grant|invite|kill|pay|post|publish|purchase|purge|refund|remove|reply|reset|revoke|send|share|transfer|trash|truncate|wipe|withdraw";
const ALWAYS_VERB = new RegExp(`(?:^|_)(?:${ALWAYS})(?:_|$)`);
const RISKY_VERB = new RegExp(`(?:^|_)(?:${ALWAYS}|${TIDY})(?:_|$)`);
const ENDS_RISKY = new RegExp(`_(?:${ALWAYS}|${TIDY})$`);
/** A noun that looks like a read verb (LIST_DELETE_ITEM): only verbs that hardly ever describe what is being read. */
const NOUN_THEN_RISKY = new RegExp(
  `(?:^|_)(?:${READS})_(?:cancel|clear|delete|destroy|disable|erase|kill|publish|purge|remove|reset|revoke|send(?!_as(?:_|$))|truncate|wipe)(?:_|$)`,
);

/**
 * Whether an owner's action on their own connector is announced on a card and waits for their acceptance (ADR-0125):
 * sending, sharing, publishing, deleting, paying, and changes to access or credentials. Reads and everyday edits run
 * directly. Pass the provider's own tool name, never the shortened one. A name led by a read verb is a read whatever
 * it lists (LIST_SENT_MESSAGES, GET_POSTS), unless an action comes before it, follows it as a verb, ends the name or
 * is chained (CLEAR_LIST, LIST_DELETE_ITEM, LIST_DELETE, FETCH_AND_SEND). The provider's `destructive` mark can add a
 * card but never lift one from a name led by a dangerous verb; it is also the catalog's value for a missing hint, so
 * it counts only when the name leaves a doubt.
 */
export function dangerousAction(tool: string, destructive = false): boolean {
  const words = approvalWords(tool).replace(/_\d+$/, "");
  const verb = READ_VERB.exec(words);
  const before = verb ? words.slice(0, verb.index) : words;
  const risky = RISKY_VERB.test(before);
  const edit = EDIT_VERB.exec(before);
  const chained = /_(?:and|then|or)_/.test(words);
  if (verb && !risky && !edit && !chained && !ENDS_RISKY.test(words) && !NOUN_THEN_RISKY.test(words))
    return false;
  const action = actionTypeFor(words);
  if (action !== "read" && action !== "write" && action !== "other") return true;
  const always = ALWAYS_VERB.exec(words);
  if (always && (!edit || always.index < edit.index)) return true;
  return destructive && (risky || !edit);
}
