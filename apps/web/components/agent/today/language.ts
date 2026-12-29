import type { CoordinationCase, CoordinationContent, Member } from "@ocw/contracts";
import { dateTimeText } from "@/lib/clock";

export type Say = (es: string, en: string) => string;
export function language(es: boolean): Say {
  return (a, b) => (es ? a : b);
}
export function plain(text: string) {
  return text
    .trim()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/^[¿¡]+|[.!?…]+$/gu, "")
    .trim();
}
export function inSpanish(text: string, prior: boolean) {
  const input = plain(text);
  if (
    /\b(please|notify|tell|ask|send|show|vacation|my|approve|accept|change|confirm|yes|time off|delivery|review|watch|cancel|history|the)\b/.test(
      input,
    )
  )
    return false;
  if (
    /\b(oye|avisar|avisa|avisale|pedirle|crea|crealo|dile|quiero|me encargo|confirmo|recibido|propongo|entrega|simula|dias|retraso|manana|rechazo|aceptar|podrias|puedes|pidele|pide|solicita|pon|configura|muestra|mis|tengo|que|vacaciones|acepto|apruebo|si|enviar|envialo|mejor|el|la|los|las|de|para|historial|prepara|revisa|como|hazlo|cancela)\b/.test(
      input,
    )
  )
    return true;
  return prior;
}
export type Reply = {
  text: string;
  next?: (body: string) => Promise<Reply> | Reply;
  related?: CoordinationCase;
};
export type Context = {
  enableAgentBriefs?: () => Promise<boolean>;
  assistance?: import("./signals").Assistance;
  say: Say;
  viewer: string;
  items: CoordinationCase[];
  people: Member[];
  agentId?: string | undefined;
  zone: string;
  hours: number;
  canWrite: boolean;
  name: (id: string) => string;
  setHours: (hours: number) => void;

  prepare: (item: CoordinationCase) => Promise<void>;
  refreshHr: () => void;
  refreshWork: () => void;
  refreshTemplates?: () => void;
  checkProcedure?: () => Promise<Reply | undefined>;
  draftVersion?: number;
  alternate?: (current: CoordinationContent) => Reply | Promise<Reply>;
};
export const cancel = (s: string) =>
  /^(?:no|no,? (?:gracias|dejalo|olvidalo|cancelalo)|cancel(?:a|ar|alo)?|dejalo|olvidalo|descarta(?:lo)?|never mind|stop|descartar|para)$/.test(
    plain(s),
  );
export function confirm(
  say: Say,
  text: string,
  words: RegExp,
  execute: () => Promise<Reply>,
  edit?: (body: string) => Reply | Promise<Reply> | undefined,
): Reply {
  const expires = Date.now() + 5 * 60 * 1000;
  let used = false;
  const next = async (body: string): Promise<Reply> => {
    if (used || Date.now() > expires)
      return {
        text: say(
          "La propuesta ha caducado. Pídemela de nuevo para revisarla.",
          "This proposal expired. Ask again for a fresh review.",
        ),
      };
    used = true;
    if (cancel(body))
      return { text: say("Lo descarto. No he hecho cambios.", "Discarded. Nothing changed.") };
    if (words.test(plain(body))) {
      return execute();
    }
    const replacement = await edit?.(body);
    if (replacement) return replacement;
    return {
      text: say(
        "No me queda claro el cambio. Descarto la propuesta anterior. Dime de nuevo qué quieres hacer.",
        "I’m unsure about that change. I discarded the previous proposal. Tell me what you’d like to do.",
      ),
    };
  };
  return { text, next };
}
export function pick<T>(values: T[], body: string, name: (t: T) => string) {
  const s = plain(body).replace(/^(?:el|la|the|numero|number|a) /, "");
  const index = [
    "primero",
    "primera",
    "first",
    "segundo",
    "segunda",
    "second",
    "tercero",
    "tercera",
    "third",
  ].indexOf(s);
  if (index >= 0) return values[Math.floor(index / 3)];
  if (/^\d{1,4}$/.test(s)) return values[Number(s) - 1];
  if (!s) return;
  const matches = values.filter((v) => plain(name(v)) === s);
  if (matches.length === 1) return matches[0];
  const parts = values.filter((v) => plain(name(v)).includes(s));
  return parts.length === 1 ? parts[0] : undefined;
}
export const format = (date: string, say: Say) =>
  dateTimeText(new Date(date), say("es-ES", "en-US"), { dateStyle: "medium", timeStyle: "short" });
export function dateOf(text: string) {
  const parts = plain(text)
    .replace(/^for /, "")
    .replace(
      /^(.*(?:\d{4}-\d\d-\d\d|\d{1,2}\/\d{1,2}\/\d{4}|hoy|manana|tomorrow|today)) (\d\d?(?::\d\d)?)$/,
      "$1 at $2",
    )
    .match(/^(.+?)(?: (?:a las? |at )(\d{1,2})(?::(\d\d))?)?$/);
  if (!parts?.[1]) return null;
  const iso = spokenDay(parts[1]);
  if (!iso) return null;
  const now = new Date(`${iso}T12:00`);
  const hour = Number(parts[2] ?? 17),
    minute = Number(parts[3] ?? 0);
  if (hour > 23 || minute > 59) return null;
  now.setHours(hour, minute, 0, 0);
  return now.getHours() === hour && now.getTime() > Date.now() ? now.toISOString() : null;
}

// Strip only a polite opening. Negation and quoted verbs must stay part of the user's message.
export function requestBody(text: string) {
  const initial = text.trim().replace(/^(?:oye|hey|por favor|please)[, ]+/iu, "");
  const body = initial.replace(/^¿?(?:puedes|podr[ií]as|can you|could you)(?: por favor)?[, ]+/iu, "");
  return initial === body ? body : body.replace(/\?$/u, "");
}

const months =
  "enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre".split(" ");
function calendarDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day)
    return null;
  return date.toISOString().slice(0, 10);
}
function localDay(date: Date) {
  return calendarDate(date.getFullYear(), date.getMonth() + 1, date.getDate())!;
}

// Resolve a missing year to the next occurrence. Review the resulting date before any write.
export function spokenDay(value: string, today = new Date()) {
  const input = plain(value).replace(/^(?:para )?(?:el )?/, "");
  if (/^(hoy|manana|pasado manana|today|tomorrow)$/.test(input)) {
    const date = new Date(today);
    date.setDate(date.getDate() + (input === "pasado manana" ? 2 : /manana|tomorrow/.test(input) ? 1 : 0));
    return localDay(date);
  }
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(input);
  if (iso) return calendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const numeric = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(input);
  if (numeric) return calendarDate(Number(numeric[3]), Number(numeric[2]), Number(numeric[1]));
  const written = /^(\d{1,2}) (?:de )?([a-z]+)(?: (?:de )?(\d{4}))?$/.exec(input);
  if (!written?.[2]) return null;
  const month = months.indexOf(written[2]) + 1;
  const day = Number(written[1]);
  const past = month < today.getMonth() + 1 || (month === today.getMonth() + 1 && day < today.getDate());
  return calendarDate(Number(written[3] ?? today.getFullYear() + Number(past)), month, day);
}

export function leaveRange(start: string, end: string) {
  const to = spokenDay(end);
  if (!to) return null;
  const shared = /^(\d{1,2})(?: (?:de )?([a-z]+))?$/.exec(plain(start));
  const from = shared
    ? calendarDate(
        Number(to.slice(0, 4)),
        shared[2] ? months.indexOf(shared[2]) + 1 : Number(to.slice(5, 7)),
        Number(shared[1]),
      )
    : spokenDay(start);
  if (!from || from > to) return null;
  return { from, to };
}
