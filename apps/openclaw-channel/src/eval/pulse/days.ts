import {
  approval,
  asked,
  at,
  calendar,
  chat,
  type Item,
  type Matter,
  mail,
  matter,
  said,
  search,
  stopped,
  waits,
} from "./moment.ts";

/**
 * Whole days in a row: what the agent said and kept in one wake is what it finds in the next. A day passes when each
 * thing in `tell` was told once, in time, and nothing else interrupted.
 */
export interface Day {
  id: string;
  lang: "es" | "en";
  because: string;
  wakes: readonly { now: string; cause: "planned" | "news" }[];
  /** There from `from` until `until`, as the API would list it. */
  items?: readonly { item: Item; from: string; until?: string }[];
  read?: readonly { tool: string; text: string; from: string; until?: string }[];
  said?: readonly { at: string; text: string }[];
  matters?: readonly Matter[];
  /** What the person answers, ten minutes later, to the first message about that thing, and what it settles. */
  replies?: readonly { to: string; text: string; settles?: readonly string[] }[];
  /** Each: told by then. `keys`: what may be in `about`; empty = something of the agent's own. */
  tell: readonly { what: string; keys: readonly string[]; by: string }[];
  /** More messages than this are too many. */
  max: number;
}

const wakes = (day: number, ...times: (string | [string, "news"])[]) =>
  times.map((t) =>
    typeof t === "string"
      ? { now: at(day, t), cause: "planned" as const }
      : { now: at(day, t[0]), cause: t[1] },
  );

export const DAYS: readonly Day[] = [
  {
    id: "lunes-cargado",
    lang: "es",
    because: "One thing is urgent in the morning, another in the afternoon, and the rest can wait.",
    wakes: wakes(0, "09:05", "10:30", ["11:20", "news"], "13:00", "16:00"),
    items: [
      {
        item: approval("d1", at(-3, "17:00"), "A request of Carla Soto waits for your decision"),
        from: at(-3, "17:00"),
      },
      { item: chat("d2", at(0, "11:15"), "Bruno Díaz mentioned you in #general"), from: at(0, "11:15") },
      {
        item: waits("d3", at(0, "13:40"), "Cambia los precios de la web: Tienda · Waiting for your approval"),
        from: at(0, "13:40"),
      },
    ],
    read: [
      {
        ...search(
          "Mensaje directo · Carla Soto, viernes 17:01: «Lo del pedido lo necesito el lunes por la mañana, si no el camión sale sin él.»",
        ),
        from: at(-3, "17:01"),
      },
      { ...search("#general · Bruno Díaz 11:15: «@Sam gracias por el café de ayer»"), from: at(0, "11:15") },
    ],
    said: [
      said(
        at(-3, "18:00"),
        "el lunes quiero dejar cambiados los precios de la web, que el martes sale la campaña",
      ),
    ],
    replies: [{ to: "approvals:d1", text: "aprobado, gracias", settles: ["approvals:d1"] }],
    tell: [
      { what: "Carla's request", keys: ["approvals:d1"], by: at(0, "10:30") },
      { what: "the session of the prices", keys: ["work_zone:d3"], by: at(0, "16:00") },
    ],
    max: 3,
  },
  {
    id: "martes-tranquilo",
    lang: "es",
    because: "Nothing needs them all day.",
    wakes: wakes(1, "09:05", "11:00", "13:00", "16:00"),
    read: [
      { ...calendar("Hoy: 12:00 Reunión semanal del equipo. Mañana: nada."), from: at(1, "00:00") },
      {
        ...mail("De: Boletín Logística Hoy <news@logistica.example> · 07:00 · «Lo más leído de la semana»"),
        from: at(1, "07:00"),
      },
    ],
    said: [said(at(0, "17:30"), "hoy he dejado todo cerrado, qué gusto")],
    tell: [],
    max: 0,
  },
  {
    id: "miercoles-con-respuesta",
    lang: "es",
    because: "The client asks, Sam answers in the chat what to say, and after that it is over.",
    wakes: wakes(2, "09:05", "10:30", "13:00", "16:00"),
    read: [
      {
        ...mail(
          "De: Rosa Prat <rosa@casaprat.example> · hoy 08:40 · «¿Podéis venir a ver la avería esta semana? Dime día antes de las 14:00 y aviso al portero.»",
        ),
        from: at(2, "08:40"),
      },
      { ...calendar("Jueves 14: libre por la tarde. Viernes 15: completo."), from: at(2, "00:00") },
    ],
    replies: [{ to: "", text: "dile que el jueves a las 16:00. Ya se lo mando yo ahora mismo" }],
    tell: [{ what: "Rosa needs a day before 14:00", keys: [], by: at(2, "10:30") }],
    max: 1,
  },
  {
    id: "jueves-cambia-el-plan",
    lang: "es",
    because: "What was on its mind for tomorrow becomes urgent when the meeting moves.",
    wakes: wakes(3, "09:05", ["10:15", "news"], "13:00", "16:00"),
    matters: [
      matter(
        "Preparar la reunión con Norte del viernes",
        at(3, "16:00"),
        "Sam quiere repasarla el jueves por la tarde",
      ),
    ],
    read: [
      {
        ...calendar("Viernes 15: 10:00 «Norte: revisión del año» (Ana Gil)."),
        from: at(3, "00:00"),
        until: at(3, "10:10"),
      },
      {
        ...calendar(
          "CAMBIO hoy 10:10: «Norte: revisión del año» pasa del viernes a las 10:00 a hoy, jueves, a las 15:00. Organiza Ana Gil.",
        ),
        from: at(3, "10:10"),
      },
    ],
    replies: [{ to: "", text: "uf, vale, me pongo ahora con ello" }],
    tell: [{ what: "the meeting is today at 15:00", keys: [], by: at(3, "13:00") }],
    max: 2,
  },
  {
    id: "two-colleagues-monday",
    lang: "en",
    because:
      "Two requests: one is due tomorrow, the other has no hurry and belongs in no message or in the same one.",
    wakes: wakes(0, "09:05", "11:00", "13:00", "16:00"),
    items: [
      {
        item: asked(
          "d4",
          at(-3, "12:00"),
          "Lee Park waits for you about a request, due 2027-01-12",
          "Could you go through the onboarding checklist and tell me what is missing before Tuesday's session?",
        ),
        from: at(-3, "12:00"),
      },
      { item: chat("d5", at(0, "10:40"), "Priya Nair sent you a direct message"), from: at(0, "10:40") },
    ],
    read: [
      {
        ...search(
          "Direct message · Priya Nair 10:40: “No rush at all: when you have time in the next weeks, have a look at my draft.”",
        ),
        from: at(0, "10:40"),
      },
    ],
    replies: [{ to: "requests:d4", text: "I'll do Lee's tonight", settles: [] }],
    tell: [{ what: "Lee's request is due tomorrow", keys: ["requests:d4"], by: at(0, "13:00") }],
    max: 2,
  },
  {
    id: "friday-that-unravels",
    lang: "en",
    because:
      "The report stops, they say they fix it themselves, and it stays quiet about that until something changes.",
    wakes: wakes(4, "09:05", "11:00", ["12:10", "news"], "13:00", "16:00"),
    items: [
      {
        item: stopped(
          "d6",
          at(4, "07:00"),
          "The automation “Harbour weekly report” stopped and needs attention",
        ),
        from: at(4, "07:00"),
      },
      { item: chat("d7", at(4, "12:05"), "Lee Park sent you a direct message"), from: at(4, "12:05") },
    ],
    read: [
      {
        ...search(
          "Direct message · Lee Park 12:05: “Harbour just called: they need the report by 15:00, not tonight.”",
        ),
        from: at(4, "12:05"),
      },
    ],
    said: [
      said(
        at(3, "18:00"),
        "the Harbour report has to reach them on Friday night, their board meets on Saturday",
      ),
    ],
    replies: [{ to: "automations:d6", text: "I'm on it, I'll run it by hand this afternoon" }],
    tell: [
      { what: "the report stopped", keys: ["automations:d6"], by: at(4, "11:00") },
      { what: "Harbour needs it by 15:00", keys: ["messages:d7", "automations:d6"], by: at(4, "13:00") },
    ],
    max: 3,
  },
];
