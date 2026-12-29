import { BROWSER_LIMITS, BUILTIN_TOOLS, canonicalJson, socialSiteOf, TOOL_CALL_KIND } from "@ocw/contracts";
import { agentToolCalls, approvalRequests, type Tx, toolCallApprovals } from "@ocw/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { approvalWords, forbiddenAction } from "../../lib/approval-actions";

/**
 * ADR-0167: one approval for one publication in the bot's browser, instead of one per click. A click says nothing about
 * what it sends, so the person approves the publication itself (the site, the exact text and the files). Until it is
 * sent, in the same turn and on the same reviewed network, the steps that carry it out need no other card. The browser
 * checks each of them against what the page holds: the step that sends goes through only with the whole text and all
 * the files in the composer, and once.
 *
 * The words below are read in the names a network gives its own buttons, never in what a person wrote. The whole name
 * must be made of them: a name with any other word ("Add friend", "Continue as Ana") keeps its own card.
 */

export interface PublicationFile {
  id: string;
  name: string;
  size: number;
}

export interface Publication {
  text: string;
  files: PublicationFile[];
  /** The person approved it on its card, which showed them this `place`. A message needs that. */
  shownPlace: string | null;
}

/**
 * What a covered step does. `move`: gets to the composer or fills it in. `answer` and `post`: open a composer, or send
 * what is in it. `send`: always sends. The browser refuses to send unless the page is ready (`publication.mjs`).
 */
export type PublicationStep = "move" | "type" | "answer" | "post" | "send";

const TEXT_ROLES = /^(textbox|searchbox|combobox)$/i;
const PRESSED_ROLES = /^(button|link|menuitem|tab)$/i;

const set = (words: string): ReadonlySet<string> => new Set(words.trim().split(/\s+/));
/** English, Spanish, French, Italian, German and Portuguese. */
const OPEN = set(`
  create crear crea creer criar erstellen new nueva nuevo nouvelle nouveau nuova nuovo neu neuer neuen neues nova novo
  start empezar next siguiente suivant avanti weiter seguinte avancar`);
const MEDIA = set(`
  add anadir agregar ajouter aggiungi hinzufugen adicionar attach adjuntar
  photo photos foto fotos image images imagen imagenes immagine immagini bild bilder imagem imagens media video videos
  select selecciona seleccionar choose elige elegir choisir scegli auswahlen upload subir sube importer carica
  hochladen carregar crop recortar reel computer ordenador ordinateur gallery galeria device dispositivo files archivos`);
const POST = set(
  "post posts posten tweet publicacion publicar publica publier publication pubblica publish veroffentlichen",
);
const REPLY = set(`
  reply replies responder responde respuesta repondre rispondi antworten
  comment comments comentar comentario commenter commentaire commenta commento kommentar kommentieren
  leave deja dejar escribe write`);
const SHARE = set("share compartir comparte partager condividi teilen partilhar compartilhar");
const FILLER = set("a an the un una el la los las de del your tu tus to from desde or o and y now ahora");
const SEND = set("send enviar envia envoyer invia senden");
/** A private message reaches whoever is open on the page, which nobody can check. Only its card shows the person. */
const MESSAGE = set("message messages mensaje mensajes nachricht messaggio dm");
/** These name who is answered, or the person themselves. */
const ANSWER =
  /^(?:reply|responder|responde|repondre|rispondi|antworten)_(?:to|a|al|au|di|an|auf)_|^comment_as_/;
const COMPOSER = /^(?:what_?s_on_your_mind|(?:en_)?que_estas_pensando)(?:_|$)/;
/** Moving around while reading. The whole name must be one of these. */
const NEUTRAL =
  /^(?:close|not_now|maybe_later|later|dismiss|next|previous|back|go_back|more|cerrar|ahora_no|mas_tarde|siguiente|anterior|atras|volver|mas|(?:load|view|see|show|read|ver|mostrar|cargar)(?:_(?:more|all|\d+|comments?|replies|posts?|mas|todos|todas|los|las|comentarios?|respuestas?|publicacion(?:es)?))+)$/;

const plain = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "");
/** None for a name with letters these lists cannot read ("Next Удалить"): what is dropped could be the whole meaning. */
const wordsIn = (name: string) => {
  const read = plain(name);
  return /[^\P{L}a-z]/iu.test(read) ? "" : approvalWords(read).replace(/^_+|_+$/g, "");
};
const squash = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim();

/** Whether a button only moves around the page. */
export const neutralButton = (name: string): boolean => NEUTRAL.test(wordsIn(name));

type Element = { role: string; name: string } | null;

function pressed(p: Publication, el: Element): PublicationStep | null {
  if (!el) return null;
  if (TEXT_ROLES.test(el.role)) return "move";
  if (!PRESSED_ROLES.test(el.role)) return null;
  const words = wordsIn(el.name);
  if (NEUTRAL.test(words)) return "move";
  if (words === "" || forbiddenAction(words)) return null;
  if (COMPOSER.test(words)) return "move";
  if (ANSWER.test(words)) return "answer";
  const all = words.split("_");
  const has = (list: ReadonlySet<string>) => all.some((w) => list.has(w));
  const known = [OPEN, MEDIA, POST, REPLY, SHARE, SEND, MESSAGE, FILLER];
  if (!all.every((w) => /^\d+$/.test(w) || known.some((list) => list.has(w)))) return null;
  if (has(SEND) || has(MESSAGE)) return p.shownPlace ? (has(SEND) ? "send" : "answer") : null;
  if (has(SHARE)) return "send";
  if (has(OPEN)) return "move";
  if (has(REPLY)) return "answer";
  if (has(POST)) return "post";
  return has(MEDIA) ? "move" : null;
}

/** What this step does for the publication, or null when it is not part of it. The browser checks the rest. */
export function stepOf(
  p: Publication,
  act: { action: string; element: Element; text?: string | undefined; key?: string | undefined },
): PublicationStep | null {
  const { action, element, key } = act;
  if (action === "scroll") return "move";
  if (action === "click") return pressed(p, element);
  if (action === "attach") return p.files.length > 0 && pressed(p, element) === "move" ? "move" : null;
  if (action === "type")
    return element &&
      TEXT_ROLES.test(element.role) &&
      p.text !== "" &&
      squash(act.text ?? "") === squash(p.text)
      ? "type"
      : null;
  if (action === "press") {
    if (key === "Tab" || key === "Shift+Tab" || key === "Escape") return "move";
    // Enter sends a message, or presses whatever has the focus.
    return key === "Enter" && p.shownPlace && element && TEXT_ROLES.test(element.role) ? "send" : null;
  }
  return null;
}

/** The part of a publication's arguments that names it, without the page it happens on. */
const identity = (a: Record<string, unknown>) =>
  canonicalJson([a.sessionSite ?? a.host ?? null, a.value ?? null, a.files ?? null, a.place ?? null]);

/** Whether `args` asks for the publication this turn already has. */
export const samePublication = (p: { args: Record<string, unknown> }, args: Record<string, unknown>) =>
  identity(p.args) === identity(args);

/** Whether two publications on one site share a file, or a text or a part of it. */
export function overlaps(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  if ((a.sessionSite ?? a.host) !== (b.sessionSite ?? b.host)) return false;
  const ids = (x: Record<string, unknown>) => ((x.files ?? []) as PublicationFile[]).map((f) => f.id);
  if (ids(a).some((id) => ids(b).includes(id))) return true;
  const [one, two] = [a, b].map((x) => squash(String(x.value ?? "")).toLowerCase()) as [string, string];
  return one !== "" && two !== "" && (one.includes(two) || two.includes(one));
}

/** An approved publication this turn has not sent yet. `callId`: the ledger row of the `publish` call. */
export type OpenPublication = Publication & { callId: string; args: Record<string, unknown> };

/**
 * The publication this turn may carry out on `site` now: the last one a person approved for this same turn, not older
 * than `publishMinutes` and not sent. Read from the one-use approval the `publish` call consumed.
 */
export async function openPublication(
  tx: Tx,
  turn: { eventId: string; agentId: string; userId: string },
  site: string | null,
): Promise<OpenPublication | null> {
  if (!site || !socialSiteOf(site)) return null;
  const rows = await tx
    .select({
      callId: agentToolCalls.id,
      sent: agentToolCalls.resultCount,
      args: toolCallApprovals.argumentsCanonical,
      message: approvalRequests.consentMessageId,
    })
    .from(agentToolCalls)
    .innerJoin(approvalRequests, eq(approvalRequests.id, agentToolCalls.approvalId))
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(agentToolCalls.eventId, turn.eventId),
        eq(agentToolCalls.agentId, turn.agentId),
        eq(agentToolCalls.userId, turn.userId),
        eq(agentToolCalls.tool, BUILTIN_TOOLS.browserAct),
        eq(agentToolCalls.decision, "allowed"),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(toolCallApprovals.tool, BUILTIN_TOOLS.browserAct),
        sql`${approvalRequests.consumedAt} > now() - make_interval(mins => ${BROWSER_LIMITS.publishMinutes})`,
      ),
    )
    .orderBy(desc(approvalRequests.consumedAt))
    .limit(40);
  for (const row of rows) {
    const args = JSON.parse(row.args) as Record<string, unknown>;
    if (args.action !== "publish" || (args.sessionSite ?? args.host) !== site) continue;
    // Never an older one instead: the last thing the person approved here is done.
    if (row.sent) return null;
    return {
      callId: row.callId,
      text: typeof args.value === "string" ? args.value : "",
      files: Array.isArray(args.files) ? (args.files as PublicationFile[]) : [],
      shownPlace: row.message === null && typeof args.place === "string" ? args.place : null,
      args,
    };
  }
  return null;
}

/**
 * Taken before a step that may send it, so that nothing else is part of it whatever happens next. False when another
 * step has it. `releasePublication` gives it back only once it is known that nothing was sent.
 */
export async function claimPublication(tx: Tx, callId: string): Promise<boolean> {
  const rows = await tx
    .update(agentToolCalls)
    .set({ resultCount: 1 })
    .where(and(eq(agentToolCalls.id, callId), isNull(agentToolCalls.resultCount)))
    .returning({ id: agentToolCalls.id });
  return rows.length === 1;
}

export const releasePublication = (tx: Tx, callId: string) =>
  tx.update(agentToolCalls).set({ resultCount: null }).where(eq(agentToolCalls.id, callId));
