import {
  CreateRecordTemplateRequest,
  hasChatSecret,
  PRODUCT_NAME,
  RecordTemplate,
  RecordTemplateList,
  UpdateRecordTemplateRequest,
} from "@ocw/contracts";
import { api } from "@/lib/api";
import { type Context, confirm, pick, plain, type Reply } from "./language";
import { handoff } from "./people";

const path = "/api/v1/record-templates";
const prefix = `${PRODUCT_NAME} · `;
/** Procedures saved before the product was called Tandem (ADR-0165) keep their stored name and are still found. */
const FORMER_PREFIX = "OCW · ";
const prefixOf = (name: string) => [prefix, FORMER_PREFIX].find((known) => name.startsWith(known));
const library = () => api.get(path, { schema: RecordTemplateList });
const visible = (data: RecordTemplateList) =>
  data.templates.filter((r) => r.unitId === null && prefixOf(r.name) !== undefined);
const title = (r: RecordTemplate) => r.name.slice(prefixOf(r.name)?.length ?? 0);
const same = (data: RecordTemplateList, name: string) =>
  visible(data).filter((r) => plain(title(r)) === plain(name));

export function procedureCommand(ctx: Context, body: string): Promise<Reply> | undefined {
  const teach =
    /^(?:aprende|guarda|actualiza|corrige|learn|save|update) (?:el proceso (?:de )?|the process )([^:\n]+)(?::\s*(.+))?$/iu.exec(
      body,
    );
  if (teach?.[1]) return teachProcess(ctx, teach[1].trim(), teach[2]?.trim());
  const use = /^(?:usa|aplica|inicia|use|start) (?:el proceso (?:de )?|the process )(.+)$/iu.exec(body);
  if (use?.[1]) return runProcess(ctx, use[1]);
  if (
    /^(?:mis procesos|que procesos conoces|muestrame los procesos|list processes|show my processes)$/.test(
      plain(body),
    )
  )
    return runProcess(ctx);
  return;
}
const stale = (ctx: Context) => ({
  text: ctx.say(
    "El proceso ha cambiado. Vuelve a revisarlo antes de continuar.",
    "The process changed. Review it again before continuing.",
  ),
});

async function teachProcess(ctx: Context, name: string, description?: string): Promise<Reply> {
  const { say } = ctx;
  const data = await library();
  if (!data.canManage)
    return {
      text: say(
        "Necesitas permiso para publicar procesos en toda la empresa.",
        "You need permission to publish workspace procedures.",
      ),
    };
  const rows = same(data, name);
  if (rows.length > 1)
    return {
      text: say(
        "Hay varios procesos con ese nombre. Usa uno distinto.",
        "Several procedures have this name. Choose another name.",
      ),
    };
  if (!description)
    return {
      text: say(
        "¿Qué debe hacer la persona y qué debe entregar para comprobarlo?",
        "What should the person do and what should they return as evidence?",
      ),
      next: (answer) => teachProcess(ctx, name, answer),
    };
  const proposed = CreateRecordTemplateRequest.safeParse({ name: prefix + name, description, unitId: null });
  if (!proposed.success || !name || hasChatSecret(`${name} ${description}`))
    return {
      text: say(
        "Usa un nombre corto y hasta 500 caracteres, sin credenciales.",
        "Use a short name and up to 500 characters without credentials.",
      ),
    };
  const prior = rows[0];
  if (prior?.description === description)
    return {
      text: say(
        "La versión publicada ya tiene estos pasos.",
        "The published version already uses these steps.",
      ),
    };
  const summary = prior
    ? say(
        `Sustituiría la versión ${prior.version} de «${name}». Ahora dice «${prior.description}».`,
        `This would replace version ${prior.version} of “${name}”. It currently reads “${prior.description}”.`,
      )
    : say(`Crearé el proceso «${name}».`, `I’ll create the procedure “${name}”.`);
  return confirm(
    say,
    `${summary}\n${say("Toda la empresa podrá verlo. Comprueba que no incluya datos privados.", "Everyone in this workspace will be able to see it. Check for private details.")}\n\n${description}\n\n${say("¿Lo publico? No se asignará trabajo.", "Publish it? No work will be assigned.")}`,
    /^(?:si|publica(?:lo|la)?|confirmo|yes|publish(?: it)?|confirm)$/,
    async () => {
      const current = await library();
      const latest = same(current, name);
      if (
        !current.canManage ||
        latest.length !== rows.length ||
        latest[0]?.id !== prior?.id ||
        latest[0]?.version !== prior?.version
      )
        return stale(ctx);
      const saved = prior
        ? await api.patch(`${path}/${prior.id}`, {
            body: UpdateRecordTemplateRequest.parse({ description, expectedVersion: prior.version }),
            schema: RecordTemplate,
          })
        : await api.post(path, { body: proposed.data, schema: RecordTemplate });
      ctx.refreshTemplates?.();
      return {
        text: say(
          `Proceso publicado para toda la empresa. Versión ${saved.version}.`,
          `Published to the workspace. Version ${saved.version}.`,
        ),
      };
    },
    (body) => teachProcess(ctx, name, body.replace(/^(?:mejor|instead)[,: ]+/iu, "")),
  );
}

async function runProcess(ctx: Context, name?: string): Promise<Reply> {
  const { say } = ctx;
  const data = await library();
  const list = name ? same(data, name) : visible(data);
  if (!list.length)
    return {
      text: say(
        "No encuentro ese proceso publicado. Puedes enseñármelo describiendo los pasos.",
        "I can’t find that published process. You can teach it to me by describing the steps.",
      ),
    };
  if (list.length > 1 || !name)
    return {
      text: `${list.map((r, i) => `${String(i + 1)}. ${title(r)}`).join("\n")}\n${say("¿Cuál quieres preparar?", "Which should I prepare?")}`,
      next: (reply) => {
        const match = pick(list, reply, title);
        return match && same(data, title(match)).length === 1
          ? runProcess(ctx, title(match))
          : { text: say("Necesito un nombre único.", "I need a unique name.") };
      },
    };
  const row = list[0]!;
  if (!row.description || hasChatSecret(row.description))
    return {
      text: say(
        "Esta plantilla necesita una revisión antes de usarse.",
        "Review the template before using it.",
      ),
    };
  return {
    text: `${title(row)} · v${row.version}\n\n${row.description}\n\n${say("¿A quién se lo pido?", "Who should I ask?")}`,
    next: (reply) => {
      const person = pick(ctx.people, reply, (p) => p.displayName);
      return handoff(
        {
          ...ctx,
          checkProcedure: async () => {
            const latest = same(await library(), name);
            return latest.length === 1 && latest[0]?.id === row.id && latest[0].version === row.version
              ? undefined
              : stale(ctx);
          },
        },
        { kind: "request", recipientId: person?.userId ?? "", subject: row.description },
      );
    },
  };
}
