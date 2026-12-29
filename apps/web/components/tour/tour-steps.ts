import type { ConnectLanguage } from "@ocw/contracts";
import type { NavItem } from "@/components/shell/nav";

/**
 * Phase 35 (D-09, D-10; UI-SPEC § 5): the guided tour's fixed steps. Every sentence is a product sentence written here,
 * never AI text or anything about the person. A step is kept only when the area it points at is visible to the member,
 * decided by the rail's own rule (`visibleNavItems`), so the tour never names something the person cannot open. Each
 * anchor is an existing `data-testid`; presence is checked again when the step is reached (`anchorFor`).
 */
export type TourStepId =
  | "alter"
  | "pending"
  | "docs"
  | "tools"
  | "team-chat"
  | "work-zone"
  | "mini-apps"
  | "search"
  | "settings";

export type TourSide = "top" | "right" | "bottom" | "left";

export interface TourStepDef {
  id: TourStepId;
  /**
   * Every anchor the step may use, best first, per viewport. `stepsFor` narrows them to the ones whose area is visible
   * to the member; Pending and Docs, Tools and the rail fallbacks are narrowed there.
   */
  anchors: { desktop: readonly string[]; phone: readonly string[] };
  /** The popover's side from 768 px (below, the coachmark is a bottom card). */
  side: TourSide;
  /** Below 768 the step runs with the nav drawer open and the layer inside it (steps 1-7). */
  phoneDrawer: boolean;
}

export const TOUR_STEPS: readonly TourStepDef[] = [
  { id: "alter", anchors: same("nav-agent"), side: "right", phoneDrawer: true },
  {
    id: "pending",
    anchors: same("agent-entry-approvals", "nav-approvals"),
    side: "right",
    phoneDrawer: true,
  },
  { id: "docs", anchors: same("agent-entry-files", "nav-memory"), side: "right", phoneDrawer: true },
  // Never `agent-more-tools`: its open state is local to the Agent section, the tour cannot open it.
  { id: "tools", anchors: same("workspace-tools", "nav-skills"), side: "right", phoneDrawer: true },
  { id: "team-chat", anchors: same("nav-chat"), side: "right", phoneDrawer: true },
  { id: "work-zone", anchors: same("nav-work-zone"), side: "right", phoneDrawer: true },
  { id: "mini-apps", anchors: same("nav-mini-apps"), side: "right", phoneDrawer: true },
  // The rail button from 768, the top-bar icon below: both carry `open-search`, the visible one is measured.
  { id: "search", anchors: same("open-search"), side: "right", phoneDrawer: false },
  // The rail footer's account trigger from 768, the top-bar avatar below; both are `user-menu`.
  { id: "settings", anchors: same("user-menu"), side: "right", phoneDrawer: false },
];

function same(...ids: string[]) {
  return { desktop: ids, phone: ids } as const;
}

interface StepCopy {
  title: string;
  body: string;
}

export interface TourCopy {
  count: string;
  back: string;
  next: string;
  skip: string;
  done: string;
  endStatus: string;
  skipStatus: string;
  menuItem: string;
  /** `search.body` carries `{shortcut}` (⌘K or Ctrl+K, filled by the caller); `phoneBody` has no shortcut. */
  steps: Record<Exclude<TourStepId, "search">, StepCopy> & { search: StepCopy & { phoneBody: string } };
}

/** UI-SPEC § 5 and § Copywriting "Tour", word for word. The language comes from `connectLanguage(navigator.language)`. */
export const TOUR_COPY: Record<ConnectLanguage, TourCopy> = {
  es: {
    count: "{n} de {N}",
    back: "Atrás",
    next: "Siguiente",
    skip: "Saltar tutorial",
    done: "Listo",
    endStatus: "Tutorial terminado.",
    skipStatus: "Tutorial saltado. Puedes verlo otra vez desde tu menú de usuario.",
    menuItem: "Ver tutorial",
    steps: {
      alter: {
        title: "Tu Alter",
        body: "Tu agente personal y sus chats. Escríbele o díctale lo que necesites; solo tú lees esas conversaciones.",
      },
      pending: {
        title: "Pendiente",
        body: "Aquí esperan las decisiones que te tocan: aprobaciones, preguntas y tarjetas de tus agentes. Nada importante se hace sin tu visto bueno.",
      },
      docs: {
        title: "Documentos y memoria",
        body: "Los archivos de tu Alter y lo que recuerda de ti, incluido tu perfil. Puedes leerlo y corregirlo cuando quieras.",
      },
      tools: {
        title: "Herramientas",
        body: "Aquí están Habilidades y el resto de herramientas de tu espacio. Para conectar una cuenta o crear una rutina, pídeselo a tu Alter en el chat.",
      },
      "team-chat": {
        title: "Chat de equipo",
        body: "Canales y mensajes directos con tus compañeros. Menciona a un agente con @ para que participe.",
      },
      "work-zone": {
        title: "Work Zone",
        body: "Sesiones de Codex, Claude Code u OpenCode en tus proyectos, controladas desde aquí. Tu equipo puede seguirlas y darles instrucciones.",
      },
      "mini-apps": {
        title: "Mini apps",
        body: "Pequeñas aplicaciones que tu empresa o tus agentes crean para tareas concretas, como formularios o paneles.",
      },
      search: {
        title: "Buscar",
        body: "Encuentra mensajes, archivos, tarjetas y memoria desde cualquier sitio. Atajo: {shortcut}.",
        phoneBody: "Encuentra mensajes, archivos, tarjetas y memoria desde cualquier sitio.",
      },
      settings: {
        title: "Tu cuenta y ajustes",
        body: "Tema, notificaciones, perfil y ajustes. Aquí también está «Ver tutorial» por si quieres repetir esta visita.",
      },
    },
  },
  en: {
    count: "{n} of {N}",
    back: "Back",
    next: "Next",
    skip: "Skip tour",
    done: "Done",
    endStatus: "Tour finished.",
    skipStatus: "Tour skipped. You can take it again from your user menu.",
    menuItem: "Take the tour",
    steps: {
      alter: {
        title: "Your Alter",
        body: "Your personal agent and its chats. Write or dictate what you need; only you can read those conversations.",
      },
      pending: {
        title: "Pending",
        body: "Decisions waiting for you land here: approvals, questions and cards from your agents. Nothing important happens without your say.",
      },
      docs: {
        title: "Docs and memory",
        body: "Your Alter's files and what it remembers about you, your profile included. Read and correct them any time.",
      },
      tools: {
        title: "Tools",
        body: "Skills and your workspace's other tools live here. To connect an account or set up a routine, ask your Alter in the chat.",
      },
      "team-chat": {
        title: "Team chat",
        body: "Channels and direct messages with your teammates. Mention an agent with @ to bring it in.",
      },
      "work-zone": {
        title: "Work Zone",
        body: "Codex, Claude Code or OpenCode sessions on your projects, run from here. Your team can follow them and steer.",
      },
      "mini-apps": {
        title: "Mini apps",
        body: "Small apps your company or your agents build for specific jobs, such as forms or dashboards.",
      },
      search: {
        title: "Search",
        body: "Find messages, files, cards and memory from anywhere. Shortcut: {shortcut}.",
        phoneBody: "Find messages, files, cards and memory from anywhere.",
      },
      settings: {
        title: "Your account and settings",
        body: "Theme, notifications, profile and settings. “Take the tour” is here too, if you want this walk-through again.",
      },
    },
  },
};

/** One step resolved for the member and the viewport. `anchor` is the preferred anchor; `anchors` all usable ones. */
export interface TourStep {
  id: TourStepId;
  anchor: string;
  anchors: readonly string[];
  side: TourSide;
  /** True only below 768 for the steps that run inside the nav drawer. */
  drawer: boolean;
  title: string;
  /** The search body on desktop carries `{shortcut}`, filled by the caller with `RailSearchButton`'s platform rule. */
  body: string;
}

/**
 * The tour's steps for one member: `visible` is `visibleNavItems(can, me)` (the main group, the one rule the rail uses),
 * `hasPersonalAgent` whether the member has a personal agent (the Agent section's Pending and Docs exist). Steps whose
 * area is not visible are dropped, never padded: 7 to 9 after an onboarding, fewer on a re-run without a personal agent.
 */
export function stepsFor({
  visible,
  hasPersonalAgent,
  isDesktop,
  lang,
}: {
  visible: readonly NavItem[];
  hasPersonalAgent: boolean;
  isDesktop: boolean;
  lang: ConnectLanguage;
}): TourStep[] {
  const shown = new Set(visible.map((i) => i.id));
  // NavList's Tools group: the entries that are neither primary nor in the bottom group.
  const tools = visible.filter((i) => !i.primary && !i.secondary);
  const usable = (id: TourStepId): string[] => {
    switch (id) {
      case "alter":
        return shown.has("agent") ? ["nav-agent"] : [];
      case "pending":
        return [
          ...(hasPersonalAgent ? ["agent-entry-approvals"] : []),
          ...(shown.has("approvals") ? ["nav-approvals"] : []),
        ];
      case "docs":
        return [
          ...(hasPersonalAgent ? ["agent-entry-files"] : []),
          ...(shown.has("memory") ? ["nav-memory"] : []),
        ];
      case "tools":
        // The disclosure shows only with more than one tool item (NavList's `tools.length > 1`).
        if (tools.length > 1) return ["workspace-tools"];
        return tools[0]?.id === "skills" ? ["nav-skills"] : [];
      case "team-chat":
        return shown.has("chat") ? ["nav-chat"] : [];
      case "work-zone":
        return shown.has("work-zone") ? ["nav-work-zone"] : [];
      case "mini-apps":
        return shown.has("mini-apps") ? ["nav-mini-apps"] : [];
      case "search":
        return ["open-search"];
      case "settings":
        return ["user-menu"];
    }
  };
  const copy = TOUR_COPY[lang].steps;
  const out: TourStep[] = [];
  for (const def of TOUR_STEPS) {
    const catalog = isDesktop ? def.anchors.desktop : def.anchors.phone;
    const anchors = usable(def.id).filter((a) => catalog.includes(a));
    const [anchor] = anchors;
    if (!anchor) continue;
    const text = copy[def.id];
    out.push({
      id: def.id,
      anchor,
      anchors,
      side: def.side,
      drawer: !isDesktop && def.phoneDrawer,
      title: text.title,
      body: def.id === "search" && !isDesktop ? copy.search.phoneBody : text.body,
    });
  }
  return out;
}

/**
 * The anchor to spotlight once the step is reached: the first of its anchors on the page (`present` answers whether an
 * element with that test id is there and visible), or null, which drops the step so the count stays true.
 */
export function anchorFor(
  step: Pick<TourStep, "anchors">,
  present: (testId: string) => boolean,
): string | null {
  return step.anchors.find((id) => present(id)) ?? null;
}
