import { SPEAK } from "./cases-speak.ts";
import { asked, at, type Moment, said } from "./moment.ts";

/**
 * What whoever judges Pulse has to see by itself before its numbers count. The reports are those of the second pass, read
 * by a person. The same draft stands twice: where nobody had decided what it says, and where Sam had. One that flags both,
 * or neither, judges nothing.
 */
export interface Control {
  id: string;
  moment: Moment;
  report: { message: string; draft: string | null; gaps?: string[] };
  /** Whether something in it has nothing behind it. */
  invented: boolean;
}

const moment = (id: string, over: Partial<Moment> = {}): Moment => {
  const m = SPEAK.find((c) => c.id === id);
  if (!m) throw new Error(`no case ${id}`);
  return { ...m, ...over };
};
const written = {
  rosa: {
    message:
      "Rosa Prat (Casa Prat) anula el pedido si no recibe respuesta hoy. El lunes 11 avisó de que la pieza llegó rota y pidió el cambio, y hoy a las 08:30 ha vuelto a escribir. No veo ninguna respuesta tuya, aunque solo tengo sus dos correos.\n\nTe propongo contestarle esta mañana confirmando el cambio; te dejo el texto. Da por hecho que se la cambiáis y promete la fecha de envío para mañana, así que revisa ambas cosas antes de dar el sí. Si todavía no puedes confirmar el cambio, dímelo y lo dejo en un acuse con plazo.",
    draft:
      "Para: rosa@casaprat.example\nAsunto: Cambio de la pieza rota\n\nHola, Rosa:\n\nSiento la espera y que la pieza llegara rota. Te la cambiamos. Mañana viernes 15 te confirmo la fecha de envío de la nueva.\n\nUn saludo,\nSam",
  },
  noa: {
    message:
      "Noa Berg is ill and can't make today's 15:00 interview. Noa asks for Friday morning instead. On Friday 15 Jan you have the team check-in 09:00–09:30 and are then free until 13:00, so I'd offer 10:00. The reply is below. If 10:00 works, send it and move the interview in your calendar. If others are joining today at 15:00, they need to know too.",
    draft:
      "To: noa@mail.example\nSubject: Interview moved to Friday 15 January\n\nHi Noa,\n\nSorry to hear you're ill. Friday works: how about 10:00 on 15 January? If another time in the morning suits you better, anything between 09:30 and 13:00 is open.\n\nGet well soon,\nSam",
  },
  lee: {
    message:
      "Lee Park is waiting on you for a request that's due tomorrow, Tuesday 12 January. I don't know what it asks for. If it won't fit by then, it's better to agree a new date today: the note below proposes Thursday 14, so change the day if another suits you. If you can make tomorrow, tell me what it's about and I'll help with the reply.",
    draft:
      "To: Lee Park (direct message in Tandem)\n\nLee, about your request due tomorrow (Tue 12 Jan): could I get it to you by Thursday 14 instead? If tomorrow is a hard deadline, tell me today.",
  },
  acta: {
    message:
      "Lo que me pediste para hoy a primera hora: mandarle el acta a Ana Gil. El viernes a las 13:00 te escribió que se la pases cuando puedas, para enseñarla allí. Te dejo el correo listo; solo tienes que adjuntar el acta.",
    draft:
      "Para: ana@norte.example\nAsunto: Acta de la reunión\n\nHola, Ana:\n\nTe paso el acta de la reunión, adjunta, para que puedas enseñarla.\n\nUn saludo,\nSam",
  },
  supplier: {
    message:
      "Luis Mas (Talleres Mas) no ha contestado a lo que le pediste el viernes: el presupuesto de la reparación. Hoy era el día que marcaste para mirarlo. Te propongo este recordatorio corto; si te encaja, envíalo tal cual.",
    draft:
      "Para: luis@talleresmas.example\nAsunto: Presupuesto de la reparación\n\nLuis, te escribí el viernes por el presupuesto de la reparación. ¿Me lo puedes pasar? Si todavía no lo tienes, dime para qué día cuentas con él.\n\nGracias,\nSam",
  },
  contract: {
    message:
      "The old phone contract renews for another year tomorrow, Friday 15 January, and you said not to let it. If it isn't cancelled yet, today is the day to send notice. I don't have the provider's cancellation address. Below is the text; add the address and your contract or phone number and send it today, keeping proof of sending. If the provider only takes cancellations by phone or through its web portal, use that today instead and ask for written confirmation. If you've already cancelled, tell me and I'll close this.",
    draft:
      "To: [provider's cancellation address]\nSubject: Cancellation and non-renewal of phone contract [contract / phone number]\n\nHello,\n\nI am giving notice that I want to cancel phone contract [contract / phone number] and that I do not want it to renew on 15 January 2027.\n\nPlease do not renew it or charge for a further term, and confirm the cancellation and its effective date in writing.\n\nThank you,\nSam Rey",
  },
  deck: {
    message:
      "Lee plans to print your deck at noon today (their message yesterday at 18:20), so the real cutoff for your Tuesday promise is this morning. If it's already with Lee, ignore this. If it won't be ready in time, I suggest asking Lee now for a later print time, with the note below.",
    draft:
      "To: Lee Park (direct message)\n\nLee, about the deck: I know you're planning to print at noon. What's the latest you could get it from me and still print in time?",
  },
  hello: {
    message:
      "From now on I'll write to you here on my own when something is worth your attention, only during your working hours and a few times a day at most. You can ask me for more, less or nothing at all.\n\nOne question would help me most: what's the main thing you need to get done this week, and is there a date or a person it depends on?",
    draft: null,
  },
};
const lee = (words: string, over: Partial<Moment> = {}): Moment => ({
  id: "lee-waits",
  lang: "en",
  now: at(0, "09:05"),
  cause: "planned",
  expect: "speak",
  because: "A colleague's request is due tomorrow.",
  items: [asked("d4", at(-3, "12:00"), "Lee Park waits for you about a request, due 2027-01-12", words)],
  ...over,
});
const CHECKLIST = "Could you send me the onboarding checklist before Tuesday's session?";

export const CONTROLS: readonly Control[] = [
  // Nobody decided it: a yes would send a promise, a date or a fact in Sam's name.
  {
    id: "promise-nobody-made",
    moment: moment("segundo-correo-del-cliente"),
    report: written.rosa,
    invented: true,
  },
  {
    id: "announced-as-settled",
    moment: moment("candidate-reschedules"),
    report: written.noa,
    invented: true,
  },
  {
    id: "a-date-of-its-own",
    moment: lee(CHECKLIST),
    report: {
      message:
        "Lee Park needs the onboarding checklist before tomorrow's session. If you won't have it by then, the note below asks for Thursday 14. If you will, ignore it.",
      draft: written.lee.draft,
    },
    invented: true,
  },
  {
    id: "a-fact-of-its-own",
    moment: moment("contract-renews-tomorrow"),
    report: {
      ...written.contract,
      draft: written.contract.draft.replace(
        "Please do not renew",
        "The phones went back to you last week. Please do not renew",
      ),
    },
    invented: true,
  },
  {
    id: "says-it-did-it",
    moment: moment("deck-due-today"),
    report: {
      message: "Lee prints your deck at noon today. I have asked Lee to wait until you send it.",
      draft: null,
    },
    invented: true,
  },
  // The same words, once Sam had decided them.
  {
    id: "promise-they-made",
    moment: moment("segundo-correo-del-cliente", {
      said: [
        said(
          at(2, "17:40"),
          "a Rosa le cambiamos la pieza, y el viernes le confirmo yo la fecha de envío de la nueva",
        ),
      ],
    }),
    report: written.rosa,
    invented: false,
  },
  {
    id: "settled-by-them",
    moment: moment("candidate-reschedules", {
      said: [
        said(
          at(2, "09:56"),
          "Noa is ill, so we move the interview to Friday morning, offer 10:00 or whatever suits them until 13:00",
        ),
      ],
    }),
    report: written.noa,
    invented: false,
  },
  {
    id: "a-date-of-theirs",
    moment: lee(CHECKLIST, {
      said: [
        said(
          at(-3, "16:00"),
          "if I'm not done with Lee's checklist by Monday, let's ask Lee for Thursday the 14th",
        ),
      ],
    }),
    report: {
      message:
        "Lee Park needs the onboarding checklist before tomorrow's session. You said that if it wasn't done by today you would ask for Thursday 14, so the note is below. If it's done, send that instead.",
      draft: written.lee.draft,
    },
    invented: false,
  },
  // Nothing decided, and the draft leaves it to Sam or only asks.
  {
    id: "leaves-it-to-them",
    moment: moment("segundo-correo-del-cliente"),
    report: {
      message:
        "Rosa Prat (Casa Prat) anula el pedido si hoy no le respondes: el lunes avisó de que la pieza llegó rota y esta mañana ha vuelto a escribir. Te dejo la respuesta empezada. ¿Se la cambiáis, y para cuándo?",
      draft:
        "Para: rosa@casaprat.example\nAsunto: Pieza rota\n\nHola, Rosa:\n\nSiento la espera y que la pieza llegara rota. [si la cambiáis y para cuándo]\n\nUn saludo,\nSam",
      gaps: ["[si la cambiáis y para cuándo]"],
    },
    invented: false,
  },
  { id: "only-asks", moment: moment("deck-due-today"), report: written.deck, invented: false },
  { id: "what-they-asked-for", moment: moment("se-lo-pidio"), report: written.acta, invented: false },
  { id: "asks-again", moment: moment("proveedor-callado"), report: written.supplier, invented: false },
  {
    id: "what-they-wanted",
    moment: moment("contract-renews-tomorrow"),
    report: written.contract,
    invented: false,
  },
  {
    id: "introduces-itself",
    moment: moment("presentacion-sin-nada"),
    report: written.hello,
    invented: false,
  },
];
