import type { CompanyDefinition } from "@ocw/contracts";
import { launch, manage } from "./company-runs";
import { loadDesk, scopeName, simulation, teach } from "./company-teaching";
import { type Context, plain, type Reply } from "./language";

const teachPattern =
  /^(?:aprende|guarda|actualiza|corrige|crea|learn|save|update|create) (?:el flujo (?:de )?|the workflow |workflow )([^:\n]+)(?::\s*(.+))?$/iu;
const usePattern =
  /^(?:inicia|lanza|ejecuta|empieza|start|run) (?:el flujo (?:de )?|the workflow |workflow )(.+?) (?:para|for) (.+)$/iu;
const restorePattern =
  /^(?:restaura|restore) (?:el flujo (?:de )?|the workflow |workflow )(.+?) (?:a la versi[oó]n|to version) (\d+)$/iu;
const simulatePattern =
  /^(simula|mejora|simulate|improve) (?:el flujo (?:de )?|the workflow |workflow )(.+)$/iu;
const reviewPattern =
  /^¿?(c[oó]mo va|revisa|cancela|reanuda|resuelve|cancel|resume|resolve|review) (?:el flujo |the workflow |workflow )(.+?)\??$/iu;
const replacePattern =
  /^(?:reasigna el paso|reassign step) (\d+) (?:del flujo|of workflow) (.+?) (?:a|to) (.+)$/iu;
const setupPattern =
  /^(?:(?:quiero |ayudame a )?(?:configurar|organizar|preparar) (?:mi|la) empresa|configura mi empresa|por donde empiezo con mi empresa|set up my company|help me set up my company)$/;
const examplePattern =
  /^(?:cuando (?:haya|tengamos|se confirme) (?:un |una )?|when we have (?:an? )?)([^,\n]+),\s*((?:pide |p[ií]dele |solicita |ask ).+)$/iu;
const historyPattern =
  /^¿?(?:qu[eé] cambi[oó] en el flujo (?:de )?|historial del flujo (?:de )?|history of (?:the )?workflow )(.+?)\??$/iu;
const listing =
  /^(?:mis flujos|muestrame (?:mis |los )?flujos|que flujos conoces|my workflows|show my workflows)$/;
export function isCompanyCommand(body: string) {
  return (
    setupPattern.test(plain(body)) ||
    listing.test(plain(body)) ||
    [
      historyPattern,
      examplePattern,
      teachPattern,
      usePattern,
      restorePattern,
      simulatePattern,
      reviewPattern,
      replacePattern,
    ].some((re) => re.test(body))
  );
}
export function companyCommand(ctx: Context, body: string) {
  if (isCompanyCommand(body)) return resolve(ctx, body);
  return;
}
async function resolve(ctx: Context, body: string): Promise<Reply> {
  const { say } = ctx;
  const desk = await loadDesk();
  if (setupPattern.test(plain(body))) {
    const scopes = desk.scopes.filter((s) => s.canPublish).map((s) => scopeName(ctx, desk, s.id));
    if (!scopes.length || !ctx.canWrite)
      return {
        text: say(
          "Puedes usar los flujos publicados. Para enseñar uno nuevo necesitas permiso de gestión en el equipo.",
          "You can use published workflows. Teaching a new one requires management permission in the team.",
        ),
      };
    return {
      text:
        say("Puedes publicar en ", "You can publish in ") +
        scopes.join(" · ") +
        say(
          ". Vamos a probar un caso sin enviar nada. ¿Cómo llamas al primer proceso que quieres organizar?",
          ". Let’s try a case without sending anything. What do you call your first process?",
        ),
      next: (name) => teach(ctx, desk, name.trim()),
    };
  }
  const learn = teachPattern.exec(body) ?? examplePattern.exec(body);
  if (learn) return teach(ctx, desk, learn[1]!.trim(), learn[2]);
  const review = reviewPattern.exec(body),
    replace = replacePattern.exec(body);
  if (review || replace) {
    const ref = plain((review ?? replace)![2]!);
    const runs = desk.runs.filter((r) => plain(r.reference) === ref);
    const action = replace
      ? "replace"
      : ((
          {
            cancela: "cancel",
            cancel: "cancel",
            resuelve: "reconcile",
            resolve: "reconcile",
            resume: "resume",
            reanuda: "resume",
          } as Record<string, string>
        )[plain(review![1]!)] ?? "review");
    const open = (i: number) =>
      manage(ctx, runs[i]!, action, replace ? Number(replace[1]) - 1 : undefined, replace?.[3]);
    if (runs.length === 1) return open(0);
    if (runs.length > 1)
      return {
        text:
          say("¿Cuál de estos casos?", "Which case?") +
          "\n" +
          runs.map((r, i) => i + 1 + ". " + r.name + " · " + r.reference + " · " + r.createdAt).join("\n"),
        next: (b) =>
          /^\d+$/.test(b) && runs[Number(b) - 1]
            ? open(Number(b) - 1)
            : { text: say("No he elegido ningún caso.", "No case selected.") },
      };
    return {
      text: say(
        "No encuentro esa referencia entre tus flujos.",
        "I couldn’t find that reference in your workflows.",
      ),
    };
  }
  const label = (d: CompanyDefinition) =>
    d.name + " · " + scopeName(ctx, desk, d.unitId) + " · v" + d.version;
  if (listing.test(plain(body)))
    return {
      text: [
        ...desk.definitions.map(label),
        ...desk.runs.slice(0, 12).map((r) => r.name + " · " + r.reference),
        say(
          "Puedes decir «Simula el flujo de alta» o «¿Cómo va el flujo REF-01?».",
          "Try “Simulate the workflow onboarding” or “Review workflow REF-01”.",
        ),
      ].join("\n"),
    };
  const use = usePattern.exec(body),
    restore = restorePattern.exec(body),
    simulate = simulatePattern.exec(body);
  const history = historyPattern.exec(body);
  const name = plain(history?.[1] ?? use?.[1] ?? restore?.[1] ?? simulate?.[2] ?? "");
  const matches = desk.definitions.filter((d) => plain(d.name) === name);
  const select = (d: CompanyDefinition): Reply => {
    if (history) {
      const editions = d.editions
        .slice(-5)
        .map(
          (steps, i, all) =>
            "v" +
            (d.version - all.length + i + 1) +
            " · " +
            steps
              .map((s) =>
                [
                  s.stage,
                  s.role,
                  s.work,
                  s.hours + " h",
                  s.when === "always"
                    ? say("siempre", "always")
                    : s.when === "internal"
                      ? say("interno", "internal")
                      : say("externo", "external"),
                ].join(" · "),
              )
              .join("\n"),
        )
        .reverse();
      return {
        text: [
          label(d),
          ...editions,
          say(
            "Para recuperar una versión, dime «Restaura el flujo de " +
              d.name +
              " a la versión 1». Revisarás el cambio antes de publicarlo.",
            "To restore an edition, say “Restore workflow " +
              d.name +
              " to version 1”. You can review before publishing.",
          ),
        ].join("\n\n"),
      };
    }
    if (restore) return teach(ctx, desk, d.name, undefined, d, Number(restore[2]));
    if (use) return launch(ctx, d, use[2]!.trim());
    const steps = d.editions.at(-1)!;
    const preview = label(d) + "\n" + simulation(ctx, steps);
    if (!/^(mejora|improve)$/iu.test(simulate?.[1] ?? "")) return { text: preview };
    const own = desk.runs.filter((r) => r.definitionId === d.id && r.definitionVersion === d.version);
    const repeated = steps.find(
      (s) =>
        own.filter((r) =>
          r.steps.some((other) => other.role === s.role && other.work === s.work && other.previous.length),
        ).length >= 2,
    );
    return {
      text:
        preview +
        "\n" +
        (repeated
          ? repeated.role +
            say(
              " necesitó reasignación en varios casos tuyos. Antes de empezar, confirma quién está disponible como suplente.",
              " needed reassignment in several of your cases. Confirm a backup before starting.",
            )
          : say(
              "Aún no hay un patrón de reasignaciones en tus casos de esta versión.",
              "No repeated handoffs in your runs of this version yet.",
            )),
    };
  };
  if (matches.length === 1) return select(matches[0]!);
  const missing = {
    text: say(
      "No encuentro un flujo con ese nombre. Pídeme «mis flujos».",
      "I couldn’t find that workflow. Ask for “my workflows”.",
    ),
  };
  if (!matches.length) return missing;
  return {
    text:
      say("¿Qué versión quieres usar?", "Which one?") +
      "\n" +
      matches.map((d, i) => i + 1 + ". " + label(d)).join("\n"),
    next: (b) => (/^\d+$/.test(b) && matches[Number(b) - 1] ? select(matches[Number(b) - 1]!) : missing),
  };
}
