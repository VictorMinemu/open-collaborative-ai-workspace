import { type ConnectLanguage, connectLanguage } from "@ocw/contracts";

/**
 * Phase 35 (UI-SPEC § Copywriting, "Stage" and "Strip and chat"): every new string of the onboarding stage, the strip's
 * resume link and the chat-finish toast, in Spanish and English. `{agent}`, `{n}` and `{text}` are filled by the caller
 * with `connectText` from `@ocw/contracts` (one pass; an agent's name is plain text). The activity line is the API's own
 * label and has no row here. The hero's old success toast was removed with this phase (UI-SPEC § 3.1).
 */
const es = {
  title: "Preparar tu Alter",
  exit: "Salir",
  exitLabel: "Salir y seguir más tarde",
  conversation: "Ver conversación",
  progressLabel: "Progreso de la entrevista",
  progressRunning: "Entrevista en curso",
  progressDone: "Entrevista terminada",
  placeholder: "Escribe o dicta tu respuesta",
  earlier: "Ver {n} mensajes anteriores",
  echo: "Tú · {text}",
  echoFailed: "No se ha enviado.",
  echoRetry: "Reintentar envío",
  typing: "{agent} está escribiendo…",
  skip: "Saltar la entrevista",
  skipBusy: "Saltando…",
  skipToast: "Entrevista saltada. Escribe /perfil cuando quieras retomarla.",
  skipFailed: "No he podido saltar la entrevista. Inténtalo de nuevo.",
  endedToast: "La entrevista ha terminado. Escribe /perfil cuando quieras retomarla.",
  loading: "Cargando la entrevista…",
  waitingHeading: "{agent} se está preparando",
  waitingBody: "Suele tardar menos de un minuto. Puedes esperar aquí o salir y volver luego.",
  waitingSlow: "Está tardando más de lo normal. Puedes salir: la entrevista te esperará.",
  loadError: "No he podido cargar la entrevista.",
  loadRetry: "Reintentar la carga",
  openChat: "Abrir el chat",
  unavailable: "{agent} no puede responder ahora mismo. En el chat verás el motivo.",
  offline: "Estás sin conexión. Inténtalo cuando vuelvas a tenerla.",
  completionHeading: "{agent} ya te conoce",
  completionBodyTour: "Te llevo al chat y te enseño dónde está cada cosa.",
  completionBody: "Te llevo al chat.",
  completionStatus: "Perfil guardado. Abriendo el chat.",
  drawerTitle: "Conversación con {agent}",
  drawerDescription: "Solo tú puedes leerla.",
  drawerOpenInChat: "Abrir en el chat",
  drawerClose: "Cerrar conversación",
  stripResume: "Seguir donde lo dejé",
  stripResumeShort: "Seguir",
  chatFinishToast: "Perfil guardado. ¿Te enseño dónde está cada cosa?",
  chatFinishAction: "Ver tutorial",
} as const;

export type StageCopyKey = keyof typeof es;

const en: Record<StageCopyKey, string> = {
  title: "Set up your Alter",
  exit: "Exit",
  exitLabel: "Exit and continue later",
  conversation: "View conversation",
  progressLabel: "Interview progress",
  progressRunning: "Interview in progress",
  progressDone: "Interview finished",
  placeholder: "Type or dictate your answer",
  earlier: "See {n} earlier messages",
  echo: "You · {text}",
  echoFailed: "Not sent.",
  echoRetry: "Retry sending",
  typing: "{agent} is writing…",
  skip: "Skip the interview",
  skipBusy: "Skipping…",
  skipToast: "Interview skipped. Type /profile any time to start it again.",
  skipFailed: "Couldn't skip the interview. Try again.",
  endedToast: "The interview has ended. Type /profile any time to start it again.",
  loading: "Loading the interview…",
  waitingHeading: "{agent} is getting ready",
  waitingBody: "This usually takes under a minute. Wait here, or exit and come back later.",
  waitingSlow: "This is taking longer than usual. You can exit; the interview will wait for you.",
  loadError: "Couldn't load the interview.",
  loadRetry: "Reload the interview",
  openChat: "Open the chat",
  unavailable: "{agent} can't answer right now. The chat shows why.",
  offline: "You're offline. Try again when you're back online.",
  completionHeading: "{agent} knows you now",
  completionBodyTour: "Taking you to the chat for a quick look around.",
  completionBody: "Taking you to the chat.",
  completionStatus: "Profile saved. Opening the chat.",
  drawerTitle: "Conversation with {agent}",
  drawerDescription: "Only you can read it.",
  drawerOpenInChat: "Open in the chat",
  drawerClose: "Close conversation",
  stripResume: "Continue where I left off",
  stripResumeShort: "Continue",
  chatFinishToast: "Profile saved. Want a quick look around?",
  chatFinishAction: "Take the tour",
};

export const STAGE_COPY: Record<ConnectLanguage, Record<StageCopyKey, string>> = { es, en };

/**
 * The stage's language: the browser's, by 34's W6 rule (Pitfall 11: never the row's locale, which the hero's create
 * leaves null). Outside a browser it is English.
 */
export function stageLanguage(): ConnectLanguage {
  return connectLanguage(typeof navigator === "undefined" ? null : navigator.language);
}
