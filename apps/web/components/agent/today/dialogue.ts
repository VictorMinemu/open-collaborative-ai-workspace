import { companyCommand, isCompanyCommand } from "./company";
import { type Context, cancel, plain, type Reply, requestBody } from "./language";
import { leave, reviews } from "./leave";
import { finished, intentFor } from "./model";
import { decision, detail, handoff, overview } from "./people";
import { procedureCommand } from "./procedures";
import { processRequest } from "./processes";
import { isRoutingCommand, routingCommand } from "./routing";
import { assistanceCommand } from "./signals";
import { isSourceProofCommand, sourceProofCommand } from "./source-proof";

export function answer(
  ctx: Context,
  text: string,
  prior: Reply | undefined,
  focus = prior?.related,
): Reply | Promise<Reply> | undefined {
  const { say } = ctx;
  const body = requestBody(text);
  const s = plain(body);
  if (prior?.next) {
    if (cancel(text))
      return { text: say("Lo dejo aquí. No he aplicado la propuesta.", "I’ve discarded the proposal.") };
    return prior.next(text);
  }
  const special =
    companyCommand(ctx, body) ?? routingCommand(ctx, body) ?? sourceProofCommand(ctx, body, focus);
  if (special) return special;
  if (
    /^(?:mis pendientes|que (?:tengo|hay|me queda) (?:para hoy|pendiente|por hacer)|que hay de nuevo|que tengo hoy|ponme al dia|what.s pending|what do i have today|what.s new|catch me up)$/.test(
      s,
    )
  )
    return overview(ctx, false);
  if (
    /^(?:historial|muestrame el historial|que hemos cerrado|que hemos terminado|history|show my history|what.s done)$/.test(
      s,
    )
  )
    return overview(ctx, true);
  if (
    /^(?:revisa|revisar|muestra(?:me)?|dime|ver|review|show)(?: las| mis| me)? (?:solicitudes de vacaciones|vacaciones pendientes|vacation requests|pending leave)$/.test(
      s,
    )
  )
    return reviews(ctx);
  if (/^(?:pide (?:apoyo|cobertura|ayuda) a |ask for backup from )/.test(s)) {
    const name = body.replace(/^(?:pide (?:apoyo|cobertura|ayuda) a |ask for backup from )/iu, "");
    const draft = intentFor(
      "ask " +
        name +
        " to " +
        say(
          "¿Puedes cubrir el trabajo pendiente? Acordaremos los detalles antes de compartir información.",
          "Can you provide backup? We’ll agree on details before sharing information.",
        ),
      ctx.people,
    );
    if (draft && draft.kind !== "vacation") return handoff(ctx, draft);
  }
  const request = intentFor(body, ctx.people);
  if (request) return request.kind === "vacation" ? leave(ctx, request) : handoff(ctx, request);
  const process = assistanceCommand(ctx, body) ?? procedureCommand(ctx, body) ?? processRequest(ctx, body);
  if (process) return process;
  if (focus) {
    if (
      /^(?:dame mas detalles|cuentame mas|detalles|que ha pasado|more details|tell me more|details)$/.test(s)
    )
      return detail(ctx, focus);
    const step = decision(ctx, focus, body);
    if (step) return step;
  }
  if (
    /^(?:si|yes|confirmo|confirm|hazlo|manda(?:lo)?|envia(?:lo|la)?|send it|adelante|acepto|aprobado|apruebo|apruebala|aplicalo|activalo|cancelar|cancela)$/.test(
      s,
    )
  ) {
    return {
      text: say(
        "No hay una propuesta lista para confirmar. ¿Qué quieres que revise?",
        "I don’t have a proposal to confirm. What would you like me to review?",
      ),
    };
  }
  const match =
    /^(?:revisa|abre|muestrame|como va|que pasa con|review|open|show me)(?: el encargo de| lo de| la peticion de| the request from)? (.+)$/u.exec(
      s,
    );
  if (match?.[1]) {
    const target = match[1];
    const list = ctx.items.filter(
      (i) =>
        plain(i.subject).includes(target) ||
        plain(ctx.name(i.recipientId === ctx.viewer ? i.senderId : i.recipientId)).includes(target),
    );
    if (list.length === 1) return detail(ctx, list[0]!);
    if (list.length > 1) return overview({ ...ctx, items: list }, list.every(finished));
  }
  return;
}

export function isDeskCommand(text: string) {
  const body = requestBody(text);
  return (
    isCompanyCommand(body) ||
    isRoutingCommand(body) ||
    isSourceProofCommand(body) ||
    /^(?:(?:deja de )?prepara(?:r|me)? .*encargos|deja de preparar|para la preparacion|prepare incoming requests|stop preparing)/.test(
      plain(body),
    )
  );
}
