import {
  type FollowUpSource,
  FollowUpSources,
  FollowUpTerms,
  FollowUpView,
  RoutineList,
  RoutineView,
  SchedulePreviewResponse,
} from "@ocw/contracts";
import { api } from "@/lib/api";
import { wallTimeText } from "@/lib/clock";
import { followChange, saveTerms } from "@/lib/follow-up-queries";
import { routineRequest } from "@/lib/routine-queries";
import { type Context, confirm, format, pick, plain, type Reply, spokenDay } from "./language";
import { coverage, exposedWork, playbooks, reviewWindow } from "./model";
import { handoff } from "./people";

const activate = /^(?:si|yes|activa(?:lo|la)?|si,? activa(?:lo|la)|confirmo|confirm|enable it|activate it)$/;
const base = (ctx: Context) => `/api/v1/background/${ctx.agentId}`;
const requireAgent = (ctx: Context) => ({
  text: ctx.say(
    "Necesitas un agente personal activo para hacer el seguimiento.",
    "You need an active personal agent to monitor this.",
  ),
});
export async function watch(ctx: Context, objective: string, evidence: string): Promise<Reply> {
  if (!ctx.agentId) return requireAgent(ctx);
  const { say } = ctx;
  const sources = await api.get(`${base(ctx)}/sources`, { schema: FollowUpSources });
  const labels = sources.items.map((s, i) => `${i + 1}. ${s.label} · ${s.kind}`);
  const prompt = say(
    "¿Qué fuente vigilo? También puedes decirme una fecha.",
    "Which source should I watch? You can also give me a date.",
  );
  return {
    text: [objective, prompt, ...labels].join("\n"),
    next: async (value) => {
      const option = pick(sources.items, value, (o) => o.label);
      const day = spokenDay(value);
      const source: FollowUpSource | null = option
        ? { kind: option.kind, id: option.id }
        : day
          ? { kind: "date", date: day }
          : null;
      if (!source) return watch(ctx, objective, evidence);
      const label = source.kind === "date" ? source.date : option?.label;
      const terms: FollowUpTerms = {
        objective,
        source,
        reviewDays: 1,
        timeZone: ctx.zone,
        reminderDays: null,
        assessment: "deterministic",
        actions: ["read", "compare", "record"],
        requiresApproval: ["close", "external_action"],
        criteria: [
          {
            id: crypto.randomUUID(),
            test:
              source.kind === "date"
                ? "date_reached"
                : source.kind === "board"
                  ? "card_done"
                  : "event_received",
            label: say("Comprobar la fuente", "Check the source"),
          },
          { id: crypto.randomUUID(), test: "review", label: evidence },
        ],
      };
      const body = saveTerms(terms);
      const proposal = say(
        `Revisaría «${label}» cada día en ${ctx.zone}. Para cerrar habrá que comprobar «${evidence}». Te pediré permiso antes de cerrar o actuar fuera de Tandem. ¿Activo el seguimiento?`,
        `I’d check “${label}” daily in ${ctx.zone}. To close it we’ll need to verify “${evidence}”. Closure and external actions need approval. Should I activate it?`,
      );
      return confirm(say, proposal, activate, async () => {
        const review = await api.post(`${base(ctx)}/follow-ups`, { body, schema: FollowUpView });
        if (
          !review.source ||
          review.status !== "draft" ||
          review.agentId !== ctx.agentId ||
          JSON.stringify(FollowUpTerms.parse({ ...review.terms, source: review.source })) !==
            JSON.stringify(body.terms) ||
          (source.kind !== "date" && review.sourceLabel !== label)
        )
          return {
            text: say(
              "La fuente o las condiciones han cambiado. El seguimiento queda en borrador.",
              "The source or terms changed. Monitoring remains a draft.",
            ),
          };
        const result = await api.post(`/api/v1/follow-ups/${review.id}/decisions`, {
          schema: FollowUpView,
          body: followChange(review, { action: "confirm" }),
        });
        ctx.refreshWork();
        return {
          text:
            result.status === "active"
              ? say(
                  "Seguimiento activo. Te mostraré los cambios aquí.",
                  "Monitoring is active. I’ll bring changes here.",
                )
              : say("El seguimiento aún no está activo.", "Monitoring isn’t active yet."),
        };
      });
    },
  };
}
async function schedule(
  ctx: Context,
  task: string,
  hour: number,
  minute: number,
  weekly: boolean,
): Promise<Reply> {
  if (!ctx.agentId) return requireAgent(ctx);
  const { say } = ctx;
  const template = weekly ? "monday" : "morning";
  const data = await api.get(`${base(ctx)}/routines`, { schema: RoutineList });
  const exists = data.items.find((r) => r.templateId === template);
  if (exists?.automation || exists?.pendingApprovalId)
    return {
      text: say(
        "Ya hay una rutina de ese tipo activa o pendiente. No la he duplicado.",
        "That routine already exists or awaits approval. I haven’t duplicated it.",
      ),
    };
  const model = data.model;
  if (!model || !data.models.some((m) => m.provider === model.provider && m.modelId === model.modelId))
    return {
      text: say(
        "El agente todavía no tiene un modelo autorizado para esta rutina.",
        "There is no authorized model for this routine yet.",
      ),
    };
  const cron = `${minute} ${hour} * * ${weekly ? "1" : "1-5"}`;
  const preview = await api.post("/api/v1/automations/schedule-preview", {
    body: { cron, timeZone: ctx.zone },
    schema: SchedulePreviewResponse,
  });
  if (!preview.ok) return { text: say("Necesito un horario válido.", "I need a valid schedule.") };
  const request = routineRequest({
    cron,
    timeZone: ctx.zone,
    instructions: task,
    model: null,
    sourceScope: "workspace",
    delivery: "new_chat",
    notifyDone: false,
  });
  const next = preview.next.map((d) => format(d, say)).join(" · ");
  return confirm(
    say,
    say(
      `«${task}»\n${weekly ? "Cada lunes" : "De lunes a viernes"} a las ${wallTimeText(`${hour}:${String(minute).padStart(2, "0")}`)} en ${ctx.zone}. Se ejecutará en un nuevo chat privado con el modelo predeterminado (${model.modelId}) y las fuentes autorizadas del espacio. Puede consumir cuota.\nPróximas ejecuciones en tu dispositivo · ${next}\n¿La activo?`,
      `“${task}”\n${weekly ? "Mondays" : "Weekdays"} at ${wallTimeText(`${hour}:${String(minute).padStart(2, "0")}`)} in ${ctx.zone}. Each run uses the default model (${model.modelId}) in a new private chat with permitted workspace sources. Usage may apply.\nNext runs in device time · ${next}\nShould I enable it?`,
    ),
    activate,
    async () => {
      const current = await api.get(`${base(ctx)}/routines`, { schema: RoutineList });
      if (current.model?.modelId !== model.modelId || current.model?.provider !== model.provider)
        return schedule(ctx, task, hour, minute, weekly);
      const saved = await api.post(`${base(ctx)}/routines/${template}`, {
        body: request,
        schema: RoutineView,
      });
      ctx.refreshWork();
      return {
        text: saved.pendingApprovalId
          ? say(
              "Solicité la aprobación. La rutina todavía no está activa.",
              "Approval requested. This routine is not active yet.",
            )
          : saved.automation
            ? say("La rutina está guardada.", "Routine saved.")
            : say("No he podido comprobar la activación.", "I couldn’t verify activation."),
      };
    },
  );
}
export function processRequest(ctx: Context, body: string): Promise<Reply> | Reply | undefined {
  const { say } = ctx;
  const text = plain(body);
  const routine =
    /^(cada lunes|todos los lunes|every monday|cada dia laborable|de lunes a viernes|every weekday)(?: a las? | at )(\d\d?)(?::(\d\d))?[, ]+(.+)$/u.exec(
      text,
    );
  if (routine?.[4])
    return schedule(
      ctx,
      body.trim().slice(routine[0].length - routine[4].length),
      Number(routine[2]),
      Number(routine[3] ?? 0),
      (routine[1]?.includes("lunes") && !routine[1].includes("viernes")) || routine[1] === "every monday",
    );
  const watchText = /^(?:vigila|haz seguimiento de|watch|monitor) (.+)$/u.exec(text);
  if (watchText?.[1]) {
    const subject = body.trim().slice(watchText[0].length - watchText[1].length);
    return watch(
      ctx,
      subject,
      say("Comprobar el resultado antes de cerrar", "Verify the outcome before closing"),
    );
  }
  const sector =
    /^(?:prepara|empecemos con|organiza|prepare|start) (?:el |la |una? |the )?(montaje|instalacion|incorporacion|alta de empleado|entrega al cliente|installation|onboarding|client handover)$/u.exec(
      text,
    );
  if (sector) {
    const idx = /incorpora|alta|onboarding/.test(text) ? 2 : /client/.test(text) ? 1 : 0;
    const p = playbooks[idx]!;
    const subject = say(
      [
        "Confirma que el material llegue antes del montaje. Si no llega a tiempo, propón dos opciones con su coste.",
        "Comprueba las aprobaciones y prepara la respuesta antes de contactar al cliente.",
        "Comprueba accesos y equipo e indica qué falta y quién puede resolverlo.",
      ][idx]!,
      p.subject,
    );
    const evidence = say(
      [
        "Entrega confirmada antes del montaje",
        "Entrega aprobada por escrito",
        "Accesos y equipo comprobados",
      ][idx]!,
      p.evidence,
    );
    return {
      text:
        subject +
        "\n" +
        say(
          "¿A quién se lo pido? También puedo vigilar una fuente.",
          "Who should I ask? I can also watch a source.",
        ),
      next: (answer) => {
        if (/vigila|fuente|watch|source/.test(plain(answer)))
          return watch(ctx, say(evidence, p.check), evidence);
        const person = pick(ctx.people, answer, (p) => p.displayName);
        return handoff(ctx, { kind: "request", recipientId: person?.userId ?? "", subject });
      },
    };
  }
  const away =
    /^(?:que pasa si |y si |si |what if )?(.+?) (?:falta|falto|se ausenta|esta de vacaciones|no viene|is away|am away)(?: durante| for)? (\d{1,2}) (?:dias?|days?)$/u.exec(
      text,
    );
  if (away?.[1] && Number(away[2]) > 0) {
    const id = /^(?:yo|i|me)$/.test(away[1])
      ? ctx.viewer
      : pick(ctx.people, away[1], (p) => p.displayName)?.userId;
    if (!id)
      return {
        text: say(
          "Usa el nombre completo para que pueda identificar a la persona.",
          "Please use their full name so I can identify them.",
        ),
      };
    const { active, unanswered } = coverage(ctx.items, id);
    const exposed = exposedWork(ctx.items, id, Date.now() + Number(away[2]) * 86400000);
    const summary = say(
      `De los encargos que puedes ver, ${active} están aceptados y ${unanswered} esperan respuesta. ${exposed.length} vencen antes de la vuelta, incluidos los atrasados.`,
      `Of the requests you can see, ${active} are accepted and ${unanswered} await a reply. ${exposed.length} are due before the return, including overdue work.`,
    );
    return { text: [summary, ...exposed.map((c) => c.subject)].join("\n") };
  }
  const replay =
    /^(?:que (?:habria pasado|pasaria) si (?:me )?avisaras|simula(?: avisos)?|avisame|warn me|replay)(?: con)? (4|12|24|48)\s*(?:h|horas|hours)(?: antes| ahead)?$/u.exec(
      text,
    );
  if (replay) {
    const n = Number(replay[1]);
    const { sample, alerts, late } = reviewWindow(ctx.items, n);
    const summary = say(
      `Entre ${sample} encargos verificados con plazo, ${alerts} seguían activos ${n} horas antes y ${late} se entregaron tarde. Es una simulación basada en lo que puedes ver. ¿Quieres que marque los plazos con ${n} horas de antelación en este dispositivo?`,
      `Of ${sample} verified requests with deadlines, ${alerts} were active ${n} hours before the deadline and ${late} were delivered late. This simulation uses visible history. Should I flag deadlines ${n} hours ahead on this device?`,
    );
    return confirm(say, summary, activate, async () => {
      ctx.setHours(n);
      return {
        text: say(
          `Marcaré los plazos ${n} horas antes en esta portada.`,
          `I’ll flag deadlines ${n} hours ahead on this page.`,
        ),
      };
    });
  }
  return;
}
