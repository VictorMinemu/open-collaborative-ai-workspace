import {
  applicableSteps,
  CompanyAction,
  type CompanyDefinition,
  CompanyDesk,
  type CompanyStep,
  CompanySteps,
  hasChatSecret,
} from "@ocw/contracts";
import { api } from "@/lib/api";
import { type Context, confirm, plain, type Reply } from "./language";

const path = "/api/v1/company-processes";
export const loadDesk = () => api.get(path, { schema: CompanyDesk });
export const yes =
  /^(?:si|yes|confirmo|adelante|publicalo|publish it|send it|envialo|inicialo|hazlo|confirm|start it)$/;
export async function apply(ctx: Context, input: CompanyAction) {
  const result = await api.post(path, { body: CompanyAction.parse(input), schema: CompanyDesk });
  ctx.refreshWork();
  return result;
}
function clause(text: string, stage: number): CompanyStep | undefined {
  let body = text.trim().replace(/[.,;]+$/, "");
  const conditional = / (?:solo |only )?(?:si es|if) (intern[oa]|extern[oa]|internal|external)$/iu.exec(body);
  if (conditional) body = body.slice(0, conditional.index);
  const time = / (?:en|in|within) (\d{1,3}) (?:hora[s]?|hours?)$/iu.exec(body);
  if (time) body = body.slice(0, time.index);
  const match =
    /^(?:pide|p[ií]dele|solicita) (?:a |al )(.+?) que (.+)$/iu.exec(body) ??
    /^ask (.+?) to (.+)$/iu.exec(body) ??
    /^([^:]+):\s*(.+)$/u.exec(body);
  if (
    !match?.[1] ||
    !match[2] ||
    /\b(si|if|excepto|unless|salvo|except|cuando|when|only|solo|luego|then|despu[eé]s)\b/iu.test(match[2])
  )
    return;
  return {
    stage,
    role: match[1],
    work: match[2],
    hours: Number(time?.[1] ?? 24),
    when: conditional ? (/^in/i.test(conditional[1]!) ? "internal" : "external") : "always",
  };
}
export function parseSteps(body: string) {
  const steps = [];
  for (const [i, group] of body
    .trim()
    .split(/[.,;]?\s+(?:(?:y|and)\s+)?(?:despu[eé]s|luego|then|a continuaci[oó]n),?\s+/iu)
    .entries()) {
    for (const text of group.split(
      /[.,;]?\s+(?:en paralelo,? |in parallel,? |(?:y|and) (?=pide |p[ií]dele |solicita |ask ))/iu,
    )) {
      const step = clause(text, i + 1);
      if (!step) return;
      steps.push(step);
    }
  }
  const result = CompanySteps.safeParse(steps);
  return result.success ? result.data : undefined;
}
export function simulation(ctx: Context, steps: CompanyStep[]) {
  const branch = (v: "internal" | "external") => {
    const active = applicableSteps(steps, v);
    return [...new Set(active.map((s) => s.stage))]
      .map((stage) =>
        active
          .filter((s) => s.stage === stage)
          .map((s) => s.role)
          .join(" + "),
      )
      .join(" → ");
  };
  return [
    ctx.say("Interno", "Internal") + " · " + branch("internal"),
    ctx.say("Externo", "External") + " · " + branch("external"),
    ctx.say(
      "Si cancelas, retiro lo pendiente y te pido revisar lo ya aceptado.",
      "Cancelling withdraws pending requests and flags commitments for review.",
    ),
  ].join("\n");
}
export const scopeName = (ctx: Context, desk: CompanyDesk, id: string | null) =>
  id === null
    ? ctx.say("Toda la empresa", "Company-wide")
    : (desk.scopes.find((s) => s.id === id)?.name ?? "");
export function teach(
  ctx: Context,
  desk: CompanyDesk,
  name: string,
  body?: string,
  restore?: CompanyDefinition,
  edition?: number,
): Reply {
  const { say } = ctx;
  const allowed = desk.scopes.filter((s) => s.canPublish && (!restore || s.id === restore.unitId));
  if (!allowed.length || !ctx.canWrite)
    return { text: say("No tienes permiso para publicar aquí.", "You cannot publish here.") };
  if (!name.trim() || name.length > 100 || hasChatSecret(name) || (body && hasChatSecret(body)))
    return {
      text: say(
        "Quita los datos sensibles y revisa el nombre.",
        "Remove sensitive details and check the name.",
      ),
    };
  const steps = restore && edition ? restore.editions[edition - 1] : body && parseSteps(body);
  if (restore && !steps) return { text: say("No encuentro esa versión.", "I couldn’t find that version.") };
  if (!steps)
    return {
      text: say(
        "¿Qué debe hacer cada equipo? Por ejemplo, «Pide a Sistemas que prepare un portátil en 12 horas solo si es interno y pide a RRHH que organice la bienvenida. Después pide a Dirección que confirme el alta».",
        "What should each team do? For example, “Ask IT to prepare a laptop in 12 hours only if internal and ask HR to arrange induction. Then ask Management to confirm.”",
      ),
      next: (value) => teach(ctx, desk, name, value),
    };
  const choose = (scope: CompanyDesk["scopes"][number]): Reply => {
    const prior = desk.definitions.find(
      (d) =>
        d.unitId === scope.id &&
        d.name.normalize("NFKC").toLowerCase() === name.normalize("NFKC").toLowerCase(),
    );
    const version = prior?.version ?? 0;
    const intro = name + " · " + scopeName(ctx, desk, scope.id) + " · v" + (version + 1);
    const text = [
      intro,
      ...steps.map(
        (s) =>
          say("Fase ", "Stage ") +
          s.stage +
          " · " +
          s.role +
          " · " +
          s.work +
          " · " +
          s.hours +
          " h" +
          (s.when === "always"
            ? ""
            : s.when === "internal"
              ? say(" · solo internos", " · internal only")
              : say(" · solo externos", " · external only")),
      ),
      "\n" + simulation(ctx, steps),
      say("Tú inicias cada caso manualmente.", "You start each case manually."),
      say(
        "Cada fase espera tu verificación. Los casos abiertos seguirán igual. ¿Lo publico sin enviar encargos?",
        "Each stage waits for your verification. Publishing sends nothing and leaves active runs unchanged. Publish?",
      ),
    ].join("\n");
    return confirm(
      say,
      text,
      yes,
      async () => {
        await apply(ctx, { action: "publish", name, unitId: scope.id, version, steps });
        return {
          text:
            say("Publicado. ", "Published. ") +
            intro +
            say(" Para probarlo, dime «Inicia el flujo de ", " To try it, say “Start the workflow ") +
            name +
            say(" para REF-01».", " for REF-01”."),
        };
      },
      (edit) => teach(ctx, desk, name, edit.replace(/^(?:mejor|instead)[, ]+/iu, "")),
    );
  };
  if (allowed.length === 1) return choose(allowed[0]!);
  const ask = (): Reply => ({
    text:
      say("¿Quién podrá usarlo? ", "Who can use it? ") +
      allowed.map((s, i) => i + 1 + ". " + scopeName(ctx, desk, s.id)).join(" · "),
    next: (answer) => {
      const matches = allowed.filter(
        (s, i) => plain(answer) === plain(scopeName(ctx, desk, s.id)) || answer.trim() === String(i + 1),
      );
      return matches.length === 1 ? choose(matches[0]!) : ask();
    },
  });
  return ask();
}
