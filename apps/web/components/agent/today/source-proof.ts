import {
  type CoordinationCase,
  FollowUpSources,
  type SourceOption,
  SourceProof,
  type SourceProofCommand,
} from "@ocw/contracts";
import { api } from "@/lib/api";
import { type Context, confirm, pick, plain, type Reply, type Say } from "./language";

const read =
  /^(?:(?:comprueba|consulta|revisa|verifica|muestra(?:me)?|que dice|que indica|ha cambiado) (?:la |esta )?(?:fuente|evidencia|prueba)|(?:check|review|show me|what does) (?:the |this )?(?:source|evidence)(?: say)?)$/;
const detach =
  /^(?:(?:desvincula|retira|quita|olvida) (?:la |esta )?(?:fuente|evidencia)|(?:remove|unlink|forget) (?:the |this )?source)$/;
const refresh =
  /^(?:(?:actualiza|vuelve a vincular) (?:la |esta )?fuente|(?:refresh|update|relink) (?:the |this )?source)$/;
const choose =
  /^(?:(?:vincula|enlaza|asocia|usa|conecta) (?:la |una |el )?|(?:link|use|connect) (?:the |a )?)(fuente|tarjeta|correo|webhook|card|source|mail)(?: (.+))?$/;
const list =
  /^(?:que fuentes (?:hay|tengo|puedo usar)|(?:muestrame|dime) (?:las |mis )?fuentes|(?:show|list)(?: me)?(?: the| my)? sources|what sources are available)$/;
export function isSourceProofCommand(body: string) {
  const text = plain(body);
  return [read, detach, refresh, choose, list].some((pattern) => pattern.test(text));
}
const route = (c: CoordinationCase) => `/api/v1/coordination/${c.id}/source-proof`;
const post = (c: CoordinationCase, body: SourceProofCommand) =>
  api.post(route(c), { body, schema: SourceProof });
function describe(say: Say, p: SourceProof): string {
  if (p.status === "unbound")
    return say(
      "Este encargo aún no tiene una fuente privada. Pregúntame qué fuentes hay.",
      "This request has no private source yet. Ask me to list sources.",
    );
  if (!("source" in p))
    return say(
      "He perdido el acceso o la fuente ya no está disponible. No puedo confirmar el dato. Puedes desvincular la fuente.",
      "Access was lost or the source is unavailable. I can’t confirm the fact. You can unlink the source.",
    );
  if (p.status === "changed")
    return say(
      "Ha cambiado la fuente o el encargo. La comprobación anterior ya no sirve. Dime «actualiza la fuente» para revisar la nueva versión.",
      "The source or request changed. The previous check is stale. Say “refresh the source” to review its current version.",
    );
  const seen = p.status === "observed";
  const fact =
    p.source.kind === "board"
      ? seen
        ? say("La tarjeta figura como terminada.", "The card is marked done.")
        : say("La tarjeta sigue abierta.", "The card is still open.")
      : seen
        ? say(
            "Hay un evento verificado. Solo consta la recepción.",
            "A verified event was received. This confirms receipt only.",
          )
        : say("No consta ningún evento verificado.", "There’s no verified event yet.");
  return `«${p.source.label}» · ${fact} ${say("La aprobación sigue siendo humana.", "Sign-off stays with a person.")}`;
}
const yes = /^(?:si|yes|confirmo|confirm|adelante|hazlo|go ahead)$/;
async function check(ctx: Context, c: CoordinationCase, text: string): Promise<Reply> {
  const { say } = ctx;
  const proof = await api.get(route(c), { schema: SourceProof });
  if (proof.caseVersion !== c.version)
    return {
      related: c,
      text: say(
        "El encargo ha cambiado. Pídeme los detalles actualizados antes de revisar la fuente.",
        "This request changed. Ask for its latest details before checking the source.",
      ),
    };
  if (refresh.test(text) && proof.status === "changed" && ctx.agentId && ctx.canWrite)
    return preview(ctx, c, ctx.agentId, proof.source, proof.version);
  if (!detach.test(text) || proof.status === "unbound") return { related: c, text: describe(say, proof) };
  return {
    related: c,
    ...confirm(
      say,
      say(
        `¿Desvinculo tu fuente privada de «${c.subject}»? El original y las decisiones se conservan.`,
        `Unlink your private source from “${c.subject}”? The original and decisions will stay intact.`,
      ),
      yes,
      async () => {
        await post(c, { action: "withdraw", version: proof.version, caseVersion: c.version });
        return {
          related: c,
          text: say(
            "Fuente desvinculada. El encargo sigue igual.",
            "Source unlinked. The request is unchanged.",
          ),
        };
      },
    ),
  };
}
async function preview(
  ctx: Context,
  c: CoordinationCase,
  agentId: string,
  { kind, id }: SourceOption,
  expectedVersion?: number,
): Promise<Reply> {
  const { say } = ctx;
  const selection = { agentId, source: { kind, id }, caseVersion: c.version };
  const current = await post(c, { action: "preview", ...selection });
  if (expectedVersion !== undefined && current.version !== expectedVersion)
    return {
      related: c,
      text: say(
        "El vínculo ha cambiado. Vuelve a comprobar la fuente.",
        "Your link changed. Check the source again.",
      ),
    };
  if (!("source" in current) || current.status === "changed")
    return { related: c, text: describe(say, current) };
  const question = say(
    `¿Uso esta fuente solo para ti en «${c.subject}»? Sustituirá el vínculo anterior si lo hay. No compartiré el dato.`,
    `Use this source privately for “${c.subject}”? It will replace any previous link. I won’t share the fact.`,
  );
  return {
    related: c,
    ...confirm(say, `${describe(say, current)}\n${question}`, yes, async () => {
      const saved = await post(c, {
        action: "bind",
        ...selection,
        version: current.version,
        sourceVersion: current.sourceVersion,
        matched: current.status === "observed",
      });
      return {
        related: c,
        text: `${describe(say, saved)}\n${say("La he vinculado. Dime «comprueba la fuente» para volver a consultarla.", "Source linked. Say “check the source” for a fresh reading.")}`,
      };
    }),
  };
}
async function sources(
  ctx: Context,
  c: CoordinationCase,
  agentId: string,
  kind: string | undefined,
  label: string | undefined,
  cursor?: string,
): Promise<Reply> {
  const { say } = ctx;
  const page = await api.get(
    `/api/v1/background/${agentId}/sources?limit=10${cursor ? `&cursor=${cursor}` : ""}`,
    { schema: FollowUpSources },
  );
  const options = page.items.filter((s) => !kind || s.kind === kind);
  const chosen = label && options.filter((o) => plain(o.label) === label);
  if (chosen && chosen.length === 1 && chosen[0]) return preview(ctx, c, agentId, chosen[0]);
  const more = page.nextCursor;
  if (!options.length && !more)
    return {
      related: c,
      text: say(
        "No encuentro fuentes disponibles de ese tipo.",
        "I found no available sources of that type.",
      ),
    };
  const lines = options.map(
    (s, i) =>
      `${i + 1}. ${s.label} · ${s.kind === "board" ? say("tarjeta", "card") : s.kind === "mail" ? say("correo", "mail") : "webhook"}`,
  );
  const prompt = say(
    "¿Qué fuente quieres revisar? Dime el nombre o el número.",
    "Which source should I check? Give me its name or number.",
  );
  if (more) lines.push(say("Dime «más» para ver la siguiente página.", "Say “more” for the next page."));
  return {
    related: c,
    text: [prompt, ...lines].join("\n"),
    next: async (value) => {
      if (more && /^(?:mas|more)$/.test(plain(value))) return sources(ctx, c, agentId, kind, label, more);
      const option = pick(options, value, (o) => o.label);
      if (!option)
        return {
          related: c,
          text: say(
            "No identifico una única fuente. Pídeme la lista de nuevo.",
            "I can’t identify a single source. Ask for the list again.",
          ),
        };
      return preview(ctx, c, agentId, option);
    },
  };
}
export function sourceProofCommand(
  ctx: Context,
  body: string,
  focus: Reply["related"],
): Reply | Promise<Reply> | undefined {
  if (!isSourceProofCommand(body)) return;
  const { say, agentId } = ctx;
  if (focus?.kind !== "request")
    return {
      text: say(
        "Abre primero un encargo. Por ejemplo, dime «revisa lo de Nacho».",
        "Open a request first. For example, say “review the request from Nacho”.",
      ),
    };
  const s = plain(body);
  if (read.test(s) || detach.test(s) || refresh.test(s)) return check(ctx, focus, s);
  if (!agentId || !ctx.canWrite)
    return {
      related: focus,
      text: say(
        "Para vincular una fuente necesitas un agente personal activo y permiso de escritura.",
        "You need an active personal agent and write access to link a source.",
      ),
    };
  const match = s.match(choose);
  const type = match?.[1] ?? "";
  const kind = ["tarjeta", "card"].includes(type)
    ? "board"
    : ["correo", "mail"].includes(type)
      ? "mail"
      : type === "webhook"
        ? "webhook"
        : undefined;
  return sources(ctx, focus, agentId, kind, match?.[2]);
}
