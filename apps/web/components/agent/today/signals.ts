import type { SearchOverview } from "@ocw/contracts";
import { hitPath } from "@/lib/search-model";
import { type Context, confirm, plain, type Reply, type Say, spokenDay } from "./language";

export type Signal = { label: string; excerpt: string; href: string; risk: boolean; at: number };
export function findSignals(data: SearchOverview, now: number) {
  const signals = new Map<string, Signal>();
  const add = (label: string, excerpt: string, href: string | null, createdAt: string) => {
    const at = Date.parse(createdAt);
    if (!href || !Number.isFinite(at) || at < now - 30 * 86400000 || at > now + 60000) return;
    const clean = excerpt
      .replace(/[\uE000\uE001\p{Cf}]/gu, "")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, 210);
    const risk =
      /\b(?:retras\w*|cancelad\w*|pendiente|no llega|falta|bloquead\w*|pospuest\w*|delayed|late|blocked|missing|postponed|cancelled|canceled|overdue)\b/u.test(
        plain(clean),
      );
    signals.set(href, { label, excerpt: clean, href, risk, at });
  };
  for (const hit of data.messages)
    if (hit.conversation.kind === "channel")
      add(hit.conversation.label, hit.snippet, hitPath({ kind: "message", hit }), hit.createdAt);
  for (const hit of data.cards ?? [])
    add(hit.boardName, `${hit.title} · ${hit.snippet}`, hitPath({ kind: "card", hit }), hit.createdAt);
  for (const hit of data.files ?? [])
    if (hit.conversation?.kind === "channel")
      add(hit.name, hit.snippet ?? hit.name, hitPath({ kind: "file", hit }), hit.createdAt);
  return [...signals.values()].sort((a, b) => Number(b.risk) - Number(a.risk) || b.at - a.at).slice(0, 3);
}

export type Assistance = {
  watch: (topic: string | null) => void;
  prepare: (enabled: boolean) => Promise<void> | void;
};
export function assistanceCommand(ctx: Context, body: string): Reply | Promise<Reply> | undefined {
  const { say, assistance } = ctx;
  if (!assistance) return;
  if (
    /^(?:prepara mis encargos con ia|prepare incoming requests with ai)$/.test(plain(body)) &&
    ctx.enableAgentBriefs &&
    ctx.canWrite &&
    ctx.agentId
  )
    return approveBriefs(ctx, ctx.enableAgentBriefs);
  const input = plain(body);
  if (/^(?:deja de vigilar|para la vigilancia|stop watching)$/.test(input)) {
    assistance.watch(null);
    return {
      text: say(
        "He dejado de consultar esas fuentes en esta página.",
        "I’ve stopped checking those sources on this page.",
      ),
    };
  }
  if (/^(?:deja de preparar(?: mis encargos)?|para la preparacion|stop preparing)$/.test(input)) {
    return Promise.resolve(assistance.prepare(false)).then(() => ({
      text: say(
        "He detenido la preparación y retirado los borradores automáticos. Tus chats siguen intactos.",
        "I stopped preparation and cleared the automatic drafts. Your chats are unchanged.",
      ),
    }));
  }
  if (
    /^(?:prepara(?:me)? (?:automaticamente )?(?:los |mis )?(?:proximos |nuevos )?encargos(?: automaticamente)?|prepare incoming requests)$/.test(
      input,
    )
  ) {
    if (!ctx.agentId || !ctx.canWrite)
      return {
        text: say(
          "Necesito un agente personal activo y permiso para escribir.",
          "You need an active personal agent and permission to post.",
        ),
      };
    return confirm(
      say,
      say(
        "Durante 30 minutos prepararé hasta tres peticiones nuevas, incluso si cierras Tandem. Compararé los plazos con tus compromisos recientes y te dejaré sugerencias privadas. Sin gastar cuota de IA, enviar mensajes ni aceptar trabajo. ¿Lo activo?",
        "For 30 minutes I’ll prepare up to three new requests even when Tandem is closed. I’ll compare deadlines with your recent commitments and leave private suggestions. No AI usage, messages or commitments. Enable it?",
      ),
      /^(?:si|yes|activalo|adelante|enable it)$/,
      async () => {
        await assistance.prepare(true);
        return {
          text: say(
            "Preparación activa. Puedes decirme «deja de preparar» en cualquier momento.",
            "Preparation is on. Say “stop preparing” at any time.",
          ),
        };
      },
    );
  }
  const watch =
    /^(?:vigila en mis fuentes|busca riesgos en|busca riesgos sobre|watch my sources for|look for risks in)\s+(.+)$/iu
      .exec(body)?.[1]
      ?.trim();
  if (!watch) return;
  if (watch.length > 80 || watch.length < 3)
    return { text: say("Usa un tema de 3 a 80 caracteres.", "Use a topic of 3 to 80 characters.") };
  return confirm(
    say,
    say(
      `Buscaré «${watch}» cada minuto en mensajes de canales, tarjetas y archivos que puedas consultar mientras esta portada esté abierta. Solo tú verás los indicios de los últimos 30 días. ¿Empiezo?`,
      `While this page stays open, I’ll check accessible channel messages, cards and files for “${watch}” every minute. Only you will see matches from the last 30 days. Start?`,
    ),
    /^(?:si|yes|empieza|adelante|hazlo|start)$/,
    async () => {
      assistance.watch(watch);
      return {
        text: say(
          "Consultando las fuentes. Puedes decir «deja de vigilar».",
          "Checking sources. Say “stop watching” to stop.",
        ),
      };
    },
  );
}

/** A suggestion never overrides the dates stated by the participants. Compare only explicit pairs. */
export function scheduleRisk(subject: string, say: Say) {
  const text = plain(subject);
  const days = [
    "lunes",
    "martes",
    "miercoles",
    "jueves",
    "viernes",
    "sabado",
    "domingo",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
  ];
  const facts = [
    ...text.matchAll(
      /\b(entrega|llega|llegada|delivery|arrives|montaje|instalacion|installation)\b(?:\s+(?:prevista|previsto|del|de|el|la|es|este|is|on|para|for|the)){0,5}\s+(\d{4}-\d\d-\d\d|lunes|martes|miercoles|jueves|viernes|sabado|domingo|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gu,
    ),
  ];
  if (facts.length !== 2) return null;
  const incoming = facts.find((m) => /^(entrega|llega|llegada|delivery|arrives)$/.test(m[1] ?? ""))?.[2];
  const work = facts.find((m) => /^(montaje|instalacion|installation)$/.test(m[1] ?? ""))?.[2];
  if (!incoming || !work) return null;
  const week = days.includes(incoming) && days.includes(work);
  if (
    week
      ? days.indexOf(incoming) % 7 <= days.indexOf(work) % 7
      : !spokenDay(incoming) || !spokenDay(work) || incoming <= work
  )
    return null;
  const display = (v: string) => v.replace("miercoles", "miércoles").replace("sabado", "sábado");
  const lead = week ? say("Si es la misma semana, ", "If these are in the same week, ") : "";
  return (
    lead +
    say(
      `el montaje (${display(work)}) cae antes de la entrega (${display(incoming)}). Confirma si pueden adelantar el material o mover el montaje.`,
      `installation (${work}) precedes delivery (${incoming}). Check whether to expedite delivery or move installation.`,
    )
  );
}

export function approveBriefs(ctx: Context, enable: () => Promise<boolean>): Reply {
  const { say } = ctx;
  return confirm(
    say,
    say(
      "¿Autorizas a tu agente a leer y preparar en privado hasta tres peticiones pendientes o nuevas de esta ventana de 30 minutos? Mientras tengas el agente abierto en esta pestaña, usará tu modelo y puede consumir cuota. No enviará mensajes ni aceptará trabajo.",
      "Allow your agent to privately read and prepare up to three pending or new requests in this 30-minute window? While the agent is open in this tab, it will use your model and may consume quota. It won’t send messages or accept work.",
    ),
    /^(?:si|yes|activalo|adelante|enable it|confirmo|confirm)$/,
    async () => ({
      text: (await enable())
        ? say(
            "Preparación con IA activa. Puedes decir «deja de preparar» cuando quieras.",
            "AI preparation enabled. Say “stop preparing” at any time.",
          )
        : say(
            "No se pudo activar. Comprueba los permisos o detén la preparación anterior.",
            "Could not enable preparation. Check permissions or stop your previous preparation window.",
          ),
    }),
  );
}
