import type { ConnectLanguage, ConnectOutcome, ConnectRefusal } from "./connect";

/**
 * Phase 07.41 (D-05, R-07; UI-SPEC "Copywriting Contract"): every word the connect path shows a person, in English and
 * Spanish (informal tú), keyed by closed codes. Values interpolate only service names, account labels, audience names,
 * counts and times (`{service}`, `{label}`, `{names}`, `{n}`, …); the client renders each through `UntrustedText`.
 * No value ever holds a technical word (`FORBIDDEN_CONNECT_WORDS`; "key" / "clave" are allowed: the person must know
 * what to paste). Plans 06, 13 and 18 add keys; both languages always have the same keys and placeholders.
 */

const EN = {
  // Advanced connections (07.43).
  summary_waiting_admin: "An admin has been asked to turn on advanced connections for {service}.",
  summary_turn_on: "Turn on advanced connections",
  advanced_title: "Advanced connections",
  advanced_waiting:
    "{service} needs advanced connections, which an admin turns on once for the whole company. I've asked {admins} and I'll tell you here when it's ready.",
  advanced_admins: "your admins",
  advanced_more: "{names} and {n} more",
  advanced_pill: "Waiting for an admin",
  advanced_cancel: "Cancel request",
  advanced_expired: "No admin turned it on in time. Ask me again whenever you want.",
  advanced_on: "Advanced connections are on.",
  advanced_ready: "{service} is ready to connect.",
  advanced_admin_single: "{requester} wants to connect {services}.",
  advanced_admin_many: "{requester} and {n} more want to connect {services}.",
  advanced_more_services: "{services} and more",
  advanced_admin_lead:
    "That needs advanced connections: a Composio account for the whole company, free or paid. Turn it on?",
  advanced_disclosure: "These accounts are kept by Composio and count against your company's Composio plan.",
  advanced_start: "Turn it on",
  advanced_later: "Not now",
  advanced_still: "Still waiting: {n} people. You can turn it on here or from Approvals.",
  advanced_still_one: "Still waiting: 1 person. You can turn it on here or from Approvals.",
  advanced_setup:
    "1. Create the account at composio.dev (opens in a new tab). 2. Paste the key it shows you here.",
  advanced_field: "Composio key",
  advanced_submit: "Turn on for the company",
  advanced_off_note: "Turning it off later deletes the key here. The accounts stay in your Composio.",
  advanced_done: "Advanced connections are on",
  advanced_done_line: "I told {requester}. {service} and many more services now connect in one tap.",
  advanced_by: "Turned on by {name}",
  advanced_closed: "Nobody is waiting for it anymore.",
  advanced_inbox_meta: "{n} people waiting · since {date}",
  advanced_inbox_one: "1 person waiting · since {date}",
  advanced_open: "Open",
  advanced_open_settings: "Open Settings",
  advanced_web: "Turn this on in Settings on the web.",
  advanced_settings_disclosure: "They can't be exported: if you stop using Composio, people sign in again.",
  advanced_settings_lead:
    "Let people connect services that need a registered app, with one Composio account for the whole company.",
  advanced_settings_on: "On",
  advanced_settings_off: "Off",
  advanced_settings_needs_key: "Needs a new key",
  advanced_settings_unavailable: "Not available on this {host}",
  advanced_settings_waiting: "{n} people are waiting for {services}",
  advanced_settings_one: "1 person is waiting for {services}",
  advanced_settings_replace: "Replace key",
  advanced_settings_turn_off: "Turn off",
  advanced_settings_confirm: "Turn off advanced connections?",
  advanced_settings_it: "Prefer your company's own app for a service? Add it in the list above.",
  advanced_settings_cancel: "Cancel",
  advanced_error: "Something went wrong. Try again.",
  // Kind row and pill words (UI-SPEC "State vocabulary").
  kind_label: "Connection",
  workspace_badge: "Created by the workspace",
  workspace_badge_note: "This card was made by the workspace, not by the bot.",
  pill_idle: "Waiting for you",
  pill_idle_reader: "Waiting for {name}",
  pill_signing_in: "Signing in",
  pill_checking: "Checking",
  pill_saving: "Saving",
  pill_chosen: "Choice saved",
  pill_saved: "Account saved",
  tools_unavailable:
    "Account saved. We couldn't check what {service} can do. Ask an admin to check the connection.",
  private_reads: "In private chats, your personal assistant can read the data you allow.",
  choice_saved: "Choice saved for {service}.",
  pill_connected: "Connected",
  api_host: "Your key is sent only to {host}.",
  api_sign_in: "Signing in gives access to {host}.",
  api_key_check: "To check your key, this is read once before saving:",
  api_sign_in_at: "The sign-in itself goes to {host}.",
  api_permissions: "Permissions it asks for: {n}",
  api_permissions_none: "It names no permissions: the service decides which ones it gives.",
  api_permission_new: "New",
  api_permissions_all: "Show all {n}",
  api_reads: "Reads data: {n}",
  api_writes: "Changes data: {n}",
  api_partial: "It covers {n} of the {total} actions in the service's documentation.",
  api_confirm: "I checked: {host} is the right address, and this is who it is for.",
  api_confirm_all: "I checked: {host} are the right addresses, and this is who it is for.",
  api_badge: "Changes data",
  api_badge_added: "New",
  api_badge_changed: "Changed",
  api_update_total: "With this update the connection has {n} actions:",
  api_details: "Details",
  api_key_in: "The key goes in {name}.",
  api_address_before: "The saved keys will go to this address from now on. Until now: {host}.",
  api_key_moves: "How the saved keys are sent changes too.",
  api_show_all: "Show all {n}",
  api_show_less: "Show fewer",
  api_outside: "Drafted from the documentation at {source}. Check the actions before you connect.",
  api_unknown_source: "Drafted from outside information. Check the actions before you connect.",
  api_write_notice: "Anything that changes data asks you first.",
  api_invisible_unicode: "Some text contains invisible characters. Check the actions carefully.",
  api_instruction_override: "Some text tries to give instructions. Ignore those instructions.",
  api_encoded_blob: "Some text appears to be encoded. Review it before connecting.",
  api_get_looks_like_write:
    "Some read actions have names that suggest they could change data. Check them carefully.",
  api_update_lead: "{service} will change: {a} added, {r} removed, {c} changed.",
  api_update: "Update",
  api_added: "Added",
  api_removed: "Removed",
  api_changed: "Changed",
  api_moves: "Also updates: {list}.",
  api_own: "Your accounts to update: {n}.",
  api_app_credentials: "Paste the app's ID and secret as id:secret.",
  api_basic: "Paste the username and password as username:password.",
  reader_updating: "{name} is updating {service}.",
  pill_updated: "Updated",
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
  // Where a service comes from (ADR-0182).
  source_official: "Official connection, straight to the service.",
  source_composio: "Through Composio, another company that keeps this account.",
  source_company: "Added by your company.",
  source_public_list: "From the public list, not reviewed.",
  source_option_composio: "Through Composio",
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
  // ADR-0182: a company service that is installed and only needs a yes.
  use_service: "{service} is ready in your company, but it's off in this assistant. Turn it on here?",
  use_service_option: "Turn on here",
  allow_service:
    "{service} is installed, but personal assistants can't use it yet. Allow it for everyone who can already use {service}?",
  allow_service_option: "Allow in personal assistants",
  search_teams: "Search teams",
  search_people: "Search people",
  showing_of: "Showing {n} of {total}. Type to narrow.",
  accounts_more: "Showing {n} of {total}. For another one, write its name in the chat.",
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
  work_accounts_only: "This sign-in takes work or school accounts only, not personal ones.",
  work_accounts_other_way:
    "This sign-in takes work or school accounts only. For a personal Outlook.com or Hotmail account, tell me its address and I'll connect it another way.",
  opening: "Opening {service}…",
  open_again: "Open the browser again",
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
  receipt_me_account: "Account: {label}",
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
  error_account_label_taken:
    "You already have a {service} account with that name. Ask to connect with a different name.",
  error_connector_account_cap:
    "You already have as many {service} accounts as you can. Remove one in Settings › Connections, then try again.",
  error_service_down: "{service} isn't answering right now. Try again in a few minutes.",
  error_company_app_missing:
    "Your company needs to register its {service} app first. An admin can do it in Settings.",
  error_edit_conflict: "Someone changed {service} meanwhile. Ask for the change again.",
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
  model_already_connected:
    "{service} is already connected: use the account that fits the request. Only to add one that is not connected yet, call ocw_connect again with account: its address or a short name.",
  model_account_cap:
    "All {n} accounts of their own for {service} are in use, so no other one can be connected. One has to be removed first in Settings › Connections. Accounts shared by a team or the company do not count.",
  model_account_name: "That name can't be used for a shared {service} account. Call again with another name.",
  model_not_found: "I couldn't find a service called {service}.",
  model_has_api:
    "Check ocw_connector_find for an official connection under another name; if there is one, retry ocw_connect with it. If not, read the service's own documentation and use ocw_api_draft with this request id.",
  // ADR-0194: unreviewed servers of a similar name are never hidden: the agent says they exist.
  model_has_api_unreviewed:
    'Tell the person: {count} unreviewed options have a similar name; way "public_list" shows them.',
  model_registry_off_ask_admin: "Ask an admin to add this service for your company.",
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
  model_service_kept_out:
    "The company has {service}, but not for personal assistants yet. An admin allows it by asking their own assistant to connect it. Say that; don't send the person to Settings.",
  model_outside_content:
    "After reading outside content, I can only connect things just for you or narrow who has access.",
  // 07.41-21: a key typed in chat as a service or account name (never stored, never echoed).
  model_key_in_chat:
    "That looks like a key. Paste it in the card, not in the chat; ask to connect by the service's name.",
  // ADR-0145: the person's WhatsApp is linked by the workspace itself, never through a service of the public list.
  model_whatsapp_link:
    "WhatsApp is built in. Call ocw_whatsapp_draft with action offer_link now: it posts the card to link it. Don't look for another service.",
  model_whatsapp_linked:
    "Their WhatsApp is already linked. Use ocw_whatsapp_read to read the chats they allowed. Don't look for another service.",
  model_whatsapp_off:
    "WhatsApp is built in, but it's turned off for this person. Tell them an admin turns it on in Settings, Messaging, Personal WhatsApp for agents. Don't offer another service.",
  model_whatsapp_private_chat:
    "WhatsApp is built in and is linked only in a private chat with the person's own agent. Tell them to ask there. Don't offer another service.",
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
  // 07.42 (UI-SPEC "Work Zone rendering"): a connector call of a session, its approval and its card.
  work_wants_to_use: "{runtime} wants to use {service}",
  work_changes_data: "Changes data",
  work_account: "As {label}",
  work_account_yours: "As your account",
  work_account_yours_named: "As your account ({label})",
  work_account_theirs: "As {name}'s account",
  // The same inside the call row: "Zendesk · Create ticket · as soporte@".
  work_call_account: "as {label}",
  work_call_account_yours: "as your account",
  work_call_account_yours_named: "as your account ({label})",
  work_call_account_theirs: "as {name}'s account",
  work_call_unnamed: "Something that isn't available here",
  work_this_service: "This service",
  work_see_details: "See details",
  work_will_receive: "What {service} will receive",
  work_in_full: "Everything, in full",
  work_shortened: "Some of this is shortened. All of it is in the details.",
  // The words of a bot's action review.
  work_hidden_characters: "Contains hidden characters, shown as ⟨U+…⟩.",
  work_masked_secret: "A value looks like a secret and is masked.",
  work_open_first: "Open the details to allow it.",
  work_written_by: "Written by",
  work_asked_by: "Asked by",
  work_allow: "Allow",
  work_dont_allow: "Don't allow",
  work_ten_minutes: "If nobody answers in 10 minutes, nothing is sent.",
  work_waiting_someone: "Waiting for someone in your company to allow it",
  work_more_waiting: "+{n} more waiting",
  work_answer_failed: "Your answer wasn't saved. Try again.",
  work_load_failed: "This couldn't be loaded.",
  work_allowed_by: "Allowed by {name}",
  work_state_awaiting_approval: "Waiting",
  work_state_running: "Working",
  work_state_ok: "Done",
  work_state_refused: "Not done",
  work_state_failed: "Didn't work",
  work_state_unknown: "Not confirmed",
  work_unknown: "We can't tell if this finished. Check it in {service}.",
  // One sentence for each code a call can end with (`WorkConnectorCallCode`).
  work_code_not_connected: "{service} isn't connected yet.",
  work_code_needs_reconnect: "The {service} account needs to be connected again in Settings.",
  work_code_account_choice_required: "There is more than one {service} account. Say which one to use.",
  work_code_account_not_found: "No {service} account can be used here.",
  work_code_approval_denied: "Not allowed. Nothing was sent.",
  work_code_approval_expired: "No answer in time. Nothing was sent.",
  work_code_plan_mode: "This session is only planning, so {service} can't change anything.",
  // Both the calls one prompt may make and those that may wait for an answer together.
  work_code_cap_reached: "Too many requests for now, so this one was not sent.",
  work_code_insufficient_scope: "This account doesn't have permission for that in {service}.",
  work_code_blocked: "{service} can't be reached from here.",
  work_code_error: "{service} had a problem with this.",
  work_code_service_error: "{service} answered that it couldn't do this.",
  work_code_invalid: "The request was not valid. Nothing was sent.",
  work_code_denied: "This isn't allowed here. Nothing was sent.",
  work_code_approval_required: "This needs a permission it didn't get. Nothing was sent.",
  work_code_unavailable: "This stopped before anything was sent.",
  work_card_note: "This card was made by the workspace, not by {runtime}.",
  // The approvals page: the way from a request to where it was asked.
  work_open_session: "Open the session",
} as const;

/** A key of the copy table. */
export type ConnectCopyKey = keyof typeof EN;

const ES: Readonly<Record<ConnectCopyKey, string>> = {
  // Advanced connections (07.43).
  summary_waiting_admin:
    "Se ha pedido a un administrador que active las conexiones avanzadas para {service}.",
  summary_turn_on: "Activar las conexiones avanzadas",
  advanced_title: "Conexiones avanzadas",
  advanced_waiting:
    "{service} necesita las conexiones avanzadas, que un administrador activa una vez para toda la empresa. Se lo he pedido a {admins} y te aviso aquí cuando esté listo.",
  advanced_admins: "tus administradores",
  advanced_more: "{names} y {n} más",
  advanced_pill: "Esperando a un administrador",
  advanced_cancel: "Cancelar petición",
  advanced_expired: "Ningún administrador lo activó a tiempo. Pídemelo de nuevo cuando quieras.",
  advanced_on: "Las conexiones avanzadas ya están activas.",
  advanced_ready: "{service} ya se puede conectar.",
  advanced_admin_single: "{requester} quiere conectar {services}.",
  advanced_admin_many: "{requester} y {n} más quieren conectar {services}.",
  advanced_more_services: "{services} y más",
  advanced_admin_lead:
    "Eso necesita las conexiones avanzadas: una cuenta de Composio para toda la empresa, gratis o de pago. ¿La activo?",
  advanced_disclosure: "Estas cuentas las guarda Composio y cuentan en el plan de Composio de tu empresa.",
  advanced_start: "Activar",
  advanced_later: "Ahora no",
  advanced_still: "Siguen esperando {n} personas. Puedes activarlo aquí o desde Aprobaciones.",
  advanced_still_one: "Sigue esperando 1 persona. Puedes activarlo aquí o desde Aprobaciones.",
  advanced_setup:
    "1. Crea la cuenta en composio.dev (se abre en otra pestaña). 2. Pega aquí la clave que te muestre.",
  advanced_field: "Clave de Composio",
  advanced_submit: "Activar para la empresa",
  advanced_off_note: "Si luego lo desactivas, se borra la clave aquí. Las cuentas siguen en tu Composio.",
  advanced_done: "Las conexiones avanzadas están activas",
  advanced_done_line:
    "Se lo he dicho a {requester}. {service} y muchos más servicios se conectan ahora con un toque.",
  advanced_by: "Activado por {name}",
  advanced_closed: "Ya nadie lo está esperando.",
  advanced_inbox_meta: "{n} personas esperando · desde {date}",
  advanced_inbox_one: "1 persona esperando · desde {date}",
  advanced_open: "Abrir",
  advanced_open_settings: "Abrir Ajustes",
  advanced_web: "Actívalo en Ajustes en la web.",
  advanced_settings_disclosure: "No se pueden exportar: si dejas Composio, la gente vuelve a iniciar sesión.",
  advanced_settings_lead:
    "Permite conectar servicios que necesitan una aplicación registrada, con una cuenta de Composio para toda la empresa.",
  advanced_settings_on: "Activadas",
  advanced_settings_off: "Desactivadas",
  advanced_settings_needs_key: "Necesita una clave nueva",
  advanced_settings_unavailable: "No disponible en este {host}",
  advanced_settings_waiting: "{n} personas esperan {services}",
  advanced_settings_one: "1 persona espera {services}",
  advanced_settings_replace: "Cambiar la clave",
  advanced_settings_turn_off: "Desactivar",
  advanced_settings_confirm: "¿Desactivar las conexiones avanzadas?",
  advanced_settings_it:
    "¿Prefieres la aplicación de tu empresa para un servicio? Añádela en la lista de arriba.",
  advanced_settings_cancel: "Cancelar",
  advanced_error: "Algo salió mal. Inténtalo de nuevo.",
  kind_label: "Conexión",
  workspace_badge: "Creada por el espacio de trabajo",
  workspace_badge_note: "Esta tarjeta la creó el espacio de trabajo, no el bot.",
  pill_idle: "Te toca a ti",
  pill_idle_reader: "Esperando a {name}",
  pill_signing_in: "Iniciando sesión",
  pill_checking: "Comprobando",
  pill_saving: "Guardando",
  pill_chosen: "Opción elegida",
  pill_saved: "Cuenta guardada",
  tools_unavailable:
    "Cuenta guardada. No pudimos comprobar qué permite hacer {service}. Pide a un administrador que revise la conexión.",
  private_reads: "En chats privados, tu asistente personal puede leer los datos que autorices.",
  choice_saved: "Opción elegida para {service}.",
  pill_connected: "Conectado",
  api_host: "Tu clave solo se envía a {host}.",
  api_sign_in: "Al iniciar sesión das acceso a {host}.",
  api_key_check: "Para comprobar tu clave, antes de guardar se lee una vez:",
  api_sign_in_at: "El inicio de sesión en sí va a {host}.",
  api_permissions: "Permisos que pide: {n}",
  api_permissions_none: "No nombra permisos: el servicio decide cuáles da.",
  api_permission_new: "Nuevo",
  api_permissions_all: "Ver los {n}",
  api_reads: "Lee datos: {n}",
  api_writes: "Cambia datos: {n}",
  api_partial: "Cubre {n} de las {total} acciones de la documentación del servicio.",
  api_confirm: "Lo he comprobado: {host} es la dirección correcta y es para quien dice aquí.",
  api_confirm_all: "Lo he comprobado: {host} son las direcciones correctas y es para quien dice aquí.",
  api_badge: "Cambia datos",
  api_badge_added: "Nueva",
  api_badge_changed: "Cambiada",
  api_update_total: "Con este cambio la conexión tiene {n} acciones:",
  api_details: "Detalles",
  api_key_in: "La clave va en {name}.",
  api_address_before: "Las claves guardadas irán a esta dirección a partir de ahora. Hasta ahora: {host}.",
  api_key_moves: "También cambia cómo se envían las claves guardadas.",
  api_show_all: "Ver las {n}",
  api_show_less: "Ver menos",
  api_outside: "Preparado con la documentación de {source}. Revisa las acciones antes de conectar.",
  api_unknown_source: "Preparado con información externa. Revisa las acciones antes de conectar.",
  api_write_notice: "Todo lo que cambie datos te preguntará antes.",
  api_invisible_unicode: "Parte del texto contiene caracteres invisibles. Revisa las acciones con atención.",
  api_instruction_override: "Parte del texto intenta dar instrucciones. Ignora esas instrucciones.",
  api_encoded_blob: "Parte del texto parece estar codificado. Revísalo antes de conectar.",
  api_get_looks_like_write:
    "Algunas acciones de lectura tienen nombres que sugieren cambios en los datos. Revísalas con atención.",
  api_update_lead: "{service} cambiará: {a} nuevas, {r} quitadas, {c} cambiadas.",
  api_update: "Actualizar",
  api_added: "Nuevas",
  api_removed: "Quitadas",
  api_changed: "Cambiadas",
  api_moves: "También actualiza: {list}.",
  api_own: "Cuentas tuyas que se actualizarán: {n}.",
  api_app_credentials: "Pega el ID y el secreto de la app como id:secreto.",
  api_basic: "Pega el usuario y la contraseña como usuario:contraseña.",
  reader_updating: "{name} está actualizando {service}.",
  pill_updated: "Actualizado",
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
  source_official: "Conexión oficial, directa con el servicio.",
  source_composio: "A través de Composio, otra empresa que guarda esta cuenta.",
  source_company: "Lo añadió tu empresa.",
  source_public_list: "De la lista pública, sin revisar.",
  source_option_composio: "A través de Composio",
  which_workspace: "¿Qué espacio de {service}?",
  which_named: "¿Qué {name}?",
  account_yours: "La tuya",
  over_reach:
    "Solo un administrador puede conectarlo para todos. ¿Solo para ti o se lo pido a un administrador?",
  just_for_me: "Solo para mí",
  ask_admin: "Pedírselo a un administrador",
  asked_admin: "Se lo he pedido a tus administradores. Te aviso aquí cuando esté listo.",
  registry_off_ask_admin: "Tu empresa pide que un administrador añada servicios nuevos. ¿Se lo pido?",
  use_service: "{service} está listo en tu empresa, pero apagado en este asistente. ¿Lo enciendo aquí?",
  use_service_option: "Encender aquí",
  allow_service:
    "{service} está instalado, pero los asistentes personales aún no pueden usarlo. ¿Lo permites a quienes ya pueden usar {service}?",
  allow_service_option: "Permitir en asistentes personales",
  keeps_own_use:
    "Si solo esos equipos pueden usar {service}, tú lo perderías. Un administrador puede compartirlo con ellos sin dejarte fuera. ¿Lo dejo solo para ti?",
  search_teams: "Buscar equipos",
  search_people: "Buscar personas",
  showing_of: "Se ven {n} de {total}. Escribe para acotar.",
  accounts_more: "Se ven {n} de {total}. Para usar otra, escribe su nombre en el chat.",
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
  work_accounts_only: "Aquí solo valen cuentas de trabajo o de centro educativo, no personales.",
  work_accounts_other_way:
    "Aquí solo valen cuentas de trabajo o de centro educativo. Si es una cuenta personal de Outlook.com o Hotmail, dime su dirección y la conecto de otra forma.",
  opening: "Abriendo {service}…",
  open_again: "Volver a abrir el navegador",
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
  receipt_me_account: "Cuenta: {label}",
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
  error_account_label_taken:
    "Ya tienes una cuenta de {service} con ese nombre. Pide conectarla con otro nombre.",
  error_connector_account_cap:
    "Ya tienes el máximo de cuentas de {service}. Quita una en Ajustes › Conexiones y vuelve a intentarlo.",
  error_service_down: "{service} no responde ahora. Inténtalo de nuevo en unos minutos.",
  error_company_app_missing:
    "Tu empresa debe registrar antes su app de {service}. Un administrador puede hacerlo en Ajustes.",
  error_edit_conflict: "Alguien cambió {service} mientras tanto. Pide el cambio otra vez.",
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
  model_already_connected:
    "{service} ya está conectado: usa la cuenta que encaje con lo que se pide. Solo para añadir una que aún no está conectada, llama otra vez a ocw_connect con account: su dirección o un nombre corto.",
  model_account_cap:
    "Sus {n} cuentas propias de {service} ya están en uso, así que no se puede conectar otra. Antes hay que quitar una en Ajustes › Conexiones. Las cuentas que comparte un equipo o la empresa no cuentan.",
  model_account_name:
    "Ese nombre no se puede usar para una cuenta compartida de {service}. Llama otra vez con otro nombre.",
  model_not_found: "No encontré ningún servicio llamado {service}.",
  model_has_api:
    "Busca con ocw_connector_find una conexión oficial con otro nombre; si la hay, reintenta ocw_connect con él. Si no, lee la documentación del servicio y usa ocw_api_draft con este id.",
  model_has_api_unreviewed:
    'Dile a la persona: hay {count} opciones sin revisar con nombre parecido. way "public_list" los enseña.',
  model_registry_off_ask_admin: "Pide a un administrador que añada este servicio para tu empresa.",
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
  model_service_kept_out:
    "La empresa tiene {service}, pero aún no para los asistentes personales. Lo permite un administrador pidiéndole a su propio asistente que lo conecte. Dilo así; no mandes a la persona a Ajustes.",
  model_outside_content:
    "Después de leer contenido externo, solo puedo conectar cosas para ti o reducir quién tiene acceso.",
  model_key_in_chat:
    "Eso parece una clave. Pégala en la tarjeta, no en el chat; pide conectar por el nombre del servicio.",
  model_whatsapp_link:
    "WhatsApp viene incluido. Llama ahora a ocw_whatsapp_draft con la acción offer_link: publica la tarjeta para vincularlo. No busques otro servicio.",
  model_whatsapp_linked:
    "Su WhatsApp ya está vinculado. Usa ocw_whatsapp_read para leer los chats que ha permitido. No busques otro servicio.",
  model_whatsapp_off:
    "WhatsApp viene incluido, pero está apagado para esta persona. Dile que un administrador lo enciende en Ajustes, Messaging, WhatsApp personal para agentes. No ofrezcas otro servicio.",
  model_whatsapp_private_chat:
    "WhatsApp viene incluido y solo se vincula en un chat privado con el agente de la propia persona. Dile que lo pida allí. No ofrezcas otro servicio.",
  model_name_not_found: "No encontré ningún equipo ni ninguna persona llamada {name}.",
  model_bot_not_found: "No encontré ningún bot llamado {name}.",
  model_audience_fixed: "Quién usa {label} está fijado y no se puede cambiar desde aquí.",
  model_audience_empty:
    "{label} necesita al menos un equipo o una persona. Si nadie debe usarla, desconéctala.",
  model_audience_mixed:
    "{label} se puede compartir con equipos o con personas concretas, pero no con ambos a la vez.",
  model_account_choice_asked:
    "Le pedí a la persona que elija la cuenta en una tarjeta de este chat. Espera su respuesta: te avisaremos cuando elija.",
  work_wants_to_use: "{runtime} quiere usar {service}",
  work_changes_data: "Cambia datos",
  work_account: "Como {label}",
  work_account_yours: "Con tu cuenta",
  work_account_yours_named: "Con tu cuenta ({label})",
  work_account_theirs: "Con la cuenta de {name}",
  work_call_account: "como {label}",
  work_call_account_yours: "con tu cuenta",
  work_call_account_yours_named: "con tu cuenta ({label})",
  work_call_account_theirs: "con la cuenta de {name}",
  work_call_unnamed: "Algo que no está disponible aquí",
  work_this_service: "Este servicio",
  work_see_details: "Ver detalles",
  work_will_receive: "Lo que recibirá {service}",
  work_in_full: "Todo, sin recortar",
  work_shortened: "Una parte está recortada. Todo está en los detalles.",
  work_hidden_characters: "Contiene caracteres ocultos, que se muestran como ⟨U+…⟩.",
  work_masked_secret: "Un valor parece un secreto y está oculto.",
  work_open_first: "Abre los detalles para permitirlo.",
  work_written_by: "Escrito por",
  work_asked_by: "Pedido por",
  work_allow: "Permitir",
  work_dont_allow: "No permitir",
  work_ten_minutes: "Si nadie responde en 10 minutos, no se envía nada.",
  work_waiting_someone: "Esperando a que alguien de tu empresa lo permita",
  work_more_waiting: "{n} más en espera",
  work_answer_failed: "No se guardó tu respuesta. Inténtalo de nuevo.",
  work_load_failed: "No se pudo cargar.",
  work_allowed_by: "Permitido por {name}",
  work_state_awaiting_approval: "En espera",
  work_state_running: "En curso",
  work_state_ok: "Hecho",
  work_state_refused: "No se hizo",
  work_state_failed: "No funcionó",
  work_state_unknown: "Sin confirmar",
  work_unknown: "No sabemos si terminó. Compruébalo en {service}.",
  work_code_not_connected: "{service} aún no está conectado.",
  work_code_needs_reconnect: "Hay que volver a conectar la cuenta de {service} en Ajustes.",
  work_code_account_choice_required: "Hay más de una cuenta de {service}. Di cuál quieres usar.",
  work_code_account_not_found: "No hay ninguna cuenta de {service} que se pueda usar aquí.",
  work_code_approval_denied: "No permitido. No se envió nada.",
  work_code_approval_expired: "Sin respuesta a tiempo. No se envió nada.",
  work_code_plan_mode: "Esta sesión solo planifica, así que {service} no puede cambiar nada.",
  work_code_cap_reached: "Demasiadas peticiones por ahora, así que esta no se envió.",
  work_code_insufficient_scope: "Esta cuenta no tiene permiso para eso en {service}.",
  work_code_blocked: "No se puede acceder a {service} desde aquí.",
  work_code_error: "{service} tuvo un problema con esto.",
  work_code_service_error: "{service} respondió que no pudo hacerlo.",
  work_code_invalid: "La petición no era válida. No se envió nada.",
  work_code_denied: "Esto no está permitido aquí. No se envió nada.",
  work_code_approval_required: "Esto necesita un permiso que no tuvo. No se envió nada.",
  work_code_unavailable: "Se detuvo antes de enviar nada.",
  work_card_note: "Esta tarjeta la creó el espacio de trabajo, no {runtime}.",
  work_open_session: "Abrir la sesión",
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

export function advancedInboxMeta(
  language: ConnectLanguage,
  request: { waitingCount: number; openedAt: string },
) {
  return connectText(language, request.waitingCount === 1 ? "advanced_inbox_one" : "advanced_inbox_meta", {
    n: request.waitingCount,
    date: new Date(request.openedAt).toLocaleDateString(language, {
      day: "numeric",
      month: "short",
      year: "numeric",
    }),
  });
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

/** `has_api` for the model: build the company's own connection, and how many unreviewed servers were left out. */
export function connectOwnApiSentence(language: ConnectLanguage, unreviewed = 0): string {
  const next = connectModelSentence(language, "has_api");
  return unreviewed > 0
    ? `${next} ${connectText(language, "model_has_api_unreviewed", { count: unreviewed })}`
    : next;
}

/** The sentence the model reads for an outcome or a refusal, in the call's language. */
export function connectModelSentence(
  language: ConnectLanguage,
  code: ConnectOutcome | ConnectRefusal,
  vars: Readonly<Record<string, string | number>> = {},
): string {
  return connectText(language, `model_${code}`, vars);
}
