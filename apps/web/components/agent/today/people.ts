import {
  type CoordinationAction,
  CoordinationCase,
  CoordinationCreate,
  coordinationActions,
  UnitRole,
} from "@ocw/contracts";
import { api } from "@/lib/api";
import { checkChatIntent } from "@/lib/secret-preflight";
import { type Context, confirm, dateOf, format, pick, plain, type Reply } from "./language";
import { dateConflict, finished, type Handoff, intentFor, prepareDecision } from "./model";
import { discardDraft, discardWords, saveDraft } from "./routing-draft";

const route = "/api/v1/coordination";
const sendWords =
  /^(?:(?:si|yes),? )?(?:envia(?:lo|la)?|manda(?:lo|la)?|adelante|hazlo|send(?: it)?|go ahead|confirmo el envio|si|yes)$/;
export function handoff(ctx: Context, d: Handoff, dueAt: string | null = null): Reply {
  const { say, people } = ctx;
  if (!ctx.canWrite)
    return {
      text: say(
        "No tienes permiso para enviar mensajes aquí.",
        "You don’t have permission to send messages here.",
      ),
    };
  const person = people.find((p) => p.userId === d.recipientId && p.status === "active");
  if (!person) {
    if (d.recipientId)
      return {
        text: say(
          "Esa persona ya no está disponible. Indícame otro destinatario.",
          "That person is no longer available. Give me another recipient.",
        ),
      };
    const possible = people.filter((p) =>
      plain(d.subject).startsWith(`${plain(p.displayName).split(" ")[0]} `),
    );
    const list = possible.length ? possible : people;
    if (!list.length)
      return {
        text: say(
          "No encuentro compañeros disponibles en este espacio.",
          "There are no available teammates here.",
        ),
      };
    const names = possible
      .slice(0, 8)
      .map((p, i) => `${i + 1}. ${p.displayName} · ${p.email ?? p.userId.slice(-8)}`)
      .join("\n");
    return {
      text:
        say(
          "¿A quién te refieres? Dime su nombre completo o su correo.",
          "Who do you mean? Give me their full name or email.",
        ) + (names ? `\n${names}` : ""),
      next: (body) => {
        const found =
          list.find((p) => plain(p.email ?? "") === plain(body)) ?? pick(list, body, (p) => p.displayName);
        if (!found) return handoff(ctx, d, dueAt);
        const resolved = intentFor(`tell ${d.subject}`, [found]);
        return handoff(
          ctx,
          {
            ...d,
            recipientId: found.userId,
            subject:
              resolved && resolved.kind !== "vacation" && resolved.recipientId ? resolved.subject : d.subject,
          },
          dueAt,
        );
      },
    };
  }
  if (!d.subject.trim())
    return {
      text: say(`¿Qué le digo a ${person.displayName}?`, `What should I tell ${person.displayName}?`),
      next: (subject) => handoff(ctx, { ...d, subject }, dueAt),
    };
  const who =
    person.displayName +
    (people.filter((p) => p.displayName === person.displayName).length > 1
      ? ` (${person.email ?? person.userId.slice(-8)})`
      : "");
  const notice = d.kind === "notice";
  const question = d.kind === "question";
  const proposal = CoordinationCreate.safeParse({
    ...d,
    requestId: crypto.randomUUID(),
    ...(ctx.draftVersion ? { draftVersion: ctx.draftVersion } : {}),
    dueAt: notice ? null : dueAt,
  });
  if (!proposal.success || !checkChatIntent(d.subject))
    return {
      text: say(
        "Necesito un mensaje de hasta 800 caracteres sin credenciales.",
        "Use up to 800 characters without credentials.",
      ),
    };
  const role = d.routing
    ? d.routing.role === UnitRole.enum.lead
      ? say(`Responsable de ${d.routing.unitName}.\n`, `Lead of ${d.routing.unitName}.\n`)
      : say(`Miembro de ${d.routing.unitName}.\n`, `Member of ${d.routing.unitName}.\n`)
    : "";
  const summary = notice
    ? say(`Avisaré a ${who} sin pedirle trabajo.`, `I’ll notify ${who} without assigning work.`)
    : question
      ? say(
          `Se lo preguntaré a ${who}. La respuesta llegará a tu chat.`,
          `I’ll ask ${who}. The answer will arrive in your chat.`,
        )
      : say(
          `Se lo pediré a ${who}. Podrá aceptar o proponer otra opción.`,
          `I’ll ask ${who}. They can accept or suggest another option.`,
        );
  const deadline =
    dueAt && !notice
      ? say(
          `\nPlazo propuesto para el ${format(dueAt, say)}.`,
          `\nProposed deadline of ${format(dueAt, say)}.`,
        )
      : "";
  const hint =
    ctx.checkProcedure || ctx.draftVersion
      ? ""
      : say("Puedes cambiarlo o guardarlo como borrador. ", "You can edit this or save it as a draft. ");
  return confirm(
    say,
    `${role}${summary}\n\n“${d.subject}”${deadline}\n\n${hint}${say("¿Lo envío?", "Should I send it?")}`,
    sendWords,
    async () => {
      const invalid = await ctx.checkProcedure?.();
      if (invalid) return invalid;
      const response = await api.post(route, { body: proposal.data, schema: CoordinationCase });
      return {
        text: notice
          ? say(
              `Aviso entregado a ${who}. Todavía no ha confirmado la lectura.`,
              `Delivered to ${who}. They haven’t acknowledged it yet.`,
            )
          : question
            ? say(
                `Pregunta enviada a ${who}. La respuesta llegará a tu chat.`,
                `Sent to ${who}. The answer will arrive in your chat.`,
              )
            : say(
                `Petición enviada a ${who}. Aún no ha aceptado.`,
                `Sent to ${who}. Acceptance is still pending.`,
              ),
        related: response,
      };
    },
    (body) => {
      const words = plain(body);
      if (ctx.draftVersion && discardWords.test(words)) return discardDraft(ctx, ctx.draftVersion);
      const { requestId: _, draftVersion: __, ...content } = proposal.data;
      if (
        !ctx.checkProcedure &&
        /^(?:guarda(?:lo)?(?: como| el| mi| este)? borrador|guarda(?:lo)? para luego|guardalo|save (?:it as a |the |my |this |as a )?draft|save it(?: for later)?)$/.test(
          words,
        )
      )
        return saveDraft(ctx, content);
      if (
        d.routing &&
        ctx.alternate &&
        /^(?:otra persona|a otro|otra opcion|otra alternativa|alguien mas|otro responsable|someone else|another lead|another option)$/.test(
          words,
        )
      )
        return ctx.alternate(content);
      const corrected = body.replace(/^(?:no[, ]+)?(?:mejor|actually|instead|please)[, ]+/iu, "");
      const other = intentFor(corrected, people);
      if (other && other.kind !== "vacation") return handoff(ctx, other);
      const when = dateOf(corrected);
      if (when && !notice) return handoff(ctx, d, when);
      const change =
        /^(p[ií]dele|p[ií]deselo|preg[uú]ntale|preg[uú]ntaselo|dile|av[ií]sale|ask them|tell them)(?: (?:que |to |that )?(.+))?$/iu.exec(
          corrected,
        );
      if (change)
        return handoff(
          ctx,
          {
            ...d,
            kind: /^preg/i.test(change[1] ?? "")
              ? "question"
              : /^(?:p|ask)/i.test(change[1] ?? "")
                ? "request"
                : "notice",
            subject: change[2] ?? d.subject,
          },
          dueAt,
        );
      const replace =
        /^(?:cambia(?:lo)?(?: el mensaje)? (?:a|por)|pon|que diga|say|change it to|make it)\s+(.+)$/iu.exec(
          corrected,
        );
      if (replace?.[1]) return handoff(ctx, { ...d, subject: replace[1] }, dueAt);
      if (/^(?:a |to |para )/i.test(corrected)) {
        const found = pick(people, corrected.replace(/^(?:a|to|para) /iu, ""), (p) => p.displayName);
        if (found)
          return handoff(ctx, { kind: d.kind, subject: d.subject, recipientId: found.userId }, dueAt);
      }
      return;
    },
  );
}

// The creation payload stays immutable. An approved counteroffer defines what the recipient promised.
function agreedAlternative(item: CoordinationCase, say: Context["say"]) {
  const offer = item.events.find(
    (e, i) => e.action === "counter" && item.events[i + 1]?.action === "approve",
  );
  return offer ? say(`\nAlternativa acordada. “${offer.note}”`, `\nAgreed alternative. “${offer.note}”`) : "";
}

export function describe(ctx: Context, item: CoordinationCase) {
  const { say, name, viewer } = ctx;
  const mine = item.recipientId === viewer;
  const who = name(mine ? item.senderId : item.recipientId);
  const event = item.events.at(-1);
  const due = item.dueAt ? format(item.dueAt, say) : null;
  const shift = dateConflict(item);
  const proposal = event?.proposedDueAt ? format(event.proposedDueAt, say) : null;
  const when = due ? say(` El plazo es el ${due}.`, ` It’s due ${due}.`) : "";
  const asked = item.kind === "question";
  const incoming = mine
    ? say(`${who} te ${asked ? "pregunta" : "pide"}`, `${who} asks`)
    : say(`Le ${asked ? "preguntaste" : "pediste"} a ${who}`, `You asked ${who}`);
  const subject = `“${item.subject}”`;
  const agreed = agreedAlternative(item, say);
  const update = event?.note ? `\n“${event.note}”` : "";
  switch (item.state) {
    case "delivered":
      return mine
        ? say(`${who} te avisa. ${subject}`, `${who} sent an update. ${subject}`)
        : say(
            `Tu aviso a ${who} está entregado. ${subject}`,
            `Your update to ${who} was delivered. ${subject}`,
          );
    case "requested":
      return (
        `${incoming} ${subject}.${when} ` +
        (mine
          ? asked
            ? say("¿Qué le contesto?", "What should I answer?")
            : say("¿Te encargas?", "Can you take it on?")
          : say("Sigo esperando su respuesta.", "I’m waiting for their reply."))
      );
    case "accepted":
      return (
        (mine
          ? say(
              `Te comprometiste con ${who} a resolver ${subject}.`,
              `You agreed to handle ${subject} for ${who}.`,
            )
          : say(`${who} aceptó ${subject}.`, `${who} accepted ${subject}.`)) +
        when +
        agreed +
        (event?.action === "revise" ? say("\nHan pedido cambios.", "\nChanges requested.") + update : "")
      );
    case "alternative":
    case "at_risk":
      return (
        (mine
          ? say(
              `Has propuesto un cambio a ${who} para ${subject}.`,
              `You proposed a change to ${who} for ${subject}.`,
            )
          : say(`${who} propone un cambio para ${subject}.`, `${who} proposes a change to ${subject}.`)) +
        agreed +
        update +
        (proposal
          ? say(`\nNueva fecha propuesta para el ${proposal}.`, `\nProposed date of ${proposal}.`)
          : "") +
        (shift ? say(` Supone un retraso de ${shift}.`, ` That’s ${shift} later.`) : "") +
        (mine
          ? say(" Espero respuesta.", " Waiting for a reply.")
          : say(" ¿Aceptas el cambio?", " Do you accept the change?"))
      );
    case "submitted":
      return (
        (mine
          ? say(
              `Enviaste el resultado a ${who}. Falta su verificación.`,
              `You sent the result to ${who} for verification.`,
            )
          : say(
              `${who} entregó el resultado de ${subject}. ¿Lo has comprobado?`,
              `${who} submitted the result of ${subject}. Have you checked it?`,
            )) +
        agreed +
        update
      );
    case "verified":
      return say(`Resultado verificado y cerrado. ${subject}`, `Verified and closed. ${subject}`) + agreed;
    case "acknowledged":
      return say(`Lectura confirmada. ${subject}`, `Acknowledged. ${subject}`);
    case "answered":
      return (
        (mine
          ? say(`Contestaste a ${who}. ${subject}`, `You answered ${who}. ${subject}`)
          : say(`${who} contestó. ${subject}`, `${who} answered. ${subject}`)) + update
      );
    case "withdrawn":
      return say(`Petición retirada. ${subject}`, `Request withdrawn. ${subject}`);
    case "declined":
      return say(`Petición rechazada. ${subject}`, `Request declined. ${subject}`);
  }
}
export function detail(ctx: Context, c: CoordinationCase): Reply {
  const { say } = ctx;
  const { prior, correction, overlaps } = prepareDecision(ctx.items, c, ctx.viewer);
  const warning = overlaps
    ? say(
        `\nTienes otros ${overlaps} compromisos en esa franja de una hora.`,
        `\nYou have ${overlaps} other commitments due within an hour.`,
      )
    : "";
  const previous =
    prior && correction
      ? say(
          `\nEn la última entrega te pidieron este cambio. “${correction}”`,
          `\nThe last delivery needed this change. “${correction}”`,
        )
      : "";
  const result = c.state === "verified" ? c.events.findLast((e) => e.action === "submit")?.note : null;
  return { related: c, text: describe(ctx, c) + warning + previous + (result ? `\n“${result}”` : "") };
}
export function overview(ctx: Context, history: boolean): Reply {
  const { say } = ctx;
  const list = ctx.items.filter((c) => finished(c) === history);
  if (!list.length)
    return {
      text: history
        ? say("No hay encargos cerrados.", "There’s no completed work yet.")
        : say("No tienes encargos abiertos.", "You have no open requests."),
    };
  if (list.length === 1) return detail(ctx, list[0]!);
  return {
    text:
      list
        .slice(0, 10)
        .map((item, i) => `${i + 1}. ${describe(ctx, item)}`)
        .join("\n\n") +
      "\n\n" +
      say("¿Cuál quieres revisar?", "Which one would you like to review?"),
    next: (input) => {
      const selected = pick(
        list.slice(0, 10),
        input,
        (i) => `${ctx.name(i.recipientId === ctx.viewer ? i.senderId : i.recipientId)} ${i.subject}`,
      );
      return selected ? detail(ctx, selected) : overview(ctx, history);
    },
  };
}

const actions: Record<CoordinationAction, [RegExp, string, string]> = {
  accept: [
    /^(?:si,? me encargo|si|me encargo(?: yo)?|acepto(?: el encargo)?|cuenta conmigo|yes|accept|i.ll take it|i can take it)/,
    "Aceptarías el encargo",
    "You would take on this request",
  ],
  decline: [
    /^(?:rechaz[oa]|no puedo|no me encargo|no|decline|i can.t)/,
    "Rechazarías la petición",
    "You would decline the request",
  ],
  approve: [
    /^(?:si|acepto(?: el cambio| la propuesta)?|apruebo(?: el cambio)?|approve|accept the change|yes)/,
    "Aceptarías la propuesta",
    "You would accept the proposal",
  ],
  acknowledge: [
    /^(?:enterado|recibido|leido|entendido|acknowledge|got it)/,
    "Confirmarías la lectura",
    "You would acknowledge the notice",
  ],
  withdraw: [
    /^(?:retira(?:lo| la peticion)?|withdraw)/,
    "Retirarías la petición",
    "You would withdraw the request",
  ],
  keep: [
    /^(?:manten el plazo|mantengo la fecha|keep the deadline|keep the date)/,
    "Se mantendría el plazo original",
    "You would keep the original deadline",
  ],
  verify: [
    /^(?:si,? lo he comprobado|si|yes|verificado|comprobado|lo he comprobado|cierra(?:lo)?|confirmo el resultado|verified|close it|i checked it)/,
    "Confirmarías que has comprobado el resultado y cerrarías el encargo",
    "You would confirm you checked the result and close the request",
  ],
  counter: [
    /^(?:propongo|propon|ofrece|suggest|propose|i propose)/,
    "Propondrías una alternativa",
    "You would suggest an alternative",
  ],
  reschedule: [
    /^(?:propongo|propon|cambia la fecha|retrasalo|reschedule|propose)/,
    "Solicitarías un nuevo plazo sin cambiar aún el compromiso",
    "You would propose a new date while keeping the current agreement",
  ],
  submit: [
    /^(?:entrega(?: el resultado)?|envia el resultado|he terminado|resultado|submit(?: the result)?|send the result)/,
    "Compartirías el resultado para que lo verifiquen",
    "You would send the result for verification",
  ],
  revise: [
    /^(?:pide cambios|pidele que corrija|solicita cambios|request changes|ask for changes)/,
    "Pedirías una corrección",
    "You would ask for changes",
  ],
  answer: [
    /^(?:contesta(?:le|r|rle)?|responde(?:le|r|rle)?|dile|respuesta|answer|reply|tell (?:him|her|them))(?: que| that)?/,
    "Enviarías esta respuesta",
    "You would send this answer",
  ],
};
/** A plain reply to a question is its answer: "sí, a las 10" accepts nothing. */
const plainAnswer = /^(?:si|no|yes|claro|vale|ok)\b/;
export function decision(
  ctx: Context,
  c: CoordinationCase,
  body: string,
): Reply | Promise<Reply> | undefined {
  const { say } = ctx;
  const input = plain(body);
  if (
    /^(?:prepara(?:lo|me)?(?: una respuesta| un resumen| en privado)?|ayudame a responder|prepare(?: a brief| a reply)?|draft a reply)$/.test(
      input,
    )
  ) {
    if (!ctx.agentId)
      return {
        text: say(
          "Necesitas un agente personal para preparar el borrador.",
          "A personal agent is required to prepare the brief.",
        ),
      };
    return ctx.prepare(c).then(() => ({
      text: say(
        "He abierto un chat privado con el encargo. No se envía nada al equipo.",
        "I opened the request in a private chat. Nothing goes to the team.",
      ),
    }));
  }
  if (
    /^(?:repite(?:lo| el encargo)?|otra vez|repeat(?: it)?|reuse it)$/.test(input) &&
    c.state === "verified" &&
    ctx.viewer === c.senderId
  )
    return handoff(ctx, { kind: "request", recipientId: c.recipientId, subject: c.subject });
  if (!ctx.canWrite) return;
  const possible = coordinationActions(c, ctx.viewer);
  const { accept: _, counter: __, ...toQuestion } = possible;
  const allowed: typeof possible = c.kind === "question" ? toQuestion : possible;
  if (
    (allowed.accept || allowed.approve) &&
    /^(?:si|acepto|me encargo|apruebo|yes|i accept|i can take it)[, ]+(?:si|pero|solo si|siempre que|con la condicion|if|but|only if|provided)\b/.test(
      input,
    )
  )
    return {
      text: say(
        "Hay una condición. No he aceptado nada. ¿Qué alternativa quieres proponer?",
        "That sounds conditional. I haven’t accepted anything. What alternative would you like to propose?",
      ),
      ...(allowed.counter
        ? { next: (note: string) => decision(ctx, c, `propongo ${note}`) ?? detail(ctx, c) }
        : {}),
    };
  for (const action of Object.keys(allowed) as CoordinationAction[]) {
    const [pattern, es, en] = actions[action];
    const whole = c.kind === "question" && !!allowed.answer && plainAnswer.test(input);
    if (whole && action !== "answer") continue;
    const match = whole ? [""] : input.match(pattern);
    if (!match?.[0] && !whole) continue;
    const extra = body
      .trim()
      .slice(match?.[0]?.length ?? 0)
      .replace(/^[,:.\s-]+/u, "")
      .trim();
    const needsNote = ["counter", "revise", "submit", "reschedule", "answer"].includes(action);
    if (!needsNote && plain(extra)) continue;
    const request = (note: string, proposedDueAt?: string): Reply => {
      if (needsNote && !note)
        return {
          text: say(
            action === "submit"
              ? "¿Qué resultado y referencia podrán comprobar?"
              : action === "answer"
                ? "¿Qué le contesto?"
                : "¿Qué cambio propongo y por qué?",
            action === "submit"
              ? "What result and reference can they verify?"
              : action === "answer"
                ? "What should I answer?"
                : "What change should I propose and why?",
          ),
          next: (answer) => request(answer),
        };
      if (action === "reschedule" && !proposedDueAt)
        return {
          text: say("¿Qué nueva fecha y hora propongo?", "What new date and time should I suggest?"),
          next: (answer) => request(note, dateOf(answer) ?? undefined),
        };
      if (note.length > 1200 || !checkChatIntent(note))
        return {
          text: say(
            "Necesito una respuesta sin credenciales de hasta 1200 caracteres.",
            "Use up to 1,200 characters without credentials.",
          ),
        };
      const who = ctx.name(ctx.viewer === c.senderId ? c.recipientId : c.senderId);
      const detailText = action === "approve" || action === "verify" ? c.events.at(-1)?.note : note;
      const when =
        proposedDueAt ?? (action === "approve" ? c.events.at(-1)?.proposedDueAt : undefined) ?? c.dueAt;
      const prompt = [
        `${say(es, en)}.`,
        `${who} · ${c.subject}${agreedAlternative(c, say)}`,
        detailText,
        when ? format(when, say) : null,
        say("¿Lo confirmas?", "Do you confirm?"),
      ]
        .filter(Boolean)
        .join("\n");
      return confirm(
        say,
        prompt,
        /^(?:si|yes|confirmo|lo confirmo|confirm|confirm it|adelante|hazlo|envialo|send it)$/,
        async () => {
          const result = await api.post(`${route}/${c.id}`, {
            body: { version: c.version, action, note, ...(proposedDueAt ? { proposedDueAt } : {}) },
            schema: CoordinationCase,
          });
          return { related: result, text: describe(ctx, result) };
        },
      );
    };
    const date = action === "counter" || action === "reschedule" ? dateOf(extra) : null;
    return request(needsNote ? extra : "", date ?? undefined);
  }
  return;
}
