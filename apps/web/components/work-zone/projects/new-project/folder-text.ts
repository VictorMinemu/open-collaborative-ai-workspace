import { type ConnectLanguage, PRODUCT_NAME } from "@ocw/contracts";
import { isApiError } from "@/lib/api";
import { folderListError } from "./model";

const en = {
  home: "Home",
  back: (name: string) => `Back to ${name}`,
  filter: "Filter folders",
  loading: "Loading folders",
  retry: "Try again",
  noMatch: "No folder matches.",
  emptyUsable: "No folders inside. You can use this one.",
  empty: "No folders inside.",
  project: "Already a project",
  truncated: (n: number) => `Only the first ${n} folders are shown.`,
  open: "Open the folder you want to use.",
  isProject: "This folder is already a project.",
  use: "Use this folder",
  error: folderListError,
};
export type FolderText = typeof en;

const es: FolderText = {
  home: "Inicio",
  back: (name) => `Volver a ${name}`,
  filter: "Filtrar carpetas",
  loading: "Cargando carpetas",
  retry: "Reintentar",
  noMatch: "Ninguna carpeta coincide.",
  emptyUsable: "No hay carpetas dentro. Puedes usar esta.",
  empty: "No hay carpetas dentro.",
  project: "Ya añadida",
  truncated: (n) => `Solo se muestran las primeras ${n} carpetas.`,
  open: "Abre la carpeta que quieras usar.",
  isProject: "Esta carpeta ya está añadida.",
  use: "Usar esta carpeta",
  error: (err, device) => {
    switch (isApiError(err) ? err.code : null) {
      case "device_timeout":
        return `${device} no responde. Puede que esté pidiendo permiso en su pantalla.`;
      case "folder_denied":
        return `${device} no deja que ${PRODUCT_NAME} lea esta carpeta. Permítelo en sus ajustes de privacidad o elige otra.`;
      case "folder_unavailable":
        return "Esta carpeta ya no está.";
      case "device_offline":
        return `${device} se ha desconectado. Inténtalo cuando vuelva.`;
      case "device_not_accepting":
        return `En ${device} está desactivado añadir proyectos.`;
      case "folder_unsupported":
        return `Actualiza ${PRODUCT_NAME} en ${device} para elegir allí una carpeta.`;
      default:
        return "No se han podido cargar las carpetas. Inténtalo de nuevo.";
    }
  },
};

/** The folder browser's words: New project is English, the agent's card (ADR-0185) speaks the person's language. */
export const FOLDER_TEXT: Readonly<Record<ConnectLanguage, FolderText>> = { en, es };
