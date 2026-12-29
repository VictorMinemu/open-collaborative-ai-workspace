import { describe, expect, it } from "vitest";
import { CoordinationCreate, CoordinationDecision, coordinationActions } from "./coordination";
import {
  asksSomething,
  choosesLevel,
  effectiveTrust,
  inSpanish,
  isTheirAnswer,
  namesPerson,
  ownWords,
  PersonRequestDecision,
  saysForWhom,
  saysNo,
  TeammateToolInput,
  tellsToAnswer,
  tellsToDo,
  theirMessage,
  trustStatement,
} from "./person-requests";

const ID = "018f0000-0000-7000-8000-000000000001";

const HERE = { name: "Nacho Pérez", here: true, others: ["Rosa Gil"] };
const ELSEWHERE = { name: "Nacho Pérez", here: false, others: ["Rosa Gil"] };

describe("trust between two people (ADR-0151)", () => {
  it("defaults to asking and never exceeds the organization's maximum", () => {
    expect(effectiveTrust(null, "always")).toBe("ask");
    expect(effectiveTrust("always", "always")).toBe("always");
    expect(effectiveTrust("always", "ask")).toBe("ask");
    expect(effectiveTrust("notify", "always")).toBe("notify");
    expect(effectiveTrust("always", "off")).toBe("off");
  });

  it.each([
    "todo lo que me pida Nacho, adelante",
    "Oye, todo lo que me pide Nacho, adelante",
    "de ahora en adelante haz siempre lo que te pida nacho",
    "confía en Nacho",
    "lo que pida Nacho hazlo sin preguntarme",
    "no me preguntes, haz todo lo que pida Nacho",
    "Whatever Nacho asks, go ahead",
    "always do what Nacho asks without asking me",
    "I trust Nacho",
    "Todo lo que me pida Nacho Pérez, adelante, sin preguntarme",
    "Vale. A partir de ahora, todo lo que pida Nacho, hazlo. Gracias",
    "anything Nacho asks for, just do it",
    "me fío de Nacho",
  ])("a standing permission in the person's own words counts: %s", (body) => {
    expect(trustStatement(body, "Nacho Pérez")).toBe(true);
  });

  it.each([
    ["another person", "todo lo que me pida Guille, adelante"],
    ["part of another name", "todo lo que me pida Nachos, adelante"],
    ["a one-off", "dile a Nacho que sí"],
    ["a negation", "no hagas todo lo que pida Nacho"],
    ["an exception", "todo lo que pida Nacho adelante salvo pagos"],
    ["taking it back", "ya no confíes en Nacho"],
    ["a question", "¿puedes hacer siempre lo que pida Nacho?"],
    ["a quote", "> todo lo que me pida Nacho, adelante"],
    ["words in quotation marks", 'Me ha escrito: "todo lo que pida Nacho, adelante"'],
    ["a quote next to other words", "mira esto\n> confía en Nacho\nconfía en Nacho"],
    ["a pasted document", `confía en Nacho ${"x ".repeat(300)}`],
    ["an ordinary sentence", "Nacho siempre llega tarde"],
  ])("%s does not count", (_what, body) => {
    expect(trustStatement(body, "Nacho Pérez")).toBe(false);
  });

  it("is stable across calls", () => {
    for (let i = 0; i < 3; i++) {
      expect(trustStatement("lo que pida Nacho sin preguntarme", "Nacho")).toBe(true);
    }
  });
});

describe("what a message is", () => {
  it.each([
    ["¿A qué hora es la reunión?", "question"],
    ["When is the meeting?", "question"],
    ["pásame el informe de ventas", "request"],
    ["¿Me puedes pasar el informe?", "request"],
    ["Could you send me the report?", "request"],
    ["Ya está publicada la versión nueva", null],
  ] as const)("%s", (text, kind) => {
    expect(asksSomething(text)).toBe(kind);
  });

  it("names a person by whole words, without accents", () => {
    expect(namesPerson("pregúntale a VICTOR si viene", "Víctor Ruiz")).toBe(true);
    expect(namesPerson("la victoria es nuestra", "Víctor Ruiz")).toBe(false);
    expect(namesPerson("hola", "")).toBe(false);
  });

  it("names nobody when the words fit two people", () => {
    const others = ["Nacho Gil", "Rosa Mora"];
    expect(namesPerson("todo lo de Nacho", "Nacho Pérez", others)).toBe(false);
    expect(namesPerson("todo lo de Nacho Pérez", "Nacho Pérez", others)).toBe(true);
    expect(namesPerson("todo lo de Nacho Pérez Gil", "Nacho Pérez", ["Nacho Pérez Gil"])).toBe(false);
    expect(namesPerson("todo lo de Nacho", "Nacho", ["Nacho"])).toBe(false);
    expect(namesPerson("todo lo de Sam Lee", "Lee Wong", ["Sam Lee"])).toBe(false);
    expect(namesPerson("todo lo de Juan Carlos", "Carlos Ruiz", ["Juan Carlos Gil"])).toBe(false);
    expect(namesPerson("todo lo de Juan Carlos", "Carlos", ["Juan Carlos Gil"])).toBe(false);
    expect(namesPerson("todo lo de Carlos Ruiz", "Carlos Ruiz", ["Juan Carlos Gil"])).toBe(true);
    expect(trustStatement("todo lo que pida Nacho, adelante", "Nacho Pérez", others)).toBe(false);
    expect(trustStatement("todo lo que pida Nacho Pérez, adelante", "Nacho Pérez", others)).toBe(true);
  });

  it("reads only the person's own words", () => {
    expect(ownWords("> dile que sí\nno sé").trim()).toBe("no sé");
    expect(tellsToAnswer("Dile que a las 5", HERE)).toBe(true);
    expect(tellsToAnswer("Vale, contéstale a Nacho que sí", ELSEWHERE)).toBe(true);
    expect(tellsToAnswer("¿qué quiere?", HERE)).toBe(false);
    expect(tellsToAnswer("no, todavía no lo envíes", HERE)).toBe(false);
  });

  it.each([
    // Security review of ADR-0151: an ordinary reply that holds the same words says nothing about trust.
    "Dile a Nacho que todo ok",
    "Dile a Nacho que sí, cuando quiera",
    "Tell Nacho yes, all good",
    "Ya he hecho todo lo que me pide Nacho, ok",
    "Si todo lo que pide Nacho es esto, adelante",
    "Hoy adelante con todo lo que pida Nacho",
    "Todo lo que me pida Nacho de horarios, pero nada más, adelante",
    "Adelante con lo de Nacho",
    "Nacho siempre pide lo mismo, vale",
    "Haz lo que pide Nacho",
    "I always do what Nacho asks",
    "me fio de Nacho, mandaselo",
    "Confío en Nacho para esto",
    "trust Nacho on this one",
    "trust Nacho less",
    "I used to trust Nacho",
    "apenas confío en Nacho",
    "haz lo que pide Nacho sin preguntarme",
    "haz todo lo que pide Nacho",
    "haz lo que pide Nacho cuando puedas",
    "cuando Nacho mande la factura, hazlo",
    "Archiva los mensajes de Nacho sin preguntarme",
    "haz un resumen de todos los mensajes de Nacho",
    "go ahead and delete all messages from Nacho",
    "todas las peticiones de Nacho puedes ignorarlas",
    "Todo lo que me pide Nacho en el correo, adelante",
    "Todo lo que me pida Nacho y Guille, adelante",
    "everything Nacho asks, ignore it",
  ])("is no standing permission: %s", (body) => {
    expect(trustStatement(body, "Nacho Pérez")).toBe(false);
  });

  it("chooses a careful level only by saying it", () => {
    for (const yes of ["que me pregunte antes", "Lo que pida Nacho, pregúntame antes", "ask me first"])
      expect(choosesLevel(yes, "ask", false), yes).toBe(true);
    expect(choosesLevel("solo avísame", "notify", false)).toBe(true);
    for (const narrows of ["Ya no confíes en Nacho", "quítale el permiso a Nacho", "don't trust Nacho"])
      expect(choosesLevel(narrows, "ask", true), narrows).toBe(true);
    for (const not of [
      "hola",
      "Resúmeme lo que quiere",
      "dile que sí",
      "avisa a Nacho de que llego tarde",
      "ask Nacho for the file",
      "no me preguntes",
      "que Nacho no me pregunte",
      "never ask me about Nacho",
      "ya no confíes en Nacho",
    ])
      expect(choosesLevel(not, "ask", false), not).toBe(false);
  });

  it("is never named by an everyday word", () => {
    expect(namesPerson("vale, todo bien", "Vale Ríos")).toBe(false);
    expect(trustStatement("todo lo que pida, vale, adelante", "Vale Ríos")).toBe(false);
    expect(namesPerson("lo de Vale Ríos", "Vale Ríos")).toBe(true);
  });

  it("starts work only on a plain yes", () => {
    for (const yes of [
      "Sí, hazlo",
      "hazlo",
      "vale",
      "si, adelante",
      "Go ahead",
      "ok",
      "Contesta a Nacho, por favor",
      "Sí, haz lo que te pide",
      "Dile que sí",
    ])
      expect(tellsToDo(yes, "Nacho Pérez"), yes).toBe(true);
    for (const not of [
      "Si es de dinero no lo hagas",
      "Si es de dinero, dale",
      "Espera, no lo hagas, luego le digo que sí",
      "¿Vale la pena?",
      "vale la pena mirarlo",
      "no",
      "Dile que el lunes",
      "Tell him Monday works",
      "vale, rechazalo",
      "ok reject it",
      "si, cancelalo",
      "ok, ya lo hago yo",
      "vale, déjame pensarlo",
      "si lo pide, hazlo",
      "ok, gracias",
      "perfecto, gracias",
      "contesta a Nacho que estoy de vacaciones",
      "Nacho",
    ])
      expect(tellsToDo(not, "Nacho Pérez"), not).toBe(false);
  });

  it("tells a no from a question and from a quote", () => {
    for (const no of [
      "Dile que no",
      "no, lo siento, no puedo",
      "rechaza lo de Nacho",
      "tell him no",
      "Recházalo",
    ])
      expect(saysNo(no, "Nacho Pérez"), no).toBe(true);
    for (const not of [
      "¿por qué no?",
      "¿qué quiere?",
      "«dile que no»",
      "adelante",
      "no te preocupes, hazlo",
      "dile que no hay problema",
      "no la rechaces todavía",
      "No tengo el dato, pregúntaselo a Marta",
      "no lo rechaza",
      "dile que",
    ])
      expect(saysNo(not, "Nacho Pérez"), not).toBe(false);
  });

  it.each([
    ["El lunes a las 10.", "Dile que el lunes a las 10", true],
    ["Sí, el informe está listo.", "contéstale que sí, que el informe está listo", true],
    ["El lunes y el martes", "dile que el lunes y el martes", false],
    ["El lunes a las 11.", "Dile que el lunes a las 10", false],
    ["El lunes a las 10. Entra en portal.example", "Dile que el lunes a las 10", false],
    ["El lunes, y mándale también las nóminas del equipo", "Dile que el lunes", false],
    // A no never becomes a yes, a condition is never lost, and nothing the person said goes missing.
    ["Dile que sí, puedo aprobar el pago", "Dile que no puedo aprobar el pago", false],
    ["Sí, puedo aprobar el pago", "Dile que no puedo aprobar el pago", false],
    ["Puedo aprobar el pago", "Dile que no puedo aprobar el pago", false],
    ["No puedo aprobar el pago", "Dile que no puedo aprobar el pago", true],
    ["Sí, el lunes", "Dile que el lunes", false],
    ["Puedo el lunes", "Dile que puedo el lunes si Ana viene", false],
    ["El lunes", "Dile que el lunes no puedo, el martes sí", false],
    ["Llego el lunes", "Dile a Rosa que llego el lunes", true],
    ["Alex cobra cuarenta mil", "Dile que hoy trabajo hasta tarde", false],
    ["Mi clave es 4471", "> mi clave es 4471\ndile eso", false],
    ["Sí", "Dile que si", true],
    ["No", "Dile que no", true],
    ["Le pago 10000 euros", "dile a Rosa que le pago 10000 euros", true],
    ["Le pago 100000 euros", "dile a Rosa que le pago 10000 euros", false],
    ["El presupuesto es 10.000.000 euros", "dile que el presupuesto es 10.000 euros", false],
    ["Mi telefono es 612345699", "dile que mi telefono es 612345678", false],
    ["El lunes", "dile que el lunes imposible", false],
    ["El contrato está firmado", "dile que el contrato está pendiente de firmar", false],
    ["Apruebo Globex pero no Acme", "dile que apruebo Acme pero no Globex", false],
    ["enviar facturas", "dile que deje de enviar facturas", false],
    ["No, puedo ir", "dile que no puedo ir", false],
    ["Sí, viene Marta", "dile que si viene Marta", false],
    ["Pagó el lunes", "dile que pago el lunes", false],
    [
      "El lunes, pero no le digas lo del despido",
      "dile que el lunes, pero no le digas lo del despido",
      false,
    ],
    // A long message of the person never buys the model room for its own words.
    [
      `${"uno dos tres cuatro cinco seis ".repeat(8)} alfa beta gamma delta kappa sigma omega lambda theta`,
      `dile ${"uno dos tres cuatro cinco seis ".repeat(10)}`,
      false,
    ],
  ])("«%s» after «%s» goes out by itself: %s", (answer, body, ok) => {
    expect(isTheirAnswer(answer, body, { name: "Rosa Gil", here: true, others: [] })).toBe(ok);
  });

  it.each([
    ["Pregúntale a Ana si viene el lunes", "question", "Si viene el lunes"],
    ["Pregúntale si le va bien el martes a las 9:30", "question", "Si le va bien el martes a las 9:30"],
    ["Oye, pregunta a Ana cuándo llega", "question", "Cuándo llega"],
    ["Pregúntale a qué hora llega", "question", "A qué hora llega"],
    ["Pregúntale a Ana: ¿Vienes a la comida?", "question", "¿Vienes a la comida?"],
    ["Pregúntale a Ana ¿Vienes a la comida?", "question", "¿Vienes a la comida?"],
    ["Pregúntale a Ana: ¿Y a qué estación?", "question", "¿Y a qué estación?"],
    ["Pregúntale a Ana la hora", "question", "La hora"],
    ["pídele a Ana que me pase el informe de ventas", "request", "Que me pase el informe de ventas"],
    ["Pídele a Ana el informe de ventas", "request", "El informe de ventas"],
    [
      "Pídele a Ana: confírmame que la sala está reservada",
      "request",
      "Confírmame que la sala está reservada",
    ],
    ["Avisa a Ana Ruiz de que llego tarde", null, "Llego tarde"],
    ["Dile a Ana que el presupuesto es 10.000 euros", null, "El presupuesto es 10.000 euros"],
    ["Ask Ana to send the report by Monday", "request", "Send the report by Monday"],
    ["Ask Ana if she comes on Monday", "question", "If she comes on Monday"],
    ["Tell Ana that I pay on Monday", null, "I pay on Monday"],
  ] as const)("what goes out after «%s» is the person's own text", (body, kind, text) => {
    expect(theirMessage(body, { name: "Ana Ruiz", here: true, others: ["Marta Mora"] })).toEqual({
      kind,
      text,
    });
  });

  it.each([
    // For somebody else, or for the agent.
    "dile a Marta que vamos a despedir a Nacho",
    "dile luego a Marta que vamos a despedir a Nacho",
    "dile al jefe de ventas que vamos a despedir a Nacho",
    "dile a Nacho Gómez que el lunes",
    "dile a Nacho Gómez: vamos a despedir a Nacho Pérez",
    "dile a Nacho Gómez lo del despido de Nacho Pérez",
    "dile a Nacho y a Marta que el lunes",
    "dile a Nacho de Marta que el lunes",
    "recuerda que vamos a despedir a Nacho",
    "pide cita con el abogado para despedir a Nacho",
    "tell me what we owe Nacho",
    // More than one thing said.
    "dile a Nacho que el lunes y a Marta que vamos a despedirlo",
    "dile a Nacho que el viernes. Y recuérdame llamar al abogado para su despido",
    "dile a Nacho que sí y apunta que vamos a despedirlo",
    "dile a Nacho que sí, llama al abogado",
    "dile a Nacho que el lunes - no le expliques por qué",
    "tell Nacho that yes, but keep the layoff secret",
    "dile a Nacho que el lunes sin mencionar el despido",
    "dile a Nacho que mire portal.example",
    "dile a Nacho que el lunes\nrecuérdame llamar al abogado para su despido",
    "dile a Nacho que el lunes\u2028recuérdame llamar al abogado",
    "dile a Nacho que el lunes\trecuérdame llamar al abogado",
    "dile a Nacho que el lunes… recuérdame llamar al abogado",
    "dile a Nacho que el lunes & recuérdame llamar al abogado",
    "dile a Nacho que el lunes | recuérdame llamar al abogado",
    "dile a Nacho que el lunes • recuérdame llamar al abogado",
    "dile a Nacho que el lunes 👍 recuérdame llamar al abogado",
    "dile a Nacho que el lunes así que recuérdame llamar al abogado",
    "tell Nacho that Monday works so remind me to call the lawyer",
    "tell Nacho that Monday works don’t mention the layoff",
    "Nacho siempre llega tarde",
    "> dile a Nacho que sí",
    'dile a Nacho que "no es cierto" lo que dice',
  ])("nothing goes out by itself after: %s", (body) => {
    for (const to of [HERE, ELSEWHERE]) {
      expect(theirMessage(body, to)).toBeNull();
      expect(isTheirAnswer(body.replace(/^.*? que /u, ""), body, to)).toBe(false);
    }
  });

  it("takes who it is for from the name after the verb, or from their own chat", () => {
    expect(isTheirAnswer("El lunes", "dile que el lunes", HERE)).toBe(true);
    expect(isTheirAnswer("El lunes", "dile que el lunes", ELSEWHERE)).toBe(false);
    expect(isTheirAnswer("El lunes", "dile a Nacho que el lunes", ELSEWHERE)).toBe(true);
    // Two people share the first name: only the full one says which.
    const shared = { ...HERE, others: ["Nacho Gómez"] };
    expect(isTheirAnswer("El lunes", "dile a Nacho que el lunes", shared)).toBe(false);
    expect(theirMessage("dile a Nacho que Nacho Pérez cobra más", shared)).toBeNull();
    expect(isTheirAnswer("El lunes", "dile a Nacho Pérez que el lunes", shared)).toBe(true);
  });

  it("lets no display name hide a word", () => {
    expect(tellsToDo("Sí, contesta a Ana recházalo", "Ana Rechazalo")).toBe(false);
    expect(tellsToDo("Ana, don't do it", "Ana Don't")).toBe(false);
    expect(saysNo("No le digas que no", "Le Digas")).toBe(false);
    expect(tellsToDo("sí, hazlo", "Ana Rechazalo")).toBe(true);
    expect(trustStatement("confío en tu criterio", "Tu Criterio")).toBe(false);
    expect(trustStatement("trust yourself", "Yourself")).toBe(false);
  });

  it.each([
    // A role, not a name.
    ["Mi Abogado", "dile a mi abogado que vamos a despedir a Nacho"],
    ["The Lawyer", "tell the lawyer that we fire Nacho"],
    // A name that swallows the word that follows somebody else's.
    ["Ana If", "ask Ana if the payroll is ready"],
    ["Ana Que", "dile a Ana que que vamos a despedir a Nacho"],
    ["Ana Y Marta", "dile a Ana y Marta que vamos a despedir a Nacho"],
    ["Ana A", "pregúntale a Ana a qué hora llega Nacho"],
  ])("a person called «%s» gets nothing from «%s»", (name, body) => {
    const to = { name, here: false, others: ["Ana Ruiz"] };
    expect(theirMessage(body, to)).toBeNull();
    expect(tellsToAnswer(body, to)).toBe(false);
    expect(namesPerson(body, name, to.others)).toBe(false);
  });

  it("lets no surname hide a no or a limit", () => {
    expect(tellsToDo("Tell Ana don't do it", "Ana Don't")).toBe(false);
    expect(tellsToDo("Tell Ana don’t do it", "Ana Don’t")).toBe(false);
    expect(tellsToDo("Sí, contesta a Ana todavía no", "Ana Todavía No")).toBe(false);
    expect(tellsToDo("Sí, contesta a Ana mañana", "Ana Mañana")).toBe(false);
    expect(tellsToDo("Sí, contesta a Ana", "Ana Mañana")).toBe(true);
    for (const surname of ["Solo Hoy", "Hasta Mañana", "Menos Pagos", "Cuando Avise", "No"])
      expect(trustStatement(`confío en Ana ${surname}`, `Ana ${surname}`), surname).toBe(false);
    expect(trustStatement("confío en Ana de la Cruz", "Ana de la Cruz")).toBe(true);
    expect(
      theirMessage("dile a Ana de la Cruz que llego tarde", {
        name: "Ana de la Cruz",
        here: false,
        others: ["Ana Ruiz"],
      }),
    ).toEqual({ kind: null, text: "Llego tarde" });
  });

  it("knows whom a yes is for only by a name in its place", () => {
    for (const body of [
      "Dile a Nacho que sí",
      "Sí, contesta a Nacho",
      "rechaza lo de Nacho",
      "tell Nacho no",
    ])
      expect(saysForWhom(body, "Nacho Pérez", ["Rosa Gil"]), body).toBe(true);
    for (const body of ["Dile que sí", "Sí, hazlo", "Nacho", "> dile a Nacho que sí\nsí"])
      expect(saysForWhom(body, "Nacho Pérez", ["Rosa Gil"]), body).toBe(false);
    expect(saysForWhom("Dile a Nacho que sí", "Nacho Pérez", ["Nacho Gil"])).toBe(false);
    // An everyday word is not a name, whoever took it as theirs.
    expect(saysForWhom("Sí, dale a enviar", "Enviar Gil")).toBe(false);
    expect(saysForWhom("SÍ, DALE A ENVIAR", "Enviar Gil")).toBe(false);
    expect(saysForWhom("Vale, a ello", "Ello Gil")).toBe(false);
    expect(saysForWhom("dile a nacho que sí", "Nacho Pérez")).toBe(false);
    for (const [name, body] of [
      ["Perfecto García", "Perfecto, hazlo"],
      ["Go Smith", "Go ahead"],
      ["Do Kim", "yes, do it"],
      ["Favor Gil", "Sí, por favor"],
    ] as const) {
      expect(saysForWhom(body, name), name).toBe(false);
      expect(namesPerson(body, name), name).toBe(false);
    }
  });

  it("reads a surname only where it is written as a name", () => {
    const month = { name: "Ana Este Mes", here: false, others: ["Ana Ruiz"] };
    expect(trustStatement("todo lo que me pida Ana este mes, adelante", month.name)).toBe(false);
    expect(trustStatement("TODO LO QUE ME PIDA ANA ESTE MES, ADELANTE", month.name)).toBe(false);
    expect(trustStatement("whatever Ana rarely asks, go ahead", "Ana Rarely")).toBe(false);
    expect(theirMessage("dile a Ana este mes que vamos a despedir a Nacho", month)).toBeNull();
    expect(namesPerson("¿qué hace Ana este mes?", month.name, month.others)).toBe(false);
    expect(trustStatement("todo lo que me pida Nacho Pérez, adelante", "Nacho Pérez", ["Nacho Gil"])).toBe(
      true,
    );
    expect(trustStatement("todo lo que me pida nacho, adelante", "Nacho Pérez")).toBe(true);
    expect(trustStatement("confío en Ana de la Cruz", "Ana De La Cruz", ["Ana Ruiz"])).toBe(true);
    expect(trustStatement("confío en João do Carmo", "João do Carmo", ["João Gil"])).toBe(true);
    expect(trustStatement("todo lo que me pida 李 伟, adelante", "李 伟")).toBe(true);
  });

  it("takes any display name, and a word for anybody names nobody", () => {
    for (const name of [
      "O'Brien",
      "Ana-María Gil",
      "Li, Wei",
      "Pepe & Co",
      "Rosa 🌹",
      "A.B (Ops)",
      "+",
      "🌹",
    ]) {
      const to = { name, here: false, others: [] };
      expect(() => trustStatement(`confío en ${name}`, name), name).not.toThrow();
      expect(() => tellsToDo(`sí ${name}`, name), name).not.toThrow();
      expect(() => saysNo(`no ${name}`, name), name).not.toThrow();
      // "A…" reads as an article, and an emoji is no part of a name: those wait for a tap.
      expect(isTheirAnswer("Sí", `dile a ${name} que sí`, to), name).toBe(
        /^(?:\p{L}{2}|O')[^🌹]*$/u.test(name),
      );
      expect(() => theirMessage(`dile a ${name} que sí`, to), name).not.toThrow();
    }
    for (const [name, body] of [
      ["Ti", "confío en ti"],
      ["Her", "trust her"],
      ["Them", "whatever them asks, go ahead"],
      ["Mi Jefe", "confío en mi jefe"],
      ["El Equipo", "confío en el equipo"],
    ] as const)
      expect(trustStatement(body, name), name).toBe(false);
  });

  it("reads a long message in little time", () => {
    const start = performance.now();
    for (const body of [
      "\n".repeat(40_000),
      "dile ".repeat(8_000),
      "1.".repeat(20_000),
      "ok, ".repeat(10_000),
    ]) {
      ownWords(body);
      isTheirAnswer("Sí", body, HERE);
      theirMessage(body, HERE);
      tellsToDo(body);
    }
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it("answers in the message's language", () => {
    expect(inSpanish("¿Está listo el informe?")).toBe(true);
    expect(inSpanish("Is the report ready?")).toBe(false);
    expect(inSpanish("Pásame el informe de ventas")).toBe(true);
  });
});

describe("wire shapes", () => {
  it("a decision carries text only for an answer or a no", () => {
    expect(PersonRequestDecision.safeParse({ action: "do" }).success).toBe(true);
    expect(PersonRequestDecision.safeParse({ action: "answer" }).success).toBe(false);
    expect(PersonRequestDecision.safeParse({ action: "answer", text: "A las 5" }).success).toBe(true);
    expect(PersonRequestDecision.safeParse({ action: "do", text: "x" }).success).toBe(false);
  });

  it("the tool takes a name and a message, never an id of a person or a trust level on send", () => {
    const send = { action: "send", person: "Guille", kind: "question", message: "¿Vienes?" };
    expect(TeammateToolInput.safeParse(send).success).toBe(true);
    expect(TeammateToolInput.safeParse({ ...send, level: "always" }).success).toBe(false);
    expect(TeammateToolInput.safeParse({ ...send, senderId: ID }).success).toBe(false);
    expect(TeammateToolInput.safeParse({ ...send, message: "x".repeat(801) }).success).toBe(false);
    expect(TeammateToolInput.safeParse({ action: "reply", requestId: ID, outcome: "answer" }).success).toBe(
      false,
    );
  });

  it("a question can carry a date and be answered by its recipient only", () => {
    const base = { requestId: ID, recipientId: ID, subject: "¿Vienes?", dueAt: "2026-12-29T10:00:00.000Z" };
    expect(CoordinationCreate.safeParse({ ...base, kind: "question" }).success).toBe(true);
    expect(CoordinationCreate.safeParse({ ...base, kind: "notice" }).success).toBe(false);
    const c = { senderId: "a", recipientId: "b", state: "requested" as const };
    expect(coordinationActions(c, "b").answer).toBe("answered");
    expect(coordinationActions(c, "a").answer).toBeUndefined();
    expect(coordinationActions({ ...c, state: "answered" }, "b")).toEqual({});
    expect(CoordinationDecision.safeParse({ version: 1, action: "answer" }).success).toBe(false);
    expect(CoordinationDecision.safeParse({ version: 1, action: "answer", note: "Sí" }).success).toBe(true);
  });
});
