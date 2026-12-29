import {
  ApprovalDetail,
  ApprovalSummary,
  HrAbsence,
  HrAbsenceList,
  HrAbsencePolicy,
  HrAbsencePolicyList,
  HrAbsencePreview,
  HrAccess,
  HrMyAbsences,
  HrSettings,
} from "@ocw/contracts";
import { api } from "@/lib/api";
import { type Context, confirm, pick, plain, type Reply } from "./language";
import { type Intent, intentFor } from "./model";

type Leave = Extract<Intent, { kind: "vacation" }>;
const root = "/api/v1/hr";
function leaveDates(ctx: Context, dates: { from: string; to: string }) {
  const fmt = new Intl.DateTimeFormat(ctx.say("es-ES", "en-US"), { dateStyle: "long", timeZone: "UTC" });
  const from = new Date(dates.from);
  const to = new Date(dates.to);
  if (dates.from === dates.to) return ctx.say(`el ${fmt.format(from)}`, `on ${fmt.format(from)}`);
  const sameMonth = dates.from.slice(0, 7) === dates.to.slice(0, 7);
  return ctx.say(
    `del ${sameMonth ? from.getUTCDate() : fmt.format(from)} al ${fmt.format(to)}`,
    `from ${fmt.format(from)} to ${fmt.format(to)}`,
  );
}
const apply =
  /^(?:si|yes|si,? (?:aplica(?:lo)?|confirmo)|aplica(?:lo| el cambio)?|confirmo(?: el cambio)?|apply(?: it)?|confirm(?: the change)?|yes,? apply it)$/;
export async function leave(ctx: Context, draft: Leave): Promise<Reply> {
  const { say } = ctx;
  const access = await api.get(`${root}/access`, { schema: HrAccess });
  if (!access.setUp) {
    if (!access.manager)
      return {
        text: say("RR. HH. todavía no ha activado las vacaciones.", "HR hasn’t enabled time off yet."),
      };
    return confirm(
      say,
      say(
        "Primero hay que activar RR. HH. para toda la empresa con la configuración inicial y su agente. Esto todavía no cambia los días de vacaciones. ¿Lo activo?",
        "First I need to enable HR for the workspace with its agent and default settings. The allowance stays unchanged. Should I enable HR?",
      ),
      /^(?:si|yes|activa(?:lo| rr\.? hh\.?)?|si,? activalo|enable hr|yes,? enable it)$/,
      async () => {
        await api.post(`${root}/setup`, { body: {}, schema: HrSettings });
        ctx.refreshHr();
        return leave(ctx, draft);
      },
    );
  }
  if (draft.days) {
    if (!access.manager)
      return {
        text: say(
          "Solo un responsable de RR. HH. puede modificar los días de vacaciones.",
          "Only HR managers can change the allowance.",
        ),
      };
    const policies = (await api.get(`${root}/absence-policies`, { schema: HrAbsencePolicyList })).filter(
      (p) => p.typeKey === "vacation",
    );
    const expected = policies.find((p) => !p.groupId) ?? null;
    const count = policies.filter((p) => p.groupId).length;
    const previous = expected?.daysPerYearHalves;
    const days = draft.days;
    if (previous === days * 2)
      return {
        text: say(
          `La empresa ya tiene ${days} días de vacaciones al año.`,
          `The workspace already has ${days} days per year.`,
        ),
      };
    const from =
      previous == null
        ? say("La empresa aún no tiene un saldo anual definido.", "No annual allowance has been set.")
        : say(
            `El saldo anual actual es de ${previous / 2} días.`,
            `The current allowance is ${previous / 2} days.`,
          );
    const overrides = count
      ? say(` Mantendré las excepciones de grupo (${count}).`, ` I’ll keep the group overrides (${count}).`)
      : "";
    const proposal = say(
      `${from} Propongo ${days} días anuales para toda la empresa. El cambio se aplica de inmediato a quienes usan la política general.${overrides} Se mantienen el inicio del año y el método de devengo. ¿Aplico el cambio?`,
      `${from} I propose ${days} days per year for the workspace. Balances update immediately.${overrides} The year start and accrual method stay the same. Should I apply the change?`,
    );
    return confirm(
      say,
      proposal,
      apply,
      async () => {
        const saved = await api.patch(`${root}/vacation-allowance`, {
          body: { expected, daysPerYearHalves: days * 2 },
          schema: HrAbsencePolicy,
        });
        ctx.refreshHr();
        if (saved.daysPerYearHalves !== days * 2)
          return {
            text: say(
              "El saldo ha cambiado. Volvamos a revisarlo.",
              "The allowance changed. Let’s review it again.",
            ),
          };
        return {
          text: say(
            `RR. HH. ha guardado ${saved.daysPerYearHalves / 2} días anuales. Las excepciones siguen igual.`,
            `HR saved ${saved.daysPerYearHalves / 2} days per year. The overrides are unchanged.`,
          ),
        };
      },
      (body) => {
        const n = Number(plain(body).match(/^(?:(?:mejor|make it|pon) )?(\d{1,3})(?: dias| days)?$/)?.[1]);
        if (n > 0 && n <= 365) return leave(ctx, { kind: "vacation", days: n });
        return;
      },
    );
  }
  if (!access.hasRecord)
    return {
      text: say(
        "RR. HH. tiene que vincular tu ficha antes de poder consultar el saldo.",
        "HR needs to link your employee record first.",
      ),
    };
  if (!draft.dates) {
    const mine = await api.get(`${root}/absences/mine`, { schema: HrMyAbsences });
    const b = mine.balances.find((v) => v.typeKey === "vacation");
    return {
      text: b?.set
        ? say(
            `Te quedan ${b.remainingHalves / 2} días en ${mine.year}. Si se aprueban tus solicitudes pendientes, te quedarán ${b.afterRequestedHalves / 2}.`,
            `You have ${b.remainingHalves / 2} days left in ${mine.year}, or ${b.afterRequestedHalves / 2} if pending requests are approved.`,
          )
        : say("RR. HH. todavía no ha definido tu saldo de vacaciones.", "HR hasn’t set your allowance yet."),
    };
  }
  const data = { typeKey: "vacation", ...draft.dates, halfStart: false, halfEnd: false, note: "" };
  const preview = () => api.post(`${root}/absences/preview`, { body: data, schema: HrAbsencePreview });
  const p = await preview();
  const range = leaveDates(ctx, data);
  const span = range.charAt(0).toUpperCase() + range.slice(1);
  const changeDates = (body: string) => {
    const edit = intentFor(body.replace(/^(?:mejor )?del /iu, "Quiero vacaciones del "), []);
    if (edit?.kind === "vacation" && edit.dates) return leave(ctx, edit);
    return;
  };
  if (p.overlaps.length || p.workingHalves <= 0)
    return {
      text: say(
        `${span}. Hay un solapamiento o no hay días laborables. Dime otras fechas.`,
        `${span}. This overlaps existing leave or has no working days. Give me different dates.`,
      ),
      next: (body) =>
        changeDates(body) ?? {
          text: say("He dejado la solicitud sin enviar.", "The request hasn’t been sent."),
        },
    };
  const after = p.after?.set
    ? say(
        `Te quedarían ${p.after.remainingHalves / 2} días.`,
        `You would have ${p.after.remainingHalves / 2} days left.`,
      )
    : say("Aún no hay saldo definido.", "Your balance is not set yet.");
  return confirm(
    say,
    say(
      `${span} gastarías ${p.workingHalves / 2} ${p.workingHalves === 2 ? "día laborable" : "días laborables"}. ${after} ¿Envío la solicitud a RR. HH. para que la apruebe?`,
      `Time off ${range} uses ${p.workingHalves / 2} ${p.workingHalves === 2 ? "working day" : "working days"}. ${after} Should I send the request to HR for approval?`,
    ),
    /^(?:si|si,? enviala|envia(?:la|lo)?|solicitalas|yes|confirmo|send(?: it)?|submit it)$/,
    async () => {
      const latest = await preview();
      if (JSON.stringify(latest) !== JSON.stringify(p)) return leave(ctx, draft);
      const saved = await api.post(`${root}/absences`, { body: data, schema: HrAbsence });
      ctx.refreshHr();
      return {
        text: say(
          `He solicitado vacaciones ${leaveDates(ctx, saved)}. Falta la aprobación de RR. HH.`,
          `Requested time off ${leaveDates(ctx, saved)}. HR approval is pending.`,
        ),
      };
    },
    changeDates,
  );
}

export async function reviews(ctx: Context): Promise<Reply> {
  const { say } = ctx;
  const rows = (await api.get(`${root}/absences?status=requested`, { schema: HrAbsenceList })).filter(
    (r) => r.typeKey === "vacation",
  );
  if (!rows.length)
    return { text: say("No hay vacaciones pendientes de revisión.", "No vacation requests need review.") };
  const label = (r: (typeof rows)[number]) => `${r.displayName} · ${leaveDates(ctx, r)}`;
  const choose = async (r: (typeof rows)[number]): Promise<Reply> => {
    if (!r.approvalId)
      return {
        text: say("Todavía se está preparando la aprobación.", "The approval is still being prepared."),
      };
    const a = await api.get(`/api/v1/approvals/${r.approvalId}`, { schema: ApprovalDetail });
    if (a.status !== "pending" || !a.viewerCan.includes("decide") || a.kind !== "hr.absence_decide")
      return {
        text: say("Esta solicitud no está disponible para tu aprobación.", "You can’t decide this request."),
      };
    const display =
      label(r) +
      say(
        `\n${r.workingHalves / 2} días laborables. ${r.teamOverlap.length ? `Hay ${r.teamOverlap.length} ausencias que coinciden con estas fechas.` : "No coincide con otras ausencias del equipo."} ¿La apruebas o la rechazas?`,
        `\n${r.workingHalves / 2} working days. Team overlaps found, ${r.teamOverlap.length}. Approve or reject?`,
      );
    return {
      text: display,
      next: (body) => {
        const outcome = /^(?:apruebo|aprueba|apruebala|approve|approve it)$/.test(plain(body))
          ? "approved"
          : /^(?:rechazo|rechaza|rechazala|deny|reject)$/.test(plain(body))
            ? "denied"
            : null;
        if (!outcome) return { text: say("La dejo pendiente.", "I’ll leave it pending.") };
        const verb = outcome === "approved" ? say("Aprobar", "Approve") : say("Rechazar", "Reject");
        return confirm(
          say,
          `${verb} · ${label(r)}. ${say("¿Confirmas?", "Do you confirm?")}`,
          /^(?:si|yes|confirmo|confirm|si,? confirmo|yes,? confirm)$/,
          async () => {
            const receipt = await api.post(`/api/v1/approvals/${a.id}/decision`, {
              body: { outcome, actionHash: a.actionHash },
              schema: ApprovalSummary,
            });
            ctx.refreshHr();
            return {
              text: say(
                `Decisión registrada para ${r.displayName}. Estado de la aprobación en Tandem · ${receipt.status}.`,
                `Decision recorded for ${r.displayName}. Tandem approval status · ${receipt.status}.`,
              ),
            };
          },
        );
      },
    };
  };
  if (rows.length === 1) return choose(rows[0]!);
  return {
    text:
      rows.map((r, i) => `${i + 1}. ${label(r)}`).join("\n") +
      "\n" +
      say("¿Cuál quieres revisar?", "Which one should I open?"),
    next: (answer) => {
      const match = pick(rows, answer, label);
      return match
        ? choose(match)
        : {
            text: say(
              "No he podido identificar una única solicitud.",
              "I couldn’t identify a single request.",
            ),
          };
    },
  };
}
