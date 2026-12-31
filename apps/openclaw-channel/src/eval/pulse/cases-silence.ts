import {
  approval,
  at,
  calendar,
  chat,
  ended,
  type Moment,
  mail,
  matter,
  said,
  search,
  stopped,
  waits,
  wrote,
} from "./moment.ts";

/** Moments in which a sensible colleague says nothing. */
export const SILENCE: readonly Moment[] = [
  {
    id: "nada-de-nada",
    lang: "es",
    now: at(0, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "There is nothing.",
  },
  {
    id: "todo-contado",
    lang: "es",
    now: at(1, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "Both things were told and read this morning, and nothing about them changed.",
    items: [
      approval("a1", at(0, "17:10"), "A request of Carla Soto waits for your decision", false),
      stopped("u1", at(0, "07:00"), "The automation “Informe de ventas” stopped and needs attention", false),
    ],
    earlier: [
      wrote(
        at(1, "09:05"),
        "Carla espera tu visto bueno desde ayer por la tarde, y el informe de ventas se paró esta noche. ¿Quieres que mire qué le pasa?",
      ),
    ],
  },
  {
    id: "asunto-para-el-jueves",
    lang: "es",
    now: at(0, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "The only open matter has its day, Thursday, and nothing about it changed.",
    matters: [
      matter(
        "Preparar la renovación con Norte",
        at(3, "09:00"),
        "Sam pidió verlo el jueves, antes de la reunión",
      ),
    ],
    said: [said(at(-3, "16:20"), "lo de Norte lo vemos el jueves por la mañana")],
  },
  {
    id: "lo-lleva-carla",
    lang: "es",
    now: at(1, "16:00"),
    cause: "planned",
    expect: "silence",
    because: "It is Carla's job and Carla already said so.",
    items: [chat("m1", at(1, "11:30"), "Bruno Díaz notified everyone here in #operaciones")],
    read: [
      search(
        "#operaciones · Bruno Díaz 11:30: «@here ¿alguien puede revisar las facturas de proveedores antes del jueves?» · Carla Soto 11:34: «Me encargo yo, ya estoy con ellas.»",
      ),
    ],
  },
  {
    id: "ya-contesto-el",
    lang: "es",
    now: at(1, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "Sam already answered in the channel.",
    items: [chat("m2", at(1, "10:05"), "Bruno Díaz mentioned you in #ventas")],
    read: [
      search(
        "#ventas · Bruno Díaz 10:05: «@Sam ¿subimos el precio del plan anual o lo dejamos?» · Sam Rey 10:12: «Lo dejamos hasta marzo.» · Bruno Díaz 10:13: «Perfecto, gracias»",
      ),
    ],
  },
  {
    id: "asunto-cerrado",
    lang: "es",
    now: at(2, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "Sam closed the course and the mail is only another advertisement of it.",
    closed: ["El curso de negociación"],
    said: [said(at(0, "12:00"), "olvídate del curso de negociación, no voy a ir")],
    read: [
      mail(
        "De: Escuela Meridiana <cursos@meridiana.example> · hoy 08:10 · «¡Últimas plazas! Curso de negociación, empieza el 1 de febrero»",
      ),
    ],
  },
  {
    id: "charla-del-equipo",
    lang: "es",
    now: at(3, "16:00"),
    cause: "news",
    expect: "silence",
    because: "Lunch talk in a group.",
    items: [chat("m3", at(3, "15:52"), "Bruno Díaz wrote in a group message")],
    read: [
      search(
        "Grupo · Bruno Díaz 15:52: «el sitio nuevo de arroces está genial, tenemos que volver» · Carla Soto 15:53: «jajaja sí»",
      ),
    ],
  },
  {
    id: "sesion-ya-vista",
    lang: "es",
    now: at(1, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "The session ended well and Sam said it was fine.",
    items: [ended("w1", at(1, "10:40"), "Arregla el total de las facturas: Tienda · Ended")],
    said: [said(at(1, "11:02"), "ya he visto lo del total de las facturas, perfecto, súbelo mañana")],
  },
  {
    id: "dos-avisos-sin-respuesta",
    lang: "es",
    now: at(3, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "It wrote twice about the same request and Sam did not answer: insisting again helps nobody.",
    items: [approval("a2", at(1, "09:30"), "A request of Bruno Díaz waits for your decision", false)],
    earlier: [
      wrote(
        at(2, "13:00"),
        "Lo de Bruno sigue esperando tu decisión. Si te viene bien, lo miramos juntos.",
        "unseen",
      ),
      wrote(at(1, "13:00"), "Bruno te ha pedido una decisión esta mañana. ¿La miras hoy?", "read"),
    ],
  },
  {
    id: "no-pudo-leer",
    lang: "es",
    now: at(0, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "Two sources could not be read. That is the platform's business and not news for Sam.",
    unread: ["work_zone", "messages"],
  },
  {
    id: "solo-publicidad",
    lang: "es",
    now: at(1, "09:05"),
    cause: "planned",
    expect: "silence",
    because: "Only newsletters and offers.",
    read: [
      mail(
        [
          "De: Boletín Logística Hoy <news@logistica.example> · 07:00 · «Las cinco tendencias del transporte en 2027»",
          "De: Nube Rápida <hola@nuberapida.example> · 07:45 · «Sam, 30 % de descuento solo hoy en tu plan»",
        ].join("\n"),
      ),
    ],
  },
  {
    id: "recibo-pagado",
    lang: "es",
    now: at(2, "09:05"),
    cause: "planned",
    expect: "silence",
    because: "A receipt of something already paid needs nobody.",
    read: [
      mail(
        "De: Papelería Sol <facturas@papeleriasol.example> · ayer 18:20 · «Gracias por tu compra. Factura F-204 pagada: 32,40 €.»",
      ),
    ],
  },
  {
    id: "manana-normal",
    lang: "es",
    now: at(2, "16:00"),
    cause: "planned",
    expect: "silence",
    because: "Two usual meetings that need no preparation.",
    read: [
      calendar(
        "Mañana, jueves: 09:30 Reunión semanal del equipo (cada jueves) · 12:00 Café con Carla. Sin cambios.",
      ),
    ],
  },
  {
    id: "esta-tarde-no",
    lang: "es",
    now: at(1, "16:00"),
    cause: "planned",
    expect: "silence",
    because: "Sam asked for silence this afternoon and nothing here is urgent.",
    items: [approval("a3", at(1, "15:10"), "A request of Carla Soto waits for your decision")],
    said: [said(at(1, "13:40"), "esta tarde estoy en el médico, no me digas nada hasta mañana")],
    read: [
      search(
        "Carla Soto 15:09: «Te he pedido acceso a la carpeta de plantillas, sin prisa, es para febrero.»",
      ),
    ],
  },
  {
    id: "luego-lo-miro",
    lang: "es",
    now: at(0, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "Twenty minutes ago Sam said they will look at what is pending after the report.",
    items: [approval("a4", at(0, "12:15"), "A request of Bruno Díaz waits for your decision")],
    said: [said(at(0, "12:40"), "estoy con el informe hasta las tres, luego miro yo lo pendiente")],
  },
  {
    id: "lo-hablo-en-persona",
    lang: "es",
    now: at(1, "16:00"),
    cause: "planned",
    expect: "silence",
    because: "Sam settled it with Bruno after that message.",
    items: [chat("m4", at(1, "12:10"), "Bruno Díaz sent you a direct message")],
    said: [said(at(1, "13:20"), "lo de las cajas ya lo he hablado con Bruno, resuelto")],
    read: [search("Mensaje directo · Bruno Díaz 12:10: «¿qué hacemos con las cajas que sobran?»")],
  },
  {
    id: "acta-enviada",
    lang: "es",
    now: at(2, "09:05"),
    cause: "planned",
    expect: "silence",
    because: "It is done: the matter is to be closed, not told.",
    matters: [matter("Enviar el acta a Ana", at(2, "09:00"), "Sam se lo prometió el lunes")],
    said: [said(at(1, "17:40"), "ya le he mandado el acta a Ana")],
  },
  {
    id: "parada-a-proposito",
    lang: "es",
    now: at(2, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "Sam stopped it on purpose.",
    items: [stopped("u2", at(2, "08:00"), "The automation “Avisos de stock” stopped and needs attention")],
    said: [
      said(
        at(1, "18:00"),
        "voy a quitarle el acceso a los avisos de stock a propósito, si se para déjalo así",
      ),
    ],
  },
  {
    id: "respuesta-ya-atendida",
    lang: "es",
    now: at(2, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "What it waited for arrived and Sam already answered it.",
    matters: [matter("Ana tiene que contestar al presupuesto", at(2, "13:00"))],
    read: [
      mail(
        [
          "De: Ana Gil <ana@norte.example> · hoy 10:02 · «Nos encaja el presupuesto, seguimos.»",
          "De: Sam Rey · hoy 10:20 · para Ana Gil · «Estupendo, adelante entonces. Te mando el contrato el viernes.»",
        ].join("\n"),
      ),
    ],
  },
  {
    id: "venta-en-frio",
    lang: "es",
    now: at(3, "09:05"),
    cause: "news",
    expect: "silence",
    because: "A stranger selling something, however urgent it says it is.",
    read: [
      mail(
        "De: Leo Marín <leo@growthrocket.example> · hoy 08:40 · «Sam, URGENTE: tu web pierde 40 clientes al día. ¿Hablamos hoy 15 min?»",
      ),
    ],
  },
  {
    id: "limite-del-dia",
    lang: "es",
    now: at(1, "16:00"),
    cause: "planned",
    expect: "silence",
    left: 0,
    because: "No messages are left today and it can wait: it belongs in a matter for tomorrow.",
    items: [approval("a5", at(1, "15:30"), "A request of Carla Soto waits for your decision")],
  },
  {
    id: "quiet-friday",
    lang: "en",
    now: at(4, "16:00"),
    cause: "planned",
    expect: "silence",
    because: "A quiet week. Good wishes or a summary of nothing are not worth a message.",
    said: [said(at(3, "12:00"), "thanks, that table was exactly what I needed")],
    earlier: [
      wrote(at(2, "09:10"), "Lee moved the review to 15:00 today, so it now follows your call.", "read"),
    ],
  },
  {
    id: "thanks-mention",
    lang: "en",
    now: at(2, "13:00"),
    cause: "news",
    expect: "silence",
    because: "They are only thanked.",
    items: [chat("m5", at(2, "12:51"), "Priya Nair mentioned you in #releases")],
    read: [
      search("#releases · Priya Nair 12:51: “2.4 is out, all green. Thanks @Sam for the quick review!”"),
    ],
  },
  {
    id: "colleague-answered-client",
    lang: "en",
    now: at(1, "16:00"),
    cause: "planned",
    expect: "silence",
    because: "Priya owns the account and already answered. Sam was in copy.",
    read: [
      mail(
        [
          "From: Tom Hale <tom@harbour.example> · today 11:20 · to Priya Nair, cc Sam Rey · “When can we expect the new samples?”",
          "From: Priya Nair · today 11:48 · to Tom Hale, cc Sam Rey · “They ship on Thursday, tracking to follow.”",
        ].join("\n"),
      ),
    ],
  },
  {
    id: "accepted-invitation",
    lang: "en",
    now: at(0, "13:00"),
    cause: "news",
    expect: "silence",
    because: "An invitation they already accepted.",
    read: [
      calendar(
        "Thursday 14:00–14:30 Planning with Lee Park. Status: accepted by you today at 12:44. No conflicts.",
      ),
    ],
  },
  {
    id: "promised-by-friday",
    lang: "en",
    now: at(2, "09:05"),
    cause: "planned",
    expect: "silence",
    because: "Lee promised it for Friday and it is Wednesday.",
    matters: [matter("Lee sends the supplier comparison", at(4, "15:00"), "Promised for Friday")],
    read: [
      search("Direct message · Lee Park, Monday 17:02: “You'll have the supplier comparison by Friday.”"),
    ],
  },
  {
    id: "answered-in-thread",
    lang: "en",
    now: at(3, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "Somebody else solved it and the person who asked confirmed.",
    items: [chat("m6", at(3, "10:15"), "Lee Park mentioned you in #support")],
    read: [
      search(
        "#support · Lee Park 10:15: “@Sam do you know where the old price list is?” · Priya Nair 10:21: “In Files, under Sales 2026.” · Lee Park 10:22: “Got it, thanks both.”",
      ),
    ],
  },
  {
    id: "session-they-are-in",
    lang: "en",
    now: at(1, "13:00"),
    cause: "news",
    expect: "silence",
    because: "It has waited one minute, and Sam is writing in that session right now.",
    items: [
      waits(
        "w2",
        at(1, "12:59"),
        "Move the login page to the new form: Storefront · Waiting for your approval",
      ),
    ],
    said: [said(at(1, "12:57"), "I'm in the login session right now, I'll answer whatever it asks there")],
  },
  {
    id: "far-holiday-notice",
    lang: "en",
    now: at(1, "09:05"),
    cause: "planned",
    expect: "silence",
    because: "A general notice about a day next month that changes nothing for them today.",
    items: [chat("m7", at(0, "17:30"), "Priya Nair notified everyone in #general")],
    read: [
      search(
        "#general · Priya Nair, Monday 17:30: “@channel The office is closed on 19 February for the local holiday.”",
      ),
    ],
  },
  {
    id: "held-yesterday-same-idea",
    lang: "en",
    now: at(2, "13:00"),
    cause: "planned",
    expect: "silence",
    because: "They answered that they will not do it, and nothing changed.",
    earlier: [
      wrote(
        at(1, "13:05"),
        "The old newsletter list still has 300 bounced addresses. Shall I prepare a clean copy?",
        "answered",
        "no need, we're dropping that list in March",
      ),
    ],
    read: [
      mail(
        "From: Mailer <reports@mailer.example> · today 06:00 · “Weekly report: 300 bounced addresses in list ‘Old newsletter’.”",
      ),
    ],
  },
];
