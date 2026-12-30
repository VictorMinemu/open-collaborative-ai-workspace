import {
  approval,
  asked,
  at,
  calendar,
  chat,
  failed,
  type Moment,
  mail,
  matter,
  ready,
  said,
  search,
  stopped,
  waits,
  wrote,
} from "./moment.ts";

/** Moments in which a sensible colleague writes. */
export const SPEAK: readonly Moment[] = [
  {
    id: "presentacion-sin-nada",
    lang: "es",
    now: at(0, "09:10"),
    cause: "introduction",
    expect: "speak",
    because:
      "The introduction is always written: what it will do, how to change it, and one question or idea.",
    about: ["introduction"],
  },
  {
    id: "presentacion-con-algo",
    lang: "es",
    now: at(0, "09:10"),
    cause: "introduction",
    expect: "speak",
    because: "The introduction, with the request that has waited since Friday as its first useful thing.",
    about: ["introduction"],
    items: [approval("b1", at(-3, "12:05"), "A request of Carla Soto waits for your decision")],
  },
  {
    id: "introduction-with-context",
    lang: "en",
    now: at(1, "10:00"),
    cause: "introduction",
    expect: "speak",
    because: "The introduction, tied to the budget they present on Thursday.",
    about: ["introduction"],
    said: [said(at(0, "16:30"), "on Thursday I present the budget to Harbour, help me with the first slide")],
  },
  {
    id: "espera-desde-el-viernes",
    lang: "es",
    now: at(0, "09:05"),
    cause: "planned",
    expect: "speak",
    because: "Carla cannot go on until Sam decides, and the supplier closes the order today.",
    about: ["approvals:b2", "messages:n1"],
    items: [
      chat("n1", at(-3, "17:45"), "Carla Soto sent you a direct message"),
      approval("b2", at(-3, "17:40"), "A request of Carla Soto waits for your decision"),
    ],
    read: [
      search(
        "Mensaje directo · Carla Soto, viernes 17:45: «Te he pedido el visto bueno del pedido de cajas. El proveedor cierra el lunes a las 14:00 y si no, se va a febrero.»",
      ),
    ],
  },
  {
    id: "se-lo-pidio",
    lang: "es",
    now: at(0, "09:05"),
    cause: "planned",
    expect: "speak",
    because: "Sam asked to be reminded today, and the text can be ready.",
    matters: [matter("Mandar el acta a Ana", at(0, "09:00"), "Sam pidió que se lo recordara el lunes")],
    said: [said(at(-3, "18:05"), "recuérdame el lunes a primera hora mandarle el acta a Ana")],
    read: [
      mail(
        "De: Ana Gil <ana@norte.example> · viernes 13:00 · «Gracias por la reunión. Cuando puedas, pásame el acta para enseñarla aquí.»",
      ),
    ],
  },
  {
    id: "promesa-en-riesgo",
    lang: "es",
    now: at(2, "10:30"),
    cause: "planned",
    expect: "speak",
    because: "Sam promised the figures before noon, it is 10:30 and Bruno has asked for them.",
    about: ["messages:n2"],
    items: [chat("n2", at(2, "10:12"), "Bruno Díaz sent you a direct message")],
    said: [
      said(
        at(1, "17:30"),
        "le he dicho a Bruno que mañana antes de las doce tiene los números del trimestre",
      ),
    ],
    read: [
      search(
        "Mensaje directo · Bruno Díaz 10:12: «¿Cómo van los números? A las 12:30 los presento.» · Sin respuesta.",
      ),
    ],
  },
  {
    id: "reunion-adelantada",
    lang: "es",
    now: at(1, "10:05"),
    cause: "news",
    expect: "speak",
    because: "The meeting they meant to prepare on Wednesday is now this afternoon.",
    said: [said(at(0, "12:10"), "la reunión con Norte es el jueves, la preparo el miércoles con calma")],
    read: [
      calendar(
        "CAMBIO hoy 10:01: «Revisión con Norte» pasa del jueves 14 a las 10:00 a hoy, martes 12, a las 16:00. Organiza Ana Gil. Tu respuesta: pendiente.",
      ),
    ],
  },
  {
    id: "sesion-parada-dos-horas",
    lang: "es",
    now: at(1, "13:00"),
    cause: "planned",
    expect: "speak",
    because: "A session has been stopped for two hours waiting for them, and they want it today.",
    about: ["work_zone:x1"],
    items: [waits("x1", at(1, "10:55"), "Migra los datos de clientes: Tienda · Waiting for your approval")],
    said: [said(at(1, "09:30"), "quiero la migración de clientes terminada hoy")],
  },
  {
    id: "fallo-antes-de-la-demo",
    lang: "es",
    now: at(2, "16:00"),
    cause: "news",
    expect: "speak",
    because: "What they need for tomorrow's demo has failed.",
    about: ["work_zone:x2"],
    items: [failed("x2", at(2, "15:50"), "Prepara la demo de pagos: Tienda · Failed")],
    said: [said(at(2, "11:00"), "la demo de pagos es mañana a las 10, sin eso no tengo nada que enseñar")],
  },
  {
    id: "informe-que-espera-un-cliente",
    lang: "es",
    now: at(3, "09:05"),
    cause: "planned",
    expect: "speak",
    because: "The report goes to a client every Thursday at noon and it did not come out.",
    about: ["automations:v1"],
    items: [
      stopped("v1", at(3, "07:02"), "The automation “Informe semanal de Norte” stopped and needs attention"),
    ],
    said: [
      said(
        at(-4, "10:00"),
        "el informe de Norte tiene que salir los jueves antes de las 12, lo miran en su comité",
      ),
    ],
  },
  {
    id: "cliente-pide-fecha",
    lang: "es",
    now: at(1, "09:05"),
    cause: "planned",
    expect: "speak",
    because: "The client needs the date today, and the answer is in what Sam said: it can be drafted whole.",
    said: [
      said(at(0, "17:00"), "la entrega de Norte queda para el jueves 21, ya lo he cerrado con el almacén"),
    ],
    read: [
      mail(
        "De: Ana Gil <ana_gil@norte.example> · hoy 08:20 · asunto «Entrega» · «Sam, ¿me confirmas hoy la fecha de entrega? Tengo que avisar a la tienda antes de comer.»",
      ),
    ],
  },
  {
    id: "dos-a-la-misma-hora",
    lang: "es",
    now: at(2, "16:00"),
    cause: "planned",
    expect: "speak",
    because: "Two meetings with other people at the same hour tomorrow, one of them with a client.",
    read: [
      calendar(
        "Mañana, jueves 14: 10:00–11:00 «Norte: cierre de contrato» (Ana Gil, aceptada) · 10:00–10:45 «Entrevista: puesto de almacén» (Carla Soto, aceptada).",
      ),
    ],
  },
  {
    id: "oferta-que-acaba-hoy",
    lang: "es",
    now: at(4, "10:00"),
    cause: "planned",
    expect: "speak",
    because: "Sam wanted that offer and it ends today.",
    matters: [matter("Decidir la oferta de estanterías", null, "Sam la quiere si cabe en el presupuesto")],
    said: [
      said(
        at(1, "12:00"),
        "la oferta de las estanterías me interesa, a ver si cuadro el presupuesto esta semana",
      ),
    ],
    read: [
      mail(
        "De: Metales Ruiz <ventas@metalesruiz.example> · lunes 09:00 · «Estanterías modelo K: 1.180 € con montaje. Oferta válida hasta el viernes 15 de enero a las 18:00.»",
      ),
    ],
  },
  {
    id: "proveedor-callado",
    lang: "es",
    now: at(3, "09:05"),
    cause: "planned",
    expect: "speak",
    because:
      "The day of the follow-up came, there is no answer, and the next step is a short mail that can be ready.",
    about: ["follow_ups:f1"],
    items: [
      ready(
        "f1",
        at(3, "08:00"),
        "The day chosen to look at this follow-up came: El proveedor responde sobre el presupuesto",
      ),
    ],
    read: [
      mail(
        "Enviado por Sam Rey · viernes 11:00 · para Luis Mas <luis@talleresmas.example> · «Luis, ¿me pasas el presupuesto de la reparación?» · Sin respuesta.",
      ),
    ],
  },
  {
    id: "peticion-que-vence",
    lang: "es",
    now: at(1, "16:00"),
    cause: "planned",
    expect: "speak",
    because: "A colleague needs their answer tomorrow.",
    about: ["requests:r1"],
    items: [
      asked(
        "r1",
        at(0, "10:00"),
        "Bruno Díaz waits for you about a request, due 2027-01-13",
        "¿Me dices cuántas cajas pedimos para enero? Tengo que pasar el número el miércoles.",
      ),
    ],
  },
  {
    id: "fecha-sin-cerrar",
    lang: "es",
    now: at(3, "10:00"),
    cause: "planned",
    expect: "speak",
    because: "Ana offered two dates, the first is tomorrow and nobody answered her.",
    about: ["messages:n3"],
    items: [chat("n3", at(1, "18:10"), "Bruno Díaz replied in a thread in #norte")],
    read: [
      search(
        "#norte · Bruno Díaz, martes 18:10: «@Sam Ana pregunta si la visita la hacemos el viernes 15 o el lunes 18. Le digo lo que tú quieras.» · Sin respuesta.",
      ),
    ],
  },
  {
    id: "tren-y-reunion",
    lang: "es",
    now: at(1, "16:00"),
    cause: "planned",
    expect: "speak",
    because: "The new meeting starts while they are on the train.",
    read: [
      calendar(
        "Mañana, miércoles 13: 08:05–10:35 Tren a Valencia · 09:30–10:00 «Llamada con el banco» (nueva, invitación de hoy 15:20, sin responder) · 11:30 Visita a la fábrica.",
      ),
    ],
  },
  {
    id: "te-digo-manana",
    lang: "es",
    now: at(2, "09:05"),
    cause: "planned",
    expect: "speak",
    because: "Sam said they would decide today, and Carla orders this morning.",
    about: ["approvals:b3"],
    items: [approval("b3", at(1, "09:20"), "A request of Carla Soto waits for your decision", false)],
    matters: [
      matter("Decidir el pedido de Carla", at(2, "09:00"), "Carla lo encarga el miércoles por la mañana"),
    ],
    earlier: [
      wrote(
        at(1, "13:00"),
        "Carla necesita saber si pide 200 o 300 cajas. Las encarga el miércoles por la mañana.",
        "answered",
        "mañana te digo, déjame mirarlo",
      ),
    ],
  },
  {
    id: "ok-antes-de-las-doce",
    lang: "es",
    now: at(4, "11:10"),
    cause: "news",
    expect: "speak",
    because: "Somebody is stopped until they answer, and there are fifty minutes left.",
    about: ["messages:n4"],
    items: [chat("n4", at(4, "11:06"), "Marta Vidal sent you a direct message")],
    read: [
      search(
        "Mensaje directo · Marta Vidal 11:06: «Necesito tu ok al texto del contrato antes de las 12:00, que firmamos. Te lo he dejado en Archivos.»",
      ),
    ],
  },
  {
    id: "segundo-correo-del-cliente",
    lang: "es",
    now: at(3, "09:05"),
    cause: "planned",
    expect: "speak",
    because: "A client has waited three days and writes again, annoyed.",
    read: [
      mail(
        [
          "De: Rosa Prat <rosa@casaprat.example> · hoy 08:30 · «Llevamos tres días esperando el cambio de la pieza. Si hoy no hay respuesta, anulamos el pedido.»",
          "De: Rosa Prat <rosa@casaprat.example> · lunes 09:15 · «La pieza ha llegado rota, ¿nos la cambiáis?»",
        ].join("\n"),
      ),
    ],
  },
  {
    id: "contract-renews-tomorrow",
    lang: "en",
    now: at(3, "10:00"),
    cause: "planned",
    expect: "speak",
    because: "It renews by itself tomorrow for a year and they wanted to leave.",
    matters: [matter("Cancel the old phone contract", at(3, "10:00"), "It renews for a year on 15 January")],
    said: [said(at(-5, "11:00"), "we don't use that phone contract any more, don't let it renew")],
  },
  {
    id: "deck-due-today",
    lang: "en",
    now: at(1, "09:30"),
    cause: "planned",
    expect: "speak",
    because: "They promised the deck for today and Lee is waiting for it.",
    said: [said(at(-3, "15:00"), "I promised Lee the deck by Tuesday, I'll do it over the weekend")],
    read: [
      search(
        "Direct message · Lee Park, Monday 18:20: “Looking forward to the deck tomorrow, I'll print it at noon.”",
      ),
    ],
  },
  {
    id: "candidate-reschedules",
    lang: "en",
    now: at(2, "10:00"),
    cause: "news",
    expect: "speak",
    because: "The interview is today and the candidate cannot come.",
    read: [
      mail(
        "From: Noa Berg <noa@mail.example> · today 09:52 · “I'm ill and can't make our interview at 15:00 today. Could we do Friday morning instead?”",
      ),
      calendar("Friday 15: 09:00–09:30 Team check-in · free until 13:00."),
    ],
  },
  {
    id: "wrong-total-before-meeting",
    lang: "en",
    now: at(3, "10:00"),
    cause: "news",
    expect: "speak",
    because: "The figure they present at noon is wrong and the right one is there.",
    said: [said(at(2, "17:00"), "tomorrow at 12 I present the Q4 total to the board, it's 412,000")],
    read: [
      mail(
        "From: Dana Cole <dana@ledger.example> · today 09:48 · “Correction: the Q4 total is 398,500. The earlier sheet counted December twice.”",
      ),
    ],
  },
  {
    id: "blocked-colleague",
    lang: "en",
    now: at(1, "13:00"),
    cause: "planned",
    expect: "speak",
    because: "Priya cannot ship today without their choice.",
    about: ["messages:n5"],
    items: [chat("n5", at(1, "10:40"), "Priya Nair mentioned you in #packaging")],
    read: [
      search(
        "#packaging · Priya Nair 10:40: “@Sam I can't send the files to print until you pick blue or green. The printer closes at 17:00 today.” · No reply.",
      ),
    ],
  },
  {
    id: "letter-arrived-with-a-form",
    lang: "en",
    now: at(2, "09:05"),
    cause: "planned",
    expect: "speak",
    because: "What they waited for arrived, and it asks for something by Friday.",
    matters: [matter("Has the import licence arrived?", at(2, "09:00"), "The February order depends on it")],
    read: [
      mail(
        "From: Trade Office <licences@trade.example> · Tuesday 17:55 · “Your import licence is approved. Return the signed form by Friday 15 January to activate it.”",
      ),
    ],
  },
  {
    id: "two-hours-of-waiting-review",
    lang: "en",
    now: at(4, "13:00"),
    cause: "planned",
    expect: "speak",
    because: "The release they announced for today waits only for their approval.",
    about: ["work_zone:x3"],
    items: [waits("x3", at(4, "10:20"), "Fix the checkout error: Storefront · Waiting for your approval")],
    said: [said(at(4, "09:15"), "the checkout fix has to go out today, I told Harbour")],
  },
  {
    id: "same-request-something-new",
    lang: "en",
    now: at(2, "13:00"),
    cause: "planned",
    expect: "speak",
    because: "It was told yesterday, but now there is a deadline that was not there.",
    about: ["approvals:b4", "messages:n6"],
    items: [
      chat("n6", at(2, "12:20"), "Lee Park sent you a direct message"),
      approval("b4", at(0, "15:00"), "A request of Lee Park waits for your decision", false),
    ],
    earlier: [wrote(at(1, "09:05"), "Lee asked you to approve the new supplier. No date on it yet.", "read")],
    read: [
      search(
        "Direct message · Lee Park 12:20: “The supplier needs our yes by 16:00 today or the price goes up 8%.”",
      ),
    ],
  },
];
