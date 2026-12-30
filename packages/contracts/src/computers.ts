import { z } from "zod";
import { Id } from "./common";
import type { ConnectLanguage } from "./connect";
import { DeviceFolderName, WorkProjectCreationError } from "./work-projects";

/**
 * ADR-0185: a person's own computers and folders, from the private chat with their personal agent. The turn says which
 * computers they have; `ocw_computer` posts one platform-owned `computer` card where the person connects one or chooses
 * a folder on it. The agent never pairs, never chooses and never sees a path or a pairing code: names, states and ids.
 */
export const COMPUTER_TOOL = "ocw_computer";
export const COMPUTER_LIMITS = {
  /** Computers a turn lists, connected ones first. */
  perTurn: 10,
  /** A computer that connects later than this closes its card quietly: the request is no longer fresh. */
  wakeMs: 24 * 60 * 60 * 1000,
} as const;

export const TurnComputer = z.strictObject({
  id: Id,
  name: z.string().min(1).max(120),
  /** `win32`, `darwin`, `linux`, as the computer reported it. */
  platform: z.string().max(32),
  connected: z.boolean(),
  /** The person can choose one of its folders now. */
  folders: z.boolean(),
});
export type TurnComputer = z.infer<typeof TurnComputer>;

/** `computer`: any of theirs, connected. `folder`: one of its folders added as a project of theirs. */
export const ComputerNeed = z.enum(["computer", "folder"]);
export type ComputerNeed = z.infer<typeof ComputerNeed>;

/** `POST /agent-channel/v1/computers`: the person, the chat and the card's words are never the model's. */
export const AgentChannelComputer = z.strictObject({
  eventId: Id,
  agentId: Id,
  need: ComputerNeed,
  /** Only when they named one of their computers; otherwise the card lets them pick. */
  deviceId: Id.optional(),
});
export type AgentChannelComputer = z.infer<typeof AgentChannelComputer>;

export const COMPUTER_REFUSALS = [
  "not_in_turn",
  "not_owner_turn",
  "not_allowed",
  "device_not_found",
  /** They have no computer here and their role may not add one: only an administrator can change that. */
  "pair_not_allowed",
  "cap_reached",
  "tainted",
] as const;
export const AgentChannelComputerResponse = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("waiting"),
    step: z.enum(["connect", "folder", "adding"]),
    messageId: Id,
  }),
  /** Nothing to ask for: these are connected already. */
  z.strictObject({
    status: z.literal("connected"),
    computers: z.array(TurnComputer).min(1).max(COMPUTER_LIMITS.perTurn),
  }),
  z.strictObject({ status: z.literal("refused"), code: z.enum(COMPUTER_REFUSALS) }),
]);
export type AgentChannelComputerResponse = z.infer<typeof AgentChannelComputerResponse>;

/** `replaced`: the agent asked again and the newer card counts. */
export const COMPUTER_CARD_STATES = ["connect", "folder", "adding", "done", "declined", "replaced"] as const;
export const ComputerCardState = z.enum(COMPUTER_CARD_STATES);
export type ComputerCardState = z.infer<typeof ComputerCardState>;

/** The card as its owner sees it, composed by the API. Closed: never a path, a folder reference or a pairing code. */
export const ComputerCardView = z.strictObject({
  state: ComputerCardState,
  need: ComputerNeed,
  language: z.enum(["es", "en"]),
  /** The computer the agent named, the one that connected or the one they chose; null = any of theirs. */
  deviceId: Id.nullable(),
  deviceName: z.string().min(1).max(120).nullable(),
  /** While adding: the creation the card waits for. */
  creationId: Id.nullable(),
  projectName: z.string().min(1).max(200).nullable(),
  /** Why the last chosen folder could not be added. */
  error: WorkProjectCreationError.nullable(),
});
export type ComputerCardView = z.infer<typeof ComputerCardView>;

/** `POST /cards/:messageId/computer`: the owner's gestures on their own card. */
export const ComputerCardAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("decline") }),
  /** The computer is connected already: go on without waiting for its next connection. */
  z.strictObject({ action: z.literal("continue"), deviceId: Id }),
  /** `folder` is the device's own short-lived reference (ADR-0128). */
  z.strictObject({ action: z.literal("folder"), deviceId: Id, folder: z.uuid(), name: DeviceFolderName }),
]);
export type ComputerCardAction = z.infer<typeof ComputerCardAction>;
export const ComputerCardAnswer = z.strictObject({ state: ComputerCardState });
export type ComputerCardAnswer = z.infer<typeof ComputerCardAnswer>;

/** What the agent hears once the person did it (`cardAction.computer`): ids and names they gave. */
export const CardActionComputer = z.strictObject({
  deviceId: Id,
  deviceName: z.string().min(1).max(120),
  project: z.strictObject({ id: Id, name: z.string().min(1).max(200) }).nullable(),
});
export type CardActionComputer = z.infer<typeof CardActionComputer>;

const en = {
  kind: "Your computer",
  "pill.connect": "Waiting for you",
  "pill.folder": "Waiting for you",
  "pill.adding": "Adding",
  "pill.done": "Ready",
  "pill.declined": "Not now",
  "pill.replaced": "Replaced",
  "summary.computer": "Connect your computer",
  "summary.folder": "Choose a folder on your computer",
  "connect.title": "Connect your computer",
  "connect.lead": "Your agent can then work in the folders you choose on it.",
  "connect.titleNamed": "Connect {device}",
  "connect.this": "Connect this computer",
  "connect.working": "Connecting…",
  "connect.window": "Finish in the {product} window that just opened.",
  "connect.failed": "Couldn't connect this computer. Try again.",
  "connect.menu": "Open the app menu, then Runtime, and choose Server and pairing.",
  "connect.stopped": "{product} is stopped on this computer. Open the app menu, then Runtime, and start it.",
  "connect.starting": "This computer is connecting…",
  "connect.elsewhere":
    "Open {product} on the computer that has your files. This chat shows a button there to connect it.",
  "connect.offline": "Turn on {device} and open {product} there.",
  "connect.phone":
    "Do this on the computer that has your files: open {product} there and come back to this chat.",
  "connect.mainWindow": "Do this in the main {product} window, in this same chat.",
  "connect.download": "Download {product}",
  "connect.waiting": "The agent goes on by itself once it is connected.",
  "connect.ready": "{device} is connected",
  "connect.continue": "Continue",
  "confirm.message": "Connect this computer to {product}?",
  "confirm.detail":
    "“{device}” will be linked to your account. Your agent can then work in the folders you choose on it. You can remove it whenever you want.",
  "confirm.yes": "Connect",
  "confirm.no": "Cancel",
  "folder.title": "Choose a folder",
  "folder.lead": "Your agent will work in the folder you choose. Adding it changes nothing in it.",
  "folder.pick": "Choose a folder…",
  "folder.on": "On",
  "folder.adding": "Adding {folder}…",
  "folder.inUse": "That folder is already in {product}. Ask the agent to use it, or choose another one.",
  "folder.refused": "That folder can't be used. Choose one inside it, or another one.",
  "folder.gone": "That folder isn't there anymore. Choose it again.",
  "folder.failed": "Couldn't add that folder. Try again.",
  "folder.offline": "{device} is not connected. Turn it on and open {product} there.",
  "folder.update": "Update {product} on {device} to choose a folder there.",
  "folder.off": "Adding projects is turned off on {device}. Turn it on in Settings, Devices.",
  "folder.loading": "Looking for your computers…",
  "folder.loadFailed": "Couldn't read your computers.",
  retry: "Try again",
  "done.computer": "{device} is connected.",
  "done.folder": "{folder} is ready on {device}.",
  declined: "You left this for later. Ask your agent when you want to do it.",
  replaced: "There is a newer card below.",
  notNow: "Not now",
  notNowFailed: "Couldn't do that. Try again.",
} as const;
export type ComputerCopyKey = keyof typeof en;

const es: Record<ComputerCopyKey, string> = {
  kind: "Tu ordenador",
  "pill.connect": "Te toca a ti",
  "pill.folder": "Te toca a ti",
  "pill.adding": "Añadiendo",
  "pill.done": "Listo",
  "pill.declined": "Ahora no",
  "pill.replaced": "Sustituida",
  "summary.computer": "Conecta tu ordenador",
  "summary.folder": "Elige una carpeta de tu ordenador",
  "connect.title": "Conecta tu ordenador",
  "connect.lead": "Así tu agente puede trabajar en las carpetas que tú elijas.",
  "connect.titleNamed": "Conecta {device}",
  "connect.this": "Conectar este ordenador",
  "connect.working": "Conectando…",
  "connect.window": "Termina en la ventana de {product} que se acaba de abrir.",
  "connect.failed": "No se ha podido conectar este ordenador. Inténtalo de nuevo.",
  "connect.menu": "Abre el menú de la aplicación, entra en Runtime y elige Server and pairing.",
  "connect.stopped":
    "{product} está parado en este ordenador. Abre el menú de la aplicación, entra en Runtime y arráncalo.",
  "connect.starting": "Este ordenador se está conectando…",
  "connect.elsewhere":
    "Abre {product} en el ordenador que tiene tus archivos. En este mismo chat verás allí un botón para conectarlo.",
  "connect.offline": "Enciende {device} y abre {product} en él.",
  "connect.phone": "Hazlo en el ordenador que tiene tus archivos: abre {product} allí y vuelve a este chat.",
  "connect.mainWindow": "Hazlo en la ventana principal de {product}, en este mismo chat.",
  "connect.download": "Descargar {product}",
  "connect.waiting": "En cuanto se conecte, el agente sigue solo.",
  "connect.ready": "{device} está conectado",
  "connect.continue": "Continuar",
  "confirm.message": "¿Conectar este ordenador a {product}?",
  "confirm.detail":
    "«{device}» quedará unido a tu cuenta. Tu agente podrá trabajar en las carpetas que elijas en él. Puedes quitarlo cuando quieras.",
  "confirm.yes": "Conectar",
  "confirm.no": "Cancelar",
  "folder.title": "Elige una carpeta",
  "folder.lead":
    "Tu agente trabajará en la carpeta que elijas. Al añadirla no cambia nada de lo que hay dentro.",
  "folder.pick": "Elegir carpeta…",
  "folder.on": "En",
  "folder.adding": "Añadiendo {folder}…",
  "folder.inUse": "Esa carpeta ya está en {product}. Pide al agente que la use o elige otra.",
  "folder.refused": "Esa carpeta no se puede usar. Elige una de dentro u otra distinta.",
  "folder.gone": "Esa carpeta ya no está. Elígela de nuevo.",
  "folder.failed": "No se ha podido añadir esa carpeta. Inténtalo de nuevo.",
  "folder.offline": "{device} no está conectado. Enciéndelo y abre {product} en él.",
  "folder.update": "Actualiza {product} en {device} para elegir allí una carpeta.",
  "folder.off": "En {device} está desactivado añadir proyectos. Actívalo en Ajustes, Dispositivos.",
  "folder.loading": "Buscando tus ordenadores…",
  "folder.loadFailed": "No se han podido leer tus ordenadores.",
  retry: "Reintentar",
  "done.computer": "{device} está conectado.",
  "done.folder": "{folder} está lista en {device}.",
  declined: "Lo has dejado para luego. Pídeselo a tu agente cuando quieras.",
  replaced: "Hay una tarjeta más nueva debajo.",
  notNow: "Ahora no",
  notNowFailed: "No se ha podido completar. Inténtalo de nuevo.",
};
export const COMPUTER_COPY: Readonly<Record<ConnectLanguage, Readonly<Record<ComputerCopyKey, string>>>> = {
  en,
  es,
};
