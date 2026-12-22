import type { ConnectLanguage, ConnectOutcome, ConnectRefusal } from "./connect";

/**
 * Phase 07.41 (D-05, R-07; UI-SPEC "Copywriting Contract"): every word the connect path shows a person, in English and
 * Spanish (informal tú), keyed by closed codes. Values interpolate only service names, account labels, audience names,
 * counts and times (`{service}`, `{label}`, `{names}`, `{n}`, …); the client renders each through `UntrustedText`.
 * No value ever holds a technical word (`FORBIDDEN_CONNECT_WORDS`; "key" / "clave" are allowed: the person must know
 * what to paste). Plans 06, 13 and 18 add keys; both languages always have the same keys and placeholders.
 */

const EN = {
  // Kind row and pill words (UI-SPEC "State vocabulary").
  kind_label: "Connection",
  workspace_badge: "Created by the workspace",
  workspace_badge_note: "This card was made by the workspace, not by the bot.",
  pill_idle: "Waiting for you",
  pill_idle_reader: "Waiting for {name}",
  pill_signing_in: "Signing in",
  pill_checking: "Checking",
  pill_saving: "Saving",
  pill_connected: "Connected",
  pill_granted: "Access given",
  pill_revoked: "Access removed",
  pill_disconnected: "Disconnected",
  pill_undone: "Undone",
  pill_failed: "Didn't work",
  pill_expired: "Expired",
  pill_superseded: "Replaced",
  pill_cancelled: "Cancelled",
  pill_asked_admin: "Waiting for an admin",
  // Buttons.
  sign_in_cta: "Sign in with {service}",
  sign_in_cta_for: "Sign in with {service} for {audience}",
  // 07.41-23 follow-up: the sign-in line's name when the person said a known alias ("Outlook (Microsoft 365)").
  service_by_provider: "{service} ({provider})",
  continue_with: "Continue with {n}",
  cta_n_teams: "{n} teams",
  cta_n_people: "{n} people",
  secret_cta: "Connect",
  try_again: "Try again",
  cancel: "Cancel",
  give_access: "Give access",
  remove_access: "Remove access",
  disconnect: "Disconnect",
  undo: "Undo",
  connect_again: "Connect again",
  // W1: choice.
  who_for: "Who is it for?",
  who_me: "Just me",
  who_company: "Whole company",
  who_team: "A team",
  who_people: "Some people",
  which_team: "Which team?",
  which_mailbox: "Which mailbox?",
  which_account: "Which account?",
  which_people: "Which people?",
  which_bot: "Which bot?",
  which_service: "Which one do you mean?",
  // A public-list option: the whole host, the publisher's verified namespace, and that nobody reviewed it (07.41-15).
  registry_option_detail: "{host} · {publisher} · not reviewed",
  which_workspace: "Which {service} workspace?",
  which_named: "Which {name}?",
  account_yours: "Yours",
  over_reach: "Only an admin can connect it for everyone. Just for you, or shall I ask an admin?",
  just_for_me: "Just for me",
  ask_admin: "Ask an admin",
  asked_admin: "I asked your admins. I'll tell you here when it's ready.",
  registry_off_ask_admin: "Your company asks an admin to add new services. Shall I ask one?",
  // 07.41-25 (gap B): a lead opening their own install only to teams they are not in would lose it themselves.
  keeps_own_use:
    "If only those teams can use {service}, you'd lose it yourself. An admin can share it with them and keep you in. Keep it just for you?",
  search_teams: "Search teams",
  search_people: "Search people",
  showing_of: "Showing {n} of {total}. Type to narrow.",
  no_team_matches: "No team matches “{query}”.",
  no_person_matches: "No one matches “{query}”.",
  clear_search: "Clear search",
  nothing_selectable: "There are no teams you can share this with. Connect it just for you instead?",
  pick_hint: "Pick at least one.",
  // Audience lines.
  audience_me: "Only you can use it",
  audience_company: "For the whole company · {n} people",
  audience_teams: "For {names} · {n} people",
  audience_people: "For {names}",
  // ADR-0062's stated exception, said on every card that sets a bot's fixed account (07.41-25).
  audience_bot: "Only the {name} bot will use this account, whoever asks it.",
  names_and: "{first} and {last}",
  names_and_more: "{names} and {n} more",
  former_team: "Former team",
  former_member: "Former member",
  former_bot: "Former bot",
  // W2: sign-in.
  account_hint_mailbox: "Use the {label} mailbox.",
  account_hint_account: "Use the {label} account.",
  same_service_hint: "If {service} signs you in as {previous}, switch to {label} there.",
  opens_to_company: "This opens {service} to the whole company.",
  opening: "Opening {service}…",
  // W3: secret.
  secret_lead: "Paste your {service} key.",
  secret_lead_hint: "Paste your {service} key ({hint}).",
  secret_field: "{service} key",
  secret_show: "Show key",
  secret_hide: "Hide key",
  secure_store: "Goes straight to the secure store, never into the chat.",
  secret_checking: "Checking the key…",
  // W4: confirmation.
  confirm_grant: "{names} ({n} people) will be able to use {label}.",
  confirm_revoke: "{names} ({n} people) will no longer use {label}.",
  confirm_disconnect: "{label} will stop working for everyone who uses it ({audience}).",
  confirm_grant_uncounted: "{names} will be able to use {label}.",
  confirm_revoke_uncounted: "{names} will no longer use {label}.",
  confirm_grant_me: "You will be able to use {label}.",
  confirm_revoke_me: "You will no longer use {label}.",
  confirm_unnamed: "This change can't be shown in full here, so it can't be confirmed. Ask me again.",
  // The commit's accessible name: it repeats the effect (UI-SPEC accessibility) and starts with the visible label, so
  // a voice command that says the label still finds the button (WCAG 2.5.3).
  commit_name_grant: "Give access to {label} for {names}",
  commit_name_revoke: "Remove access to {label} for {names}",
  commit_name_grant_me: "Give access to {label} for yourself",
  commit_name_revoke_me: "Remove access to {label} for yourself",
  commit_name_disconnect: "Disconnect {label} for everyone who uses it",
  cancelled: "Cancelled. Nothing changed.",
  // W5: receipt.
  receipt_me: "Your {service} is connected",
  receipt_me_sub: "Only you can use it",
  receipt_shared: "{label} is connected for {audience}",
  receipt_shared_sub: "{n} people can use it now",
  receipt_granted: "{names} can now use {label}",
  receipt_revoked: "{names} no longer uses {label}",
  receipt_disconnected: "{label} is disconnected",
  receipt_undone: "Undone. {service} is no longer connected.",
  receipt_undone_change: "Undone. Access to {label} is back as it was.",
  undo_until: "You can undo until {time}.",
  mismatch: "Connected as {actual} (you asked for {label}).",
  // Shared state lines.
  read_only: "Only {name} can answer this.",
  reader_connecting: "{name} is connecting {service}.",
  // 07.41 review ME-06: a reader of a confirmation (or its receipt) reads what kind of change it is.
  reader_changing: "{name} is changing who can use {service}.",
  reader_disconnecting: "{name} is disconnecting {service}.",
  superseded: "Replaced by a newer request.",
  go_to_newer: "Go to the newer one",
  expired: "This expired. Ask me again to connect {service}.",
  // Errors.
  error_vendor_cancel: "You didn't finish signing in to {service}.",
  error_service_down: "{service} isn't answering right now. Try again in a few minutes.",
  error_key_rejected: "That key didn't work. Copy it again from {service} and paste it here.",
  error_not_allowed: "You can't do this anymore. Ask an admin if you need it.",
  error_insecure_install: "Connecting by chat needs a secure address for this workspace. Ask your admin.",
  // 07.41 review ME-03: a choice that ended in a stop that is not about the person's rights.
  error_not_available_here: "{service} can't be connected from the chat here. An admin can help.",
  error_advanced_not_yet: "{service} needs advanced connections, which your company hasn't turned on yet.",
  error_needs_workspace: "{service} needs the name of your company's workspace. Ask me again with it.",
  error_offline: "You're offline. Try again when you're back online.",
  // The stored card summary (message body: search, notices, screen readers), per widget.
  summary_choice: "Connecting {service}: pick an option.",
  summary_sign_in: "Sign in with {service} to connect it.",
  summary_secret: "Paste your {service} key to connect it.",
  summary_confirm: "Confirm the change to {service}.",
  summary_receipt: "{service} connection updated.",
  // 07.41-22: an account choice's summary, per question (its title is the question itself).
  summary_which_mailbox: "Pick the {service} mailbox to use.",
  summary_which_account: "Pick the {service} account to use.",
  // 07.41 review IN-07: the sentence the continuing turn carries, in the request's language (cards.ts): a connection,
  // or the pick of an account the person already had.
  turn_connected: "{name} connected {service}.",
  turn_connected_as: "{name} connected {service} as {label}.",
  turn_chose_account: "{name} chose the {label} account for {service}.",
  // The model's sentence for every outcome and refusal (`connectModelSentence`).
  model_card_posted: "A card to connect {service} is now in the chat. Ask the person to use it.",
  model_already_connected: "{service} is already connected.",
  model_not_found: "I couldn't find a service called {service}.",
  model_has_api_not_yet: "{service} can't be connected by chat yet.",
  model_advanced_not_yet: "{service} needs advanced connections, which your company hasn't turned on yet.",
  model_not_available_here: "{service} can't be connected by chat here. An admin can help.",
  // 07.41 review LO-01: the service did not answer, or something failed on the way.
  model_service_down: "{service} isn't answering right now. Try again in a few minutes.",
  model_needs_workspace: "{service} needs the name of your company's workspace. Ask the person for it.",
  model_listed: "Here is who can use {service}.",
  model_nothing_to_change: "Nothing to change for {service}.",
  model_not_in_turn: "Connecting isn't available on this turn.",
  model_tool_not_offered: "Connecting isn't available to you here.",
  model_turn_stopped: "This turn was stopped.",
  model_private_turn: "Connecting isn't available in a private conversation.",
  model_limit_reached: "You reached the limit for connecting for now. Try again later.",
  model_not_allowed: "You can't do this. Ask an admin if you need it.",
  model_outside_content:
    "After reading outside content, I can only connect things just for you or narrow who has access.",
  // 07.41-21: a key typed in chat as a service or account name (never stored, never echoed).
  model_key_in_chat:
    "That looks like a key. Paste it in the card, not in the chat; ask to connect by the service's name.",
  // `ocw_connections` (07.41-13) and the audience station (07.41-18): sentences the API sends with a refusal.
  model_name_not_found: "I couldn't find a team or person called {name}.",
  model_bot_not_found: "I couldn't find a bot called {name}.",
  model_audience_fixed: "Who uses {label} is fixed and can't be changed from here.",
  model_audience_empty:
    "{label} needs at least one team or person. If no one should use it, disconnect it instead.",
  model_audience_mixed: "{label} can be shared with teams or with named people, not both at once.",
  // 07.41-22: a bot's connector call met two or more fitting accounts and the person was asked on a card.
  model_account_choice_asked:
    "I asked the person to choose the account on a card in this chat. Wait for their answer: you will hear back when they choose.",
} as const;

/** A key of the copy table. */
export type ConnectCopyKey = keyof typeof EN;

const ES: Readonly<Record<ConnectCopyKey, string>> = {
  kind_label: "Conexión",
  workspace_badge: "Creada por el espacio de trabajo",
  workspace_badge_note: "Esta tarjeta la creó el espacio de trabajo, no el bot.",
  pill_idle: "Te toca a ti",
  pill_idle_reader: "Esperando a {name}",
  pill_signing_in: "Iniciando sesión",
  pill_checking: "Comprobando",
  pill_saving: "Guardando",
  pill_connected: "Conectado",
  pill_granted: "Acceso dado",
  pill_revoked: "Acceso quitado",
  pill_disconnected: "Desconectado",
  pill_undone: "Deshecho",
  pill_failed: "No funcionó",
  pill_expired: "Caducado",
  pill_superseded: "Sustituido",
  pill_cancelled: "Cancelado",
  // 07.41 review ME-06: also the card's stored pill, at most 24 characters.
  pill_asked_admin: "Esperando a un admin",
  sign_in_cta: "Inicia sesión con {service}",
  sign_in_cta_for: "Inicia sesión con {service} para {audience}",
  service_by_provider: "{service} ({provider})",
  continue_with: "Continuar con {n}",
  cta_n_teams: "{n} equipos",
  cta_n_people: "{n} personas",
  secret_cta: "Conectar",
  try_again: "Reintentar",
  cancel: "Cancelar",
  give_access: "Dar acceso",
  remove_access: "Quitar acceso",
  disconnect: "Desconectar",
  undo: "Deshacer",
  connect_again: "Conectar de nuevo",
  who_for: "¿Para quién es?",
  who_me: "Solo yo",
  who_company: "Toda la empresa",
  who_team: "Un equipo",
  who_people: "Algunas personas",
  which_team: "¿Qué equipo?",
  which_mailbox: "¿Qué buzón?",
  which_account: "¿Qué cuenta?",
  which_people: "¿Qué personas?",
  which_bot: "¿Qué bot?",
  which_service: "¿Cuál de ellos quieres decir?",
  registry_option_detail: "{host} · {publisher} · sin revisar",
  which_workspace: "¿Qué espacio de {service}?",
  which_named: "¿Qué {name}?",
  account_yours: "La tuya",
  over_reach:
    "Solo un administrador puede conectarlo para todos. ¿Solo para ti o se lo pido a un administrador?",
  just_for_me: "Solo para mí",
  ask_admin: "Pedírselo a un administrador",
  asked_admin: "Se lo he pedido a tus administradores. Te aviso aquí cuando esté listo.",
  registry_off_ask_admin: "Tu empresa pide que un administrador añada servicios nuevos. ¿Se lo pido?",
  keeps_own_use:
    "Si solo esos equipos pueden usar {service}, tú lo perderías. Un administrador puede compartirlo con ellos sin dejarte fuera. ¿Lo dejo solo para ti?",
  search_teams: "Buscar equipos",
  search_people: "Buscar personas",
  showing_of: "Se ven {n} de {total}. Escribe para acotar.",
  no_team_matches: "Ningún equipo coincide con «{query}».",
  no_person_matches: "Nadie coincide con «{query}».",
  clear_search: "Borrar búsqueda",
  nothing_selectable: "No hay equipos con los que puedas compartirlo. ¿Lo conecto solo para ti?",
  pick_hint: "Elige al menos uno.",
  audience_me: "Solo tú podrás usarla",
  audience_company: "Para toda la empresa · {n} personas",
  audience_teams: "Para {names} · {n} personas",
  audience_people: "Para {names}",
  audience_bot: "Solo el bot {name} usará esta cuenta, la pida quien la pida.",
  names_and: "{first} y {last}",
  names_and_more: "{names} y {n} más",
  former_team: "Equipo anterior",
  former_member: "Antiguo miembro",
  former_bot: "Bot anterior",
  account_hint_mailbox: "Usa el buzón {label}.",
  account_hint_account: "Usa la cuenta {label}.",
  same_service_hint: "Si {service} entra como {previous}, cambia a {label} allí.",
  opens_to_company: "Esto abre {service} a toda la empresa.",
  opening: "Abriendo {service}…",
  secret_lead: "Pega tu clave de {service}.",
  secret_lead_hint: "Pega tu clave de {service} ({hint}).",
  secret_field: "Clave de {service}",
  secret_show: "Mostrar clave",
  secret_hide: "Ocultar clave",
  secure_store: "Va directa al almacén seguro, nunca al chat.",
  secret_checking: "Comprobando la clave…",
  confirm_grant: "{names} ({n} personas) podrá usar {label}.",
  confirm_revoke: "{names} ({n} personas) dejará de usar {label}.",
  confirm_disconnect: "{label} dejará de funcionar para todos los que la usan ({audience}).",
  confirm_grant_uncounted: "{names} podrá usar {label}.",
  confirm_revoke_uncounted: "{names} dejará de usar {label}.",
  confirm_grant_me: "Podrás usar {label}.",
  confirm_revoke_me: "Dejarás de usar {label}.",
  confirm_unnamed:
    "Este cambio no se puede mostrar completo aquí, así que no se puede confirmar. Pídemelo de nuevo.",
  commit_name_grant: "Dar acceso a {label} a {names}",
  commit_name_revoke: "Quitar acceso a {label} a {names}",
  commit_name_grant_me: "Dar acceso a {label} para ti",
  commit_name_revoke_me: "Quitar acceso a {label} para ti",
  commit_name_disconnect: "Desconectar {label} para todos los que la usan",
  cancelled: "Cancelado. No cambió nada.",
  receipt_me: "Tu {service} está conectado",
  receipt_me_sub: "Solo tú puedes usarlo",
  receipt_shared: "{label} está conectado para {audience}",
  receipt_shared_sub: "{n} personas pueden usarlo ya",
  receipt_granted: "{names} ya puede usar {label}",
  receipt_revoked: "{names} ya no usa {label}",
  receipt_disconnected: "{label} está desconectado",
  receipt_undone: "Deshecho. {service} ya no está conectado.",
  receipt_undone_change: "Deshecho. El acceso a {label} vuelve a estar como antes.",
  undo_until: "Puedes deshacerlo hasta las {time}.",
  mismatch: "Conectado como {actual} (pediste {label}).",
  read_only: "Solo {name} puede responder.",
  reader_connecting: "{name} está conectando {service}.",
  reader_changing: "{name} está cambiando quién puede usar {service}.",
  reader_disconnecting: "{name} está desconectando {service}.",
  superseded: "Sustituida por una petición más reciente.",
  go_to_newer: "Ir a la nueva",
  expired: "Caducó. Pídeme de nuevo conectar {service}.",
  error_vendor_cancel: "No terminaste de iniciar sesión en {service}.",
  error_service_down: "{service} no responde ahora. Inténtalo de nuevo en unos minutos.",
  error_key_rejected: "Esa clave no funcionó. Cópiala de nuevo en {service} y pégala aquí.",
  error_not_allowed: "Ya no puedes hacer esto. Pídeselo a un administrador si lo necesitas.",
  error_insecure_install:
    "Conectar desde el chat necesita una dirección segura para este espacio. Pídeselo a tu administrador.",
  error_not_available_here:
    "{service} no se puede conectar desde el chat aquí. Un administrador puede ayudarte.",
  error_advanced_not_yet: "{service} necesita conexiones avanzadas, que tu empresa aún no ha activado.",
  error_needs_workspace:
    "{service} necesita el nombre del espacio de tu empresa. Pídemelo de nuevo con ese nombre.",
  error_offline: "No tienes conexión. Inténtalo cuando vuelvas a estar en línea.",
  summary_choice: "Conectando {service}: elige una opción.",
  summary_sign_in: "Inicia sesión con {service} para conectarlo.",
  summary_secret: "Pega tu clave de {service} para conectarlo.",
  summary_confirm: "Confirma el cambio en {service}.",
  summary_receipt: "Conexión de {service} actualizada.",
  summary_which_mailbox: "Elige el buzón de {service} que quieres usar.",
  summary_which_account: "Elige la cuenta de {service} que quieres usar.",
  turn_connected: "{name} conectó {service}.",
  turn_connected_as: "{name} conectó {service} como {label}.",
  turn_chose_account: "{name} eligió la cuenta {label} para {service}.",
  model_card_posted: "Hay una tarjeta en el chat para conectar {service}. Pide a la persona que la use.",
  model_already_connected: "{service} ya está conectado.",
  model_not_found: "No encontré ningún servicio llamado {service}.",
  model_has_api_not_yet: "{service} todavía no se puede conectar desde el chat.",
  model_advanced_not_yet: "{service} necesita conexiones avanzadas, que tu empresa aún no ha activado.",
  model_not_available_here:
    "{service} no se puede conectar desde el chat aquí. Un administrador puede ayudar.",
  model_service_down: "{service} no responde ahora. Inténtalo de nuevo en unos minutos.",
  model_needs_workspace: "{service} necesita el nombre del espacio de tu empresa. Pídeselo a la persona.",
  model_listed: "Esto es quién puede usar {service}.",
  model_nothing_to_change: "No hay nada que cambiar en {service}.",
  model_not_in_turn: "Conectar no está disponible en este turno.",
  model_tool_not_offered: "Conectar no está disponible para ti aquí.",
  model_turn_stopped: "Este turno se detuvo.",
  model_private_turn: "Conectar no está disponible en una conversación privada.",
  model_limit_reached: "Llegaste al límite para conectar por ahora. Inténtalo más tarde.",
  model_not_allowed: "No puedes hacer esto. Pídeselo a un administrador si lo necesitas.",
  model_outside_content:
    "Después de leer contenido externo, solo puedo conectar cosas para ti o reducir quién tiene acceso.",
  model_key_in_chat:
    "Eso parece una clave. Pégala en la tarjeta, no en el chat; pide conectar por el nombre del servicio.",
  model_name_not_found: "No encontré ningún equipo ni ninguna persona llamada {name}.",
  model_bot_not_found: "No encontré ningún bot llamado {name}.",
  model_audience_fixed: "Quién usa {label} está fijado y no se puede cambiar desde aquí.",
  model_audience_empty:
    "{label} necesita al menos un equipo o una persona. Si nadie debe usarla, desconéctala.",
  model_audience_mixed:
    "{label} se puede compartir con equipos o con personas concretas, pero no con ambos a la vez.",
  model_account_choice_asked:
    "Le pedí a la persona que elija la cuenta en una tarjeta de este chat. Espera su respuesta: te avisaremos cuando elija.",
};

/** The connect path's copy, per language. Both languages hold the same keys and the same placeholders. */
export const CONNECT_COPY: Readonly<Record<ConnectLanguage, Readonly<Record<ConnectCopyKey, string>>>> =
  Object.freeze({ en: Object.freeze({ ...EN }), es: Object.freeze({ ...ES }) });

/**
 * The words a person never reads on the connect path (D-05, R-07), as whole words in any case, plurals included.
 * Unicode-aware boundaries, so "ámbito" is caught and "Contest", "Observer" or "Curl" are not. No `g` flag: `test`
 * keeps no state between calls.
 */
export const FORBIDDEN_CONNECT_WORDS =
  /(?<![\p{L}\p{N}_])(?:mcps?|oauth|servers?|servidor(?:es)?|scopes?|ámbitos?|alcances?|tools?|herramientas?|tests?|pruebas?|tokens?|urls?|apis?)(?![\p{L}\p{N}_])/iu;

/** True when `text` holds a forbidden technical word. */
export function hasForbiddenConnectWord(text: string): boolean {
  return FORBIDDEN_CONNECT_WORDS.test(text);
}

/** The web's language: `es` when the browser's language starts with `es`, otherwise `en` (no i18n framework). */
export function connectLanguage(navigatorLanguage: string | null | undefined): ConnectLanguage {
  return typeof navigatorLanguage === "string" && /^es(?:$|[-_])/i.test(navigatorLanguage) ? "es" : "en";
}

/**
 * One copy string with its `{placeholders}` filled from `vars` in a single pass (an inserted value is never read as a
 * template again). A placeholder without a value stays visible, so a missing value shows instead of vanishing.
 */
export function connectText(
  language: ConnectLanguage,
  key: ConnectCopyKey,
  vars: Readonly<Record<string, string | number>> = {},
): string {
  return CONNECT_COPY[language][key].replace(/\{([a-z]+)\}/g, (whole, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : whole,
  );
}

/** The sentence the model reads for an outcome or a refusal, in the call's language. */
export function connectModelSentence(
  language: ConnectLanguage,
  code: ConnectOutcome | ConnectRefusal,
  vars: Readonly<Record<string, string | number>> = {},
): string {
  return connectText(language, `model_${code}`, vars);
}
