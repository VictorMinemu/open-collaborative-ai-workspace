import {
  applicableSteps,
  type CompanyDefinition,
  type DepartmentRun,
  hasChatSecret,
  type Member,
} from "@ocw/contracts";
import { apply, yes } from "./company-teaching";
import { type Context, confirm, format, plain, type Reply } from "./language";

function label(ctx: Context, p: Member) {
  return ctx.people.filter((other) => plain(other.displayName) === plain(p.displayName)).length > 1
    ? p.displayName + " (" + (p.email ?? p.userId.slice(-8)) + ")"
    : p.displayName;
}
function choose(ctx: Context, prompt: string, selected: (person: Member) => Reply, initial?: string): Reply {
  const { say } = ctx;
  const people = ctx.people.filter((p) => p.userId !== ctx.viewer && p.status === "active");
  if (!people.length)
    return { text: say("No hay otras personas disponibles.", "No other people are available.") };
  const ask = (list: Member[]): Reply => ({
    text:
      prompt +
      "\n" +
      list
        .slice(0, 8)
        .map((p, i) => i + 1 + ". " + label(ctx, p))
        .join(" · "),
    next: (body) => resolve(body, list),
  });
  const resolve = (value: string, list: Member[]): Reply => {
    const query = plain(value).replace(/^(?:a |mejor |to )/, "");
    const numbered = /^[1-8]$/.test(query) ? list[Number(query) - 1] : undefined;
    if (numbered) return selected(numbered);
    const exact = people.filter((p) => plain(p.displayName) === query);
    const matches = exact.length
      ? exact
      : people.filter((p) => plain(p.displayName).split(" ").includes(query));
    return matches.length === 1 ? selected(matches[0]!) : ask(matches.length ? matches : people);
  };
  return initial ? resolve(initial, []) : ask(people);
}

export function launch(ctx: Context, definition: CompanyDefinition, reference: string): Reply {
  const { say } = ctx;
  if (!ctx.canWrite || hasChatSecret(reference) || !reference || reference.length > 150)
    return {
      text: say(
        "Revisa tus permisos y usa una referencia breve que puedas compartir.",
        "Check permissions and use a short shareable reference.",
      ),
    };
  const edition = definition.editions.at(-1)!;
  function assign(variant: "external" | "internal", people: Member[]): Reply {
    const steps = applicableSteps(edition, variant);
    const step = steps[people.length];
    if (step)
      return choose(
        ctx,
        step.role + " · " + step.work + "\n" + say("¿A quién se lo pido?", "Who should I ask?"),
        (p) => assign(variant, [...people, p]),
      );
    const preview = [
      definition.name +
        " · v" +
        definition.version +
        " · " +
        reference +
        " · " +
        (variant === "external" ? say("Externo", "External") : say("Interno", "Internal")),
      ...steps.map(
        (s, i) =>
          i +
          1 +
          ". " +
          label(ctx, people[i]!) +
          " · " +
          s.work +
          " · " +
          s.hours +
          " h · " +
          say("fase ", "stage ") +
          s.stage,
      ),
      say(
        "Enviaré la primera fase ahora. Tras tu verificación de toda una fase, enviaré la siguiente. Los plazos cuentan desde cada envío. Nadie queda comprometido. ¿Lo inicio?",
        "I’ll send the first stage now and release the next after you verify every result in the previous stage. Deadlines start at delivery. Nobody is committed. Start?",
      ),
    ].join("\n");
    const requestId = crypto.randomUUID();
    return confirm(
      say,
      preview,
      yes,
      async () => {
        const result = await apply(ctx, {
          action: "start",
          requestId,
          definitionId: definition.id,
          version: definition.version,
          reference,
          variant,
          recipients: people.map((p) => p.userId),
        });
        const run = result.runs.find((r) => r.reference === reference && r.definitionId === definition.id);
        return {
          text: run
            ? describe(ctx, run)
            : say("Revisa el estado antes de repetir el envío.", "Check status before retrying."),
        };
      },
      (body) => {
        const edit = /^(?:cambia (?:el )?paso|change step) (\d+) (?:a|to) (.+)$/iu.exec(body);
        const i = Number(edit?.[1]) - 1;
        if (!edit || !steps[i]) return;
        return choose(
          ctx,
          steps[i].role,
          (p) =>
            assign(
              variant,
              people.map((old, j) => (i === j ? p : old)),
            ),
          edit[2],
        );
      },
    );
  }
  const ask = (): Reply => ({
    text: say(
      "¿Es interno o externo? Solo incluiré los pasos que correspondan.",
      "Is this internal or external? I’ll include only applicable steps.",
    ),
    next: (body) => {
      if (/^(?:es |es un |es una )?(?:extern[oa]|external)$/.test(plain(body))) return assign("external", []);
      if (/^(?:es |es un |es una )?(?:intern[oa]|internal)$/.test(plain(body))) return assign("internal", []);
      return ask();
    },
  });
  return edition.some((s) => s.when !== "always") ? ask() : assign("internal", []);
}

function describe(ctx: Context, run: DepartmentRun) {
  const { say } = ctx;
  const states = {
    requested: say("pendiente de respuesta", "awaiting reply"),
    accepted: say("aceptado", "accepted"),
    verified: say("verificado", "verified"),
    submitted: say("falta tu verificación", "needs your review"),
    declined: say("rechazado, puedes reasignarlo", "declined, can be reassigned"),
    alternative: say("hay una alternativa", "counteroffer"),
    at_risk: say("en riesgo", "at risk"),
    withdrawn: say("retirado", "withdrawn"),
    delivered: say("entregado", "delivered"),
    acknowledged: say("recibido", "acknowledged"),
    answered: say("contestado", "answered"),
  };
  const status = {
    active: say("En curso", "Active"),
    blocked: say(
      "Bloqueado. Revisa los permisos o cambia el responsable.",
      "Blocked. Check access or reassign.",
    ),
    completed: say("Todos los resultados verificados", "All results verified"),
    cancelled: say("Cancelado", "Cancelled"),
    recovery: say(
      "Cancelado con efectos pendientes de revisión. Registra la resolución.",
      "Stopped with consequences to review. Record the resolution.",
    ),
  };
  return [
    run.name + " · " + run.reference + " · v" + run.definitionVersion,
    status[run.status],
    ...run.steps.map(
      (s, i) =>
        i +
        1 +
        ". " +
        ctx.name(s.recipientId) +
        " · " +
        s.work +
        " · " +
        (s.state
          ? states[s.state]
          : ["recovery", "cancelled"].includes(run.status)
            ? say("omitido", "skipped")
            : say("en espera", "waiting")) +
        (s.dueAt && s.state && !["withdrawn", "verified", "declined"].includes(s.state)
          ? " · " +
            (Date.parse(s.dueAt) < Date.now() ? say("vencido ", "overdue ") : "") +
            format(s.dueAt, say)
          : ""),
    ),
    run.receipt,
  ]
    .filter(Boolean)
    .join("\n");
}

export function manage(
  ctx: Context,
  run: DepartmentRun,
  action: string,
  index?: number,
  name?: string,
): Reply {
  const { say } = ctx;
  const current = describe(ctx, run);
  const target = { runId: run.id, version: run.version };
  const change = async (input: Parameters<typeof apply>[1]) => {
    const result = await apply(ctx, input);
    return { text: describe(ctx, result.runs.find((r) => r.id === run.id)!) };
  };
  if (action === "review" || !ctx.canWrite) return { text: current };
  if (action === "reconcile" && run.status === "recovery")
    return {
      text:
        current +
        say(
          "\n¿Qué hiciste para resolver los efectos? Incluye una referencia sin datos privados.",
          "\nHow were the consequences resolved? Include a reference without private details.",
        ),
      next: (receipt) => {
        if (!receipt.trim() || receipt.length > 500 || hasChatSecret(receipt) || yes.test(plain(receipt)))
          return {
            text: say(
              "Necesito una descripción válida de lo resuelto.",
              "Provide a valid account of the resolution.",
            ),
          };
        return confirm(
          say,
          receipt +
            say(
              "\n¿Registro tu revisión manual? No modifica los encargos ya aceptados.",
              "\nRecord your manual review? Existing commitments remain unchanged.",
            ),
          yes,
          () => change({ action: "reconcile", ...target, receipt }),
        );
      },
    };
  if (!["active", "blocked"].includes(run.status)) return { text: current };
  if (action === "resume" && run.status === "blocked")
    return confirm(
      say,
      current +
        say(
          "\n¿Vuelvo a comprobar los permisos y envío la fase pendiente?",
          "\nRecheck permissions and release the pending stage?",
        ),
      yes,
      () => change({ action: "resume", ...target }),
    );
  if (action === "cancel")
    return confirm(
      say,
      current +
        say(
          "\n¿Cancelo las fases siguientes, retiro lo pendiente y aviso a quienes ya aceptaron y siguen activos? Tendrás que revisar manualmente los efectos.",
          "\nStop later stages, withdraw pending requests and notify active members who already accepted? You must review consequences manually.",
        ),
      yes,
      () => change({ action: "cancel", ...target, caseVersions: run.steps.map((s) => s.caseVersion) }),
    );
  const step = run.steps[index ?? -1];
  if (
    action === "replace" &&
    step &&
    index !== undefined &&
    (!step.state || ["declined", "withdrawn", "requested", "alternative"].includes(step.state))
  )
    return choose(
      ctx,
      step.work,
      (p) =>
        confirm(
          say,
          current +
            "\n" +
            say("¿Cambio el paso ", "Change step ") +
            (index + 1) +
            say(" a ", " to ") +
            p.displayName +
            say(
              "? Retiraré la petición anterior y enviaré la nueva cuando corresponda.",
              "? I’ll withdraw any pending request and send the replacement when due.",
            ),
          yes,
          () =>
            change({
              action: "replace",
              ...target,
              index,
              caseVersion: step.caseVersion,
              recipientId: p.userId,
            }),
        ),
      name,
    );
  return { text: current + say("\nEse cambio no está disponible.", "\nThat change is unavailable.") };
}
