import {
  type CoordinationContent,
  type OrgUnit,
  OrgUnitList,
  UnitMemberList,
  UnitRole,
} from "@ocw/contracts";
import { api } from "@/lib/api";
import { type Context, pick, plain, type Reply, requestBody } from "./language";
import { handoff } from "./people";
import { discardDraft, discardWords, readDraft } from "./routing-draft";

const resume =
  /^(?:(?:recupera|retoma|abre|continua|muestra(?:me)?|revisa) (?:mi |el )?borrador|mi borrador|(?:resume|open|show|review) (?:my |the )?draft)$/;
function roleRequest(body: string) {
  const suffix =
    /^(ask|notify|tell) the (.{1,80}?) (?:lead|manager)(\s+(?:to|that|about)\s+.+|[:,].*)?$/iu.exec(body);
  if (suffix?.[1] && suffix[2])
    return {
      kind: /^ask$/iu.test(suffix[1]) ? ("request" as const) : ("notice" as const),
      rest: suffix[2] + (suffix[3] ?? ""),
    };
  const match =
    /^(av[ií]sa(?:le)?|notifica|dile|pide|p[ií]dele) (?:al|a la|a quien sea) (?:responsable|jef[ea]|l[ií]der|encargad[oa]) (?:de|del)(?: (?:departamento|equipo|[aá]rea) de)? (.+)$/iu.exec(
      body,
    ) ?? /^(ask|notify|tell) (?:the )?(?:lead|head|manager) (?:of|for) (.+)$/iu.exec(body);
  if (!match?.[1] || !match[2]) return;
  return { kind: /^(?:p|ask)/iu.test(match[1]) ? ("request" as const) : ("notice" as const), rest: match[2] };
}

export function isDraftControl(text: string) {
  const input = plain(requestBody(text));
  return resume.test(input) || discardWords.test(input);
}
export function isRoutingCommand(text: string) {
  const body = requestBody(text);
  return resume.test(plain(body)) || discardWords.test(plain(body)) || !!roleRequest(body);
}

function choices<T>(
  ctx: Context,
  prompt: string,
  values: T[],
  label: (value: T) => string,
  choose: (entry: T) => Reply | Promise<Reply>,
): Reply {
  const visible = values.slice(0, 10);
  const list = visible.map((entry, i) => `${i + 1}. ${label(entry)}`).join("\n");
  return {
    text: `${prompt}\n${list}`,
    next: (body) => {
      const selected = /^(?:si|yes|adelante|ok|confirmo|envialo|send it)$/.test(plain(body))
        ? undefined
        : pick(visible, body, label);
      return selected
        ? choose(selected)
        : choices(
            ctx,
            ctx.say("Elige una de estas opciones por nombre o número.", "Choose one by name or number."),
            values,
            label,
            choose,
          );
    },
  };
}

function unavailable({ say }: Context): Reply {
  return {
    text: say(
      "No encuentro un destinatario activo con ese acceso. Indícame el nombre de otra persona o equipo.",
      "I couldn’t find an eligible recipient. Give me another person or team name.",
    ),
  };
}

async function candidates(
  ctx: Context,
  unit: Pick<OrgUnit, "id" | "name">,
  content: CoordinationContent,
  mode: "lead" | "alternate" | "resume",
): Promise<Reply> {
  const { say } = ctx;
  const { members } = await api.get(`/api/v1/units/${unit.id}/members`, { schema: UnitMemberList });
  const active = members.filter(
    (m) =>
      m.status === "active" &&
      m.userId !== ctx.viewer &&
      ctx.people.some((p) => p.userId === m.userId && p.status === "active"),
  );
  type Candidate = (typeof active)[number];
  const label = (m: Candidate) => {
    const person = ctx.people.find((p) => p.userId === m.userId);
    const duplicate = active.filter((a) => plain(a.displayName) === plain(m.displayName)).length > 1;
    return m.displayName + (duplicate ? ` · ${person?.email ?? m.userId.slice(-8)}` : "");
  };
  const preview = (m: Candidate) => {
    const { dueAt, ...message } = content;
    return handoff(
      { ...ctx, alternate: (current) => candidates(ctx, unit, current, "alternate") },
      { ...message, recipientId: m.userId, routing: { unitId: unit.id, unitName: unit.name, role: m.role } },
      dueAt,
    );
  };
  if (mode === "resume") {
    const chosen = active.find((m) => m.userId === content.recipientId && m.role === content.routing?.role);
    return chosen ? preview(chosen) : unavailable(ctx);
  }
  const eligible = active.filter((m) => m.userId !== content.recipientId);
  const leads = eligible.filter((m) => m.role === UnitRole.enum.lead);
  if (mode === "lead" && leads.length === 1) return preview(leads[0]!);
  if (!eligible.length) return unavailable(ctx);
  const prompt = leads.length
    ? say(`¿A qué responsable de ${unit.name} te refieres?`, `Which lead in ${unit.name} do you mean?`)
    : say(
        "No encuentro otro responsable disponible en " +
          unit.name +
          ". ¿Prefieres preguntar a alguien del equipo?",
        `I found no other available lead in ${unit.name}. Ask a team member instead?`,
      );
  return choices(ctx, prompt, leads.length ? leads : eligible, label, preview);
}

function unitAlias(text: string) {
  const name = plain(text);
  return ["rrhh", "hr", "recursoshumanos", "humanresources"].includes(name.replace(/[. ]/g, ""))
    ? "hr"
    : name;
}

async function resolveRole(
  ctx: Context,
  request: NonNullable<ReturnType<typeof roleRequest>>,
): Promise<Reply> {
  const { units } = await api.get("/api/v1/units", { schema: OrgUnitList });
  const [name = "", body = ""] = request.rest.split(/(?:\s+(?:(?:de )?que|that|to|about)\s+|[:,]\s*)(.*)/iu);
  const named = (key: string) =>
    units.filter((u) =>
      key.startsWith("@") ? u.handle === plain(key.slice(1)) : unitAlias(u.name) === unitAlias(key),
    );
  let matches = named(name),
    subject = body;
  // “Compras del retraso” may include a unit name with its own preposition. Prefer the longest exact name.
  if (!matches.length && !body && request.kind === "notice") {
    for (const separator of [...name.matchAll(/\s+del?\s+/giu)].reverse()) {
      matches = named(name.slice(0, separator.index));
      if (matches.length) {
        subject = name.slice(separator.index + separator[0].length);
        break;
      }
    }
  }
  const select = (unit: OrgUnit) =>
    candidates(ctx, unit, { kind: request.kind, subject, recipientId: "", dueAt: null }, "lead");
  if (!matches.length) return unavailable(ctx);
  return matches.length === 1
    ? select(matches[0]!)
    : choices(
        ctx,
        ctx.say("¿A qué equipo te refieres?", "Which team do you mean?"),
        matches,
        (u) => `${u.name} · @${u.handle ?? u.id.slice(-8)}`,
        select,
      );
}

async function resumeDraft(ctx: Context, remove: boolean): Promise<Reply> {
  const { say } = ctx;
  const { payload, version } = await readDraft();
  if (!payload)
    return {
      text: say(
        "No hay ningún borrador guardado o ya ha caducado.",
        "There’s no saved draft or it has expired.",
      ),
    };
  if (remove) return discardDraft(ctx, version);
  if (!ctx.people.some((p) => p.userId === payload.recipientId && p.status === "active"))
    return unavailable(ctx);
  const scoped = { ...ctx, draftVersion: version };
  const { dueAt, ...message } = payload;
  if (message.routing)
    return candidates(
      scoped,
      { id: message.routing.unitId, name: message.routing.unitName },
      payload,
      "resume",
    );
  return handoff(scoped, message, dueAt);
}

export function routingCommand(ctx: Context, text: string): Reply | Promise<Reply> | undefined {
  const body = requestBody(text);
  if (!isRoutingCommand(body)) return;
  const remove = discardWords.test(plain(body));
  if (!remove && !ctx.canWrite) return unavailable(ctx);
  const role = roleRequest(body);
  return role ? resolveRole(ctx, role) : resumeDraft(ctx, remove);
}
