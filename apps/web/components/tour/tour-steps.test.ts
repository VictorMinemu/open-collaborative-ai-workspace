import type { MeResponse, Permission } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { type NavItem, visibleNavItems } from "@/components/shell/nav";
import { anchorFor, stepsFor, TOUR_COPY, TOUR_STEPS, type TourStepId } from "./tour-steps";

/** Phase 35 (D-09, D-10; UI-SPEC § 5): the fixed catalog, filtered by the rail's own visibility rule. */
const me = { personalAgents: undefined } as MeResponse;
const visibleWith = (...allowed: Permission[]) => visibleNavItems((p) => allowed.includes(p), me);
const ids = (steps: { id: TourStepId }[]) => steps.map((s) => s.id);
const base: Permission[] = ["skill.use", "memory.read", "bot.read"];

describe("stepsFor", () => {
  it("lists 7 steps for a member with a personal agent and neither Work Zone nor Mini apps", () => {
    const steps = stepsFor({
      visible: visibleWith(...base),
      hasPersonalAgent: true,
      isDesktop: true,
      lang: "es",
    });
    expect(ids(steps)).toEqual(["alter", "pending", "docs", "tools", "team-chat", "search", "settings"]);
  });

  it("lists 9 with Work Zone and Mini apps after Team chat", () => {
    const visible = visibleWith(...base, "work_session.read", "mini_app.use");
    const steps = stepsFor({ visible, hasPersonalAgent: true, isDesktop: true, lang: "en" });
    expect(ids(steps)).toEqual([
      "alter",
      "pending",
      "docs",
      "tools",
      "team-chat",
      "work-zone",
      "mini-apps",
      "search",
      "settings",
    ]);
  });

  it("anchors Pending and Docs in the Agent section with a personal agent, falling back to the rail", () => {
    const steps = stepsFor({
      visible: visibleWith(...base),
      hasPersonalAgent: true,
      isDesktop: true,
      lang: "en",
    });
    const pending = steps.find((s) => s.id === "pending");
    const docs = steps.find((s) => s.id === "docs");
    expect(pending?.anchor).toBe("agent-entry-approvals");
    expect(pending?.anchors).toEqual(["agent-entry-approvals", "nav-approvals"]);
    expect(docs?.anchor).toBe("agent-entry-files");
    expect(docs?.anchors).toEqual(["agent-entry-files", "nav-memory"]);
  });

  it("drops Pending and Docs without a personal agent, bot.read and memory.read", () => {
    const steps = stepsFor({
      visible: visibleWith("skill.use"),
      hasPersonalAgent: false,
      isDesktop: true,
      lang: "en",
    });
    expect(ids(steps)).not.toContain("pending");
    expect(ids(steps)).not.toContain("docs");
  });

  it("anchors Pending and Docs on the rail without a personal agent", () => {
    const steps = stepsFor({
      visible: visibleWith(...base),
      hasPersonalAgent: false,
      isDesktop: true,
      lang: "en",
    });
    expect(steps.find((s) => s.id === "pending")?.anchors).toEqual(["nav-approvals"]);
    expect(steps.find((s) => s.id === "docs")?.anchors).toEqual(["nav-memory"]);
  });

  it("anchors Tools on the disclosure only when NavList shows it, otherwise on Skills, otherwise drops it", () => {
    const tools = (visible: readonly NavItem[]) =>
      stepsFor({ visible, hasPersonalAgent: true, isDesktop: true, lang: "en" }).find(
        (s) => s.id === "tools",
      );
    // Skills, Teams, Specialists, Memory, Action reviews: more than one tool item, so the disclosure shows.
    expect(tools(visibleWith(...base))?.anchors).toEqual(["workspace-tools"]);
    const pick = (...keep: string[]) => visibleWith(...base).filter((i) => keep.includes(i.id));
    expect(tools(pick("agent", "chat", "skills"))?.anchors).toEqual(["nav-skills"]);
    expect(tools(pick("agent", "chat", "teams"))).toBeUndefined();
    expect(tools(pick("agent", "chat"))).toBeUndefined();
  });

  it("keeps Team chat and My Alter only while their rail entries show", () => {
    const steps = stepsFor({
      visible: visibleWith(...base).filter((i) => i.id !== "agent" && i.id !== "chat"),
      hasPersonalAgent: false,
      isDesktop: true,
      lang: "en",
    });
    expect(ids(steps)).not.toContain("alter");
    expect(ids(steps)).not.toContain("team-chat");
    expect(ids(steps).slice(-2)).toEqual(["search", "settings"]);
  });

  it("never anchors inside the Agent section's local More tools", () => {
    for (const step of TOUR_STEPS) {
      expect(step.anchors.desktop).not.toContain("agent-more-tools");
      expect(step.anchors.phone).not.toContain("agent-more-tools");
    }
  });

  it("resolves the drawer and the search copy for the viewport", () => {
    const visible = visibleWith(...base, "work_session.read", "mini_app.use");
    const phone = stepsFor({ visible, hasPersonalAgent: true, isDesktop: false, lang: "es" });
    const desk = stepsFor({ visible, hasPersonalAgent: true, isDesktop: true, lang: "es" });
    expect(phone.filter((s) => s.drawer).map((s) => s.id)).toEqual(ids(phone).slice(0, 7));
    expect(desk.every((s) => !s.drawer)).toBe(true);
    expect(phone.find((s) => s.id === "search")?.body).not.toContain("{shortcut}");
    expect(desk.find((s) => s.id === "search")?.body).toContain("{shortcut}");
    expect(desk.find((s) => s.id === "alter")).toMatchObject({ title: "Tu Alter", side: "right" });
  });
});

describe("anchorFor", () => {
  const [pending] = stepsFor({
    visible: visibleWith(...base),
    hasPersonalAgent: true,
    isDesktop: true,
    lang: "en",
  }).filter((s) => s.id === "pending");
  if (!pending) throw new Error("pending step missing");

  it("returns the first present anchor, falling back to the rail entry", () => {
    expect(anchorFor(pending, () => true)).toBe("agent-entry-approvals");
    expect(anchorFor(pending, (id) => id === "nav-approvals")).toBe("nav-approvals");
  });

  it("returns null when no anchor of the step is on the page", () => {
    expect(anchorFor(pending, () => false)).toBeNull();
  });
});

/** UI-SPEC § 5 and § Copywriting "Tour", copied from the approved tables. */
const SPEC: Record<"es" | "en", Record<string, [string, string]>> = {
  es: {
    alter: [
      "Tu Alter",
      "Tu agente personal y sus chats. Escríbele o díctale lo que necesites; solo tú lees esas conversaciones.",
    ],
    pending: [
      "Pendiente",
      "Aquí esperan las decisiones que te tocan: aprobaciones, preguntas y tarjetas de tus agentes. Nada importante se hace sin tu visto bueno.",
    ],
    docs: [
      "Documentos y memoria",
      "Los archivos de tu Alter y lo que recuerda de ti, incluido tu perfil. Puedes leerlo y corregirlo cuando quieras.",
    ],
    tools: [
      "Herramientas",
      "Aquí están Habilidades y el resto de herramientas de tu espacio. Para conectar una cuenta o crear una rutina, pídeselo a tu Alter en el chat.",
    ],
    "team-chat": [
      "Chat de equipo",
      "Canales y mensajes directos con tus compañeros. Menciona a un agente con @ para que participe.",
    ],
    "work-zone": [
      "Work Zone",
      "Sesiones de Codex, Claude Code u OpenCode en tus proyectos, controladas desde aquí. Tu equipo puede seguirlas y darles instrucciones.",
    ],
    "mini-apps": [
      "Mini apps",
      "Pequeñas aplicaciones que tu empresa o tus agentes crean para tareas concretas, como formularios o paneles.",
    ],
    search: [
      "Buscar",
      "Encuentra mensajes, archivos, tarjetas y memoria desde cualquier sitio. Atajo: {shortcut}.",
    ],
    "search-phone": ["Buscar", "Encuentra mensajes, archivos, tarjetas y memoria desde cualquier sitio."],
    settings: [
      "Tu cuenta y ajustes",
      "Tema, notificaciones, perfil y ajustes. Aquí también está «Ver tutorial» por si quieres repetir esta visita.",
    ],
  },
  en: {
    alter: [
      "Your Alter",
      "Your personal agent and its chats. Write or dictate what you need; only you can read those conversations.",
    ],
    pending: [
      "Pending",
      "Decisions waiting for you land here: approvals, questions and cards from your agents. Nothing important happens without your say.",
    ],
    docs: [
      "Docs and memory",
      "Your Alter's files and what it remembers about you, your profile included. Read and correct them any time.",
    ],
    tools: [
      "Tools",
      "Skills and your workspace's other tools live here. To connect an account or set up a routine, ask your Alter in the chat.",
    ],
    "team-chat": [
      "Team chat",
      "Channels and direct messages with your teammates. Mention an agent with @ to bring it in.",
    ],
    "work-zone": [
      "Work Zone",
      "Codex, Claude Code or OpenCode sessions on your projects, run from here. Your team can follow them and steer.",
    ],
    "mini-apps": [
      "Mini apps",
      "Small apps your company or your agents build for specific jobs, such as forms or dashboards.",
    ],
    search: ["Search", "Find messages, files, cards and memory from anywhere. Shortcut: {shortcut}."],
    "search-phone": ["Search", "Find messages, files, cards and memory from anywhere."],
    settings: [
      "Your account and settings",
      "Theme, notifications, profile and settings. “Take the tour” is here too, if you want this walk-through again.",
    ],
  },
};

describe("the catalog", () => {
  it("runs the nine UI-SPEC steps in order, steps 1-7 inside the phone drawer", () => {
    expect(TOUR_STEPS.map((s) => s.id)).toEqual([
      "alter",
      "pending",
      "docs",
      "tools",
      "team-chat",
      "work-zone",
      "mini-apps",
      "search",
      "settings",
    ]);
    expect(TOUR_STEPS.map((s) => s.phoneDrawer)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
    expect(TOUR_STEPS.find((s) => s.id === "search")?.anchors).toEqual({
      desktop: ["open-search"],
      phone: ["open-search"],
    });
    expect(TOUR_STEPS.find((s) => s.id === "settings")?.anchors.desktop).toEqual(["user-menu"]);
  });

  it.each(["es", "en"] as const)("carries every %s title and body exactly as the UI-SPEC", (lang) => {
    const copy = TOUR_COPY[lang];
    for (const step of TOUR_STEPS) {
      const own = copy.steps[step.id];
      expect(own.title).toBe(SPEC[lang][step.id]?.[0]);
      expect(own.body).toBe(SPEC[lang][step.id]?.[1]);
      expect(own.title.length > 0 && own.body.length > 0).toBe(true);
    }
    expect(copy.steps.search.phoneBody).toBe(SPEC[lang]["search-phone"]?.[1]);
    expect(copy.steps.search.phoneBody).not.toContain("{shortcut}");
  });

  it("carries the tour strings in both languages", () => {
    expect(TOUR_COPY.es).toMatchObject({
      count: "{n} de {N}",
      back: "Atrás",
      next: "Siguiente",
      skip: "Saltar tutorial",
      done: "Listo",
      endStatus: "Tutorial terminado.",
      skipStatus: "Tutorial saltado. Puedes verlo otra vez desde tu menú de usuario.",
      menuItem: "Ver tutorial",
    });
    expect(TOUR_COPY.en).toMatchObject({
      count: "{n} of {N}",
      back: "Back",
      next: "Next",
      skip: "Skip tour",
      done: "Done",
      endStatus: "Tour finished.",
      skipStatus: "Tour skipped. You can take it again from your user menu.",
      menuItem: "Take the tour",
    });
  });

  it("never claims Work Zone content for search", () => {
    for (const lang of ["es", "en"] as const) {
      expect(TOUR_COPY[lang].steps.search.body).not.toMatch(/work zone/i);
      expect(TOUR_COPY[lang].steps.search.phoneBody).not.toMatch(/work zone/i);
    }
  });
});
