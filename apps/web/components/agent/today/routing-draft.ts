import { type CoordinationContent, RoutingDraft } from "@ocw/contracts";
import { api } from "@/lib/api";
import { type Context, confirm, type Reply } from "./language";

const path = "/api/v1/coordination/draft";
export const discardWords =
  /^(?:(?:borra|elimina|descarta) (?:mi |el )?borrador|(?:delete|discard) (?:my |the )?draft)$/;
export const readDraft = () => api.get(path, { schema: RoutingDraft });
const write = (version: number, payload: CoordinationContent | null) =>
  api.post(path, { body: { version, payload }, schema: RoutingDraft });

export async function saveDraft(ctx: Context, payload: CoordinationContent): Promise<Reply> {
  const { say } = ctx;
  const save = async (version: number) => {
    await write(version, payload);
    return {
      text: say(
        "Guardado en privado. Durante 24 horas puedes decir «recupera mi borrador» en cualquier dispositivo. No se ha enviado.",
        "Saved privately. Say “resume my draft” on any device within 24 hours. Nothing has been sent.",
      ),
    };
  };
  if (ctx.draftVersion) return save(ctx.draftVersion);
  const slot = await readDraft();
  if (!slot.payload) return save(slot.version);
  return confirm(
    say,
    say(
      "Ya tienes un borrador privado. ¿Quieres reemplazarlo?",
      "You already have a private draft. Replace it?",
    ),
    /^(?:si|reemplazalo|sustituyelo|yes|replace it)$/,
    () => save(slot.version),
  );
}

export function discardDraft({ say }: Context, version: number): Reply {
  return confirm(
    say,
    say("¿Borro tu borrador privado en todos tus dispositivos?", "Delete your private draft on all devices?"),
    /^(?:si|borralo|eliminalo|yes|delete it)$/,
    async () => {
      await write(version, null);
      return { text: say("Borrador eliminado. No se ha enviado.", "Draft deleted. Nothing has been sent.") };
    },
  );
}
