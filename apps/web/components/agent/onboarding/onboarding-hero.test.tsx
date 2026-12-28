import { createRef, type ReactNode, type Ref } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEmptyCase } from "@/components/agent/model";
import { language, type Say } from "@/components/agent/today/language";
import {
  HERO_LATER_DAYS,
  type HeroStatus,
  heroLaterKey,
  OnboardingPanel,
  readHeroLater,
  writeHeroLater,
} from "./onboarding-hero";

/**
 * Phase 33 (D-01, UI-SPEC § 1): the onboarding hero rendered to static markup in node, in both languages. Buttons are
 * recorded with their props by test id so a test runs what pressing one runs (the interview.test.tsx harness). Focus
 * moves, real presses and the screenshots are the e2e specs'.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({ controls: new Map<string, Record<string, unknown>>() }));

vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      const testId = (props as Recorded)["data-testid"];
      if (typeof testId === "string") h.controls.set(testId, props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});

const EN = language(false);
const ES = language(true);

/** The control recorded under `testId`, failing the test when it never rendered. */
function control(testId: string): Recorded {
  const props = h.controls.get(testId);
  if (!props) throw new Error(`no control recorded as ${testId}`);
  return props;
}

const press = (testId: string) => (control(testId).onClick as () => void)();

/** One test id's element, from its opening tag to the end of its markup. */
const elementOf = (html: string, testId: string, close = "</button>") => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(close, start) + close.length);
};

/** The opening tag of the element carrying `testId` (its attributes and classes). */
const tagOf = (html: string, testId: string) => {
  const start = html.lastIndexOf("<", html.indexOf(`data-testid="${testId}"`));
  return html.slice(start, html.indexOf(">", start) + 1);
};

/** The opening tag of the first element whose attributes contain `needle`. */
const tagWith = (html: string, needle: string) => {
  const at = html.indexOf(needle);
  if (at < 0) return "";
  const start = html.lastIndexOf("<", at);
  return html.slice(start, html.indexOf(">", start) + 1);
};

/** The visible text of a markup fragment (tags dropped, entities decoded as the tests need them). */
const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");

type RenderInput = {
  say?: Say;
  first?: string;
  case?: AgentEmptyCase;
  status?: HeroStatus;
  start?: (say: Say) => void;
  refused?: boolean;
  collapsed?: boolean;
  hasRequest?: boolean;
  onLater?: () => void;
  compactRef?: Ref<HTMLButtonElement>;
  children?: ReactNode;
};

function render(input: RenderInput = {}) {
  const say = input.say ?? EN;
  return renderToStaticMarkup(
    <OnboardingPanel
      say={say}
      first={input.first ?? "Ana"}
      noAgent={{
        case: input.case ?? "create",
        status: input.status ?? "idle",
        start: input.start ?? vi.fn(),
        ...(input.refused ? { refused: true } : {}),
      }}
      collapsed={input.collapsed ?? false}
      hasRequest={input.hasRequest ?? false}
      onLater={input.onLater ?? vi.fn()}
      {...(input.compactRef ? { compactRef: input.compactRef } : {})}
    >
      {input.children}
    </OnboardingPanel>,
  );
}

const PROMISE_EN = [
  "Your Alter learns the tools you use, how you work and how you write, and starts taking work off your plate today.",
  "It takes about 10 minutes. Skip any question; nothing is saved or sent without you seeing it.",
];
const PROMISE_ES = [
  "Tu Alter aprende qué herramientas usas, cómo trabajas y cómo escribes, y empieza a quitarte trabajo desde hoy.",
  "Son unos 10 minutos. Puedes saltarte cualquier pregunta, y nada se guarda ni se envía sin que lo veas.",
];

beforeEach(() => {
  h.controls.clear();
});

describe("OnboardingPanel: the create case", () => {
  it("renders the orb, greeting, promise and both actions in English", () => {
    const html = render();
    const section = tagOf(html, "onboarding-hero");
    expect(section.startsWith("<section")).toBe(true);
    expect(section).toContain('data-case="create"');
    expect(section).toContain('aria-label="Set up your Alter"');

    const panel = tagOf(html, "onboarding-panel");
    for (const cls of [
      "rounded-3xl",
      "bg-(--fog-panel)",
      "p-4",
      "sm:p-6",
      "lg:p-8",
      "shadow-(--shadow-raised)",
    ])
      expect(panel).toContain(cls);
    expect(panel).not.toMatch(/backdrop/);
    // IN-04: the entrance moves opacity only (tw-animate-css's `enter` also animates `filter: blur`).
    expect(panel).toContain("motion-safe:animate-[ocw-fog-in_500ms_ease-out_both]");
    expect(panel).not.toContain("animate-in");

    const orb = tagWith(html, "ocw-fog-orb");
    expect(orb).toContain('aria-hidden="true"');
    expect(orb).toContain("size-11");

    expect(html).toContain(">Hello, Ana</h2>");
    const heading = html.slice(
      html.lastIndexOf("<h2", html.indexOf("Hello, Ana")),
      html.indexOf("Hello, Ana"),
    );
    expect(heading).toContain("wrap-anywhere");
    expect(heading).toContain("text-balance");

    const [one, two] = PROMISE_EN as [string, string];
    expect(textOf(html)).toContain(one);
    expect(textOf(html)).toContain(two);
    const lineOne = html.slice(
      html.lastIndexOf("<p", html.indexOf("Your Alter learns")),
      html.indexOf("Your Alter"),
    );
    expect(lineOne).toContain("text-foreground");
    const lineTwo = html.slice(
      html.lastIndexOf("<p", html.indexOf("It takes about")),
      html.indexOf("It takes about"),
    );
    expect(lineTwo).toContain("text-muted-foreground");

    const cta = elementOf(html, "onboarding-start");
    expect(textOf(cta)).toBe("Set up my Alter");
    expect(cta).toContain("glass-primary");
    const arrow = cta.slice(cta.indexOf("<svg"), cta.indexOf(">", cta.indexOf("<svg")) + 1);
    expect(arrow).toContain("lucide-arrow-right");
    expect(arrow).toContain('aria-hidden="true"');
    expect(tagOf(html, "onboarding-start")).not.toMatch(/ disabled=""|aria-disabled="true"|data-disabled=""/);

    const later = elementOf(html, "onboarding-later");
    expect(textOf(later)).toBe("Not now");
    expect(later).toContain("text-muted-foreground");
    expect(control("onboarding-later").variant).toBe("ghost");
    expect(control("onboarding-start").size).toBe("lg");

    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('role="alert"');
  });

  it("speaks Spanish with a Spanish say", () => {
    const html = render({ say: ES });
    expect(tagOf(html, "onboarding-hero")).toContain('aria-label="Preparar tu Alter"');
    expect(html).toContain(">Hola, Ana</h2>");
    for (const line of PROMISE_ES) expect(textOf(html)).toContain(line);
    expect(textOf(elementOf(html, "onboarding-start"))).toBe("Preparar mi Alter");
    expect(textOf(elementOf(html, "onboarding-later"))).toBe("Ahora no");
  });

  it("greets without a name when the first name is empty", () => {
    expect(render({ first: "" })).toContain(">Hello</h2>");
    expect(render({ first: "  ", say: ES })).toContain(">Hola</h2>");
  });

  it("IN-04: nothing on the fog stage animates or applies a filter (no brightness hover, no animate-in)", () => {
    const html = render();
    expect(html).not.toMatch(/brightness|blur|animate-in/);
    expect(tagOf(html, "onboarding-start")).toContain("hover:bg-primary");
    expect(tagWith(html, 'data-testid="onboarding-actions"')).toContain(
      "motion-safe:animate-[ocw-fog-in_500ms_ease-out_100ms_both]",
    );
  });

  it("lays the actions out for touch and for the desk", () => {
    const html = render();
    const cta = tagOf(html, "onboarding-start");
    for (const cls of ["w-full", "h-12", "sm:w-auto", "sm:h-11", "whitespace-nowrap"])
      expect(cta).toContain(cls);
    const later = tagOf(html, "onboarding-later");
    for (const cls of ["w-full", "sm:w-auto", "max-lg:h-11", "lg:h-9"]) expect(later).toContain(cls);
    const row = tagWith(html, 'data-testid="onboarding-actions"');
    for (const cls of ["flex-col", "sm:flex-row", "sm:flex-wrap", "gap-2", "sm:gap-3"])
      expect(row).toContain(cls);
    expect(row).not.toContain("aria-busy");
  });

  it("presses: the CTA calls start once with say, Not now calls onLater once", () => {
    const start = vi.fn();
    const onLater = vi.fn();
    render({ start, onLater });
    press("onboarding-start");
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(EN);
    expect(onLater).not.toHaveBeenCalled();
    press("onboarding-later");
    expect(onLater).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("renders children inside the panel after the hero", () => {
    const html = render({ children: <p data-testid="today-block">inbox</p> });
    const panelAt = html.indexOf('data-testid="onboarding-panel"');
    const blockAt = html.indexOf('data-testid="today-block"');
    expect(blockAt).toBeGreaterThan(html.indexOf('data-testid="onboarding-later"'));
    expect(blockAt).toBeGreaterThan(panelAt);
    expect(html.indexOf("</section>")).toBeGreaterThan(blockAt);
  });
});

describe("OnboardingPanel: creating, failed and offline", () => {
  it("creating: the CTA is busy and a status line repeats it", () => {
    for (const [say, label] of [
      [EN, "Setting up your Alter…"],
      [ES, "Preparando tu Alter…"],
    ] as const) {
      h.controls.clear();
      const html = render({ say, status: "creating" });
      const cta = elementOf(html, "onboarding-start");
      expect(tagOf(html, "onboarding-start")).toMatch(/ disabled=""|aria-disabled="true"/);
      expect(cta).toContain("animate-spin");
      expect(textOf(cta)).toBe(label);
      expect(control("onboarding-start").disabled).toBe(true);
      expect(tagWith(html, 'data-testid="onboarding-actions"')).toContain('aria-busy="true"');
      const statuses = html.match(/role="status"/g) ?? [];
      expect(statuses).toHaveLength(1);
      const status = html.slice(html.lastIndexOf("<p", html.indexOf('role="status"')));
      expect(textOf(status.slice(0, status.indexOf("</p>")))).toBe(label);
      expect(html).not.toContain('role="alert"');
      // IN-07: the focused button keeps its name, so the status line is the one announcement of "creating".
      expect(tagOf(html, "onboarding-start")).toContain(
        `aria-label="${say === ES ? "Preparar mi Alter" : "Set up my Alter"}"`,
      );
    }
  });

  it("failed: an alert under the actions and the CTA enabled again", () => {
    for (const [say, sentence] of [
      [EN, "Couldn't set up your Alter. Try again."],
      [ES, "No he podido preparar tu Alter. Inténtalo de nuevo."],
    ] as const) {
      h.controls.clear();
      const html = render({ say, status: "failed" });
      const alertAt = html.indexOf('role="alert"');
      expect(alertAt).toBeGreaterThan(html.indexOf('data-testid="onboarding-later"'));
      const alert = html.slice(html.lastIndexOf("<p", alertAt));
      expect(alert.slice(0, alert.indexOf(">"))).toContain("text-destructive");
      expect(textOf(alert.slice(0, alert.indexOf("</p>")))).toBe(sentence);
      expect(control("onboarding-start").disabled).toBe(false);
      expect(html).not.toContain('role="status"');
    }
  });

  it("offline: the offline sentence as the alert", () => {
    for (const [say, sentence] of [
      [EN, "You're offline. Try again when you're back online."],
      [ES, "Estás sin conexión. Inténtalo cuando vuelvas a tenerla."],
    ] as const) {
      const html = render({ say, status: "offline" });
      const alert = html.slice(html.lastIndexOf("<p", html.indexOf('role="alert"')));
      expect(textOf(alert.slice(0, alert.indexOf("</p>")))).toBe(sentence);
    }
  });
});

describe("OnboardingPanel: cap, denied and off", () => {
  const SENTENCES = {
    cap: [
      "Tu organización ha llegado al límite de agentes personales. Pide a un administrador que lo amplíe.",
      "Your organization has reached its limit of personal agents. Ask an admin to raise it.",
    ],
    denied: [
      "Los agentes personales están desactivados para ti. Pide acceso a un administrador si lo necesitas.",
      "Personal agents are turned off for you. Ask an admin if you need one.",
    ],
    off: ["Tu organización no usa agentes personales.", "Your organization doesn't use personal agents."],
  } as const;

  for (const which of ["cap", "denied", "off"] as const) {
    it(`${which}: the sentence in the same panel, no buttons`, () => {
      for (const [say, sentence, greeting] of [
        [EN, SENTENCES[which][1], "Hello, Ana"],
        [ES, SENTENCES[which][0], "Hola, Ana"],
      ] as const) {
        const html = render({ say, case: which, status: "failed" });
        expect(tagOf(html, "onboarding-hero")).toContain(`data-case="${which}"`);
        expect(html).toContain('data-testid="onboarding-panel"');
        expect(html).toContain(`>${greeting}</h2>`);
        expect(textOf(html)).toContain(sentence);
        expect(html).not.toContain("onboarding-start");
        expect(html).not.toContain("onboarding-later");
        expect(html).not.toContain("<button");
        expect(html).not.toContain('role="alert"');
        expect(html.includes("ocw-fog-orb")).toBe(which !== "off");
      }
    });
  }

  it("WR-07: after a refused create, the sentence is announced and the heading takes the focus", () => {
    for (const which of ["cap", "denied"] as const) {
      const html = render({ case: which, refused: true });
      const alert = html.slice(html.lastIndexOf("<p", html.indexOf('role="alert"')));
      expect(textOf(alert.slice(0, alert.indexOf("</p>")))).toBe(SENTENCES[which][1]);
      // The heading can take the focus the unmounted button had (moved there in an effect).
      expect(tagWith(html, "<h2")).toContain('tabindex="-1"');
      expect(tagWith(html, "<h2")).toContain('data-testid="onboarding-heading"');
    }
    // Known on load (not a refused press): no alert, and the heading is not focusable.
    const quiet = render({ case: "cap" });
    expect(quiet).not.toContain('role="alert"');
    expect(tagWith(quiet, "<h2")).not.toContain("tabindex");
  });

  it("never carries the old no-agent sentences", () => {
    const all = [
      render(),
      render({ say: ES }),
      render({ case: "cap" }),
      render({ say: ES, case: "off" }),
    ].join("");
    for (const old of [
      "Todavía no tienes agente personal",
      "You don’t have a personal agent yet",
      "Create your agent",
      "No agent yet",
      "Creating your agent",
    ])
      expect(all).not.toContain(old);
  });
});

describe("OnboardingPanel: the compact forms", () => {
  const COMPACT = {
    later: [
      "Cuando quieras, preparo tu Alter en unos 10 minutos.",
      "Whenever you like, I'll set up your Alter in about 10 minutes.",
    ],
    request: [
      "También puedo preparar tu Alter, en unos 10 minutos.",
      "I can also set up your Alter, in about 10 minutes.",
    ],
  } as const;

  it("collapsed: greeting, one line and the link, then the children; no orb, promise or Not now", () => {
    for (const [say, line, link, greeting] of [
      [EN, COMPACT.later[1], "Set up my Alter", "Hello, Ana"],
      [ES, COMPACT.later[0], "Preparar mi Alter", "Hola, Ana"],
    ] as const) {
      h.controls.clear();
      const html = render({ say, collapsed: true, children: <p data-testid="today-block">inbox</p> });
      expect(tagOf(html, "onboarding-hero")).toContain('data-case="create"');
      expect(html).toContain(`>${greeting}</h2>`);
      expect(textOf(html)).toContain(line);
      const compact = elementOf(html, "onboarding-start-compact");
      expect(textOf(compact)).toBe(link);
      expect(tagOf(html, "onboarding-start-compact")).toContain("max-lg:h-11");
      // The link starts where the sentence starts when it wraps on a phone: no button padding (the size's px-4).
      const linkClass =
        / class="([^"]*)"/.exec(tagOf(html, "onboarding-start-compact"))?.[1]?.split(" ") ?? [];
      expect(linkClass).toContain("px-0");
      expect(linkClass).not.toContain("px-4");
      expect(control("onboarding-start-compact").variant).toBe("link");
      expect(html).not.toContain("ocw-fog-orb");
      expect(html).not.toContain('data-testid="onboarding-start"');
      expect(html).not.toContain("onboarding-later");
      expect(textOf(html)).not.toContain(say(PROMISE_ES[0] as string, PROMISE_EN[0] as string));
      const greetingAt = html.indexOf(greeting);
      const lineAt = textOf(html).indexOf(line);
      expect(lineAt).toBeGreaterThan(textOf(html).indexOf(greeting));
      expect(html.indexOf('data-testid="today-block"')).toBeGreaterThan(
        html.indexOf('data-testid="onboarding-start-compact"'),
      );
      expect(greetingAt).toBeGreaterThan(0);
    }
  });

  it("collapsed: the link calls start once with say", () => {
    const start = vi.fn();
    render({ say: ES, collapsed: true, start });
    press("onboarding-start-compact");
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(ES);
  });

  it("with an open request: the request first, then the request line and the link", () => {
    for (const [say, line] of [
      [EN, COMPACT.request[1]],
      [ES, COMPACT.request[0]],
    ] as const) {
      const html = render({ say, hasRequest: true, children: <p data-testid="request-detail">request</p> });
      const requestAt = html.indexOf('data-testid="request-detail"');
      const text = textOf(html);
      expect(text).toContain(line);
      expect(text.indexOf(line)).toBeGreaterThan(text.indexOf("request"));
      expect(html.indexOf('data-testid="onboarding-start-compact"')).toBeGreaterThan(requestAt);
      expect(requestAt).toBeGreaterThan(html.indexOf("</h2>"));
      expect(html).not.toContain("ocw-fog-orb");
      expect(html).not.toContain("onboarding-later");
      expect(text).not.toContain(say(COMPACT.later[0], COMPACT.later[1]));
    }
  });

  it("creating from the compact link: the link is disabled and the status line follows it", () => {
    for (const hasRequest of [false, true]) {
      h.controls.clear();
      const html = render({ collapsed: !hasRequest, hasRequest, status: "creating" });
      expect(control("onboarding-start-compact").disabled).toBe(true);
      expect(tagOf(html, "onboarding-start-compact")).toMatch(/ disabled=""|aria-disabled="true"/);
      const statusAt = html.indexOf('role="status"');
      expect(statusAt).toBeGreaterThan(html.indexOf('data-testid="onboarding-start-compact"'));
      expect(html.match(/role="status"/g) ?? []).toHaveLength(1);
    }
  });

  it("a failure from the compact link shows the alert after it", () => {
    const html = render({ collapsed: true, status: "offline" });
    expect(html.indexOf('role="alert"')).toBeGreaterThan(
      html.indexOf('data-testid="onboarding-start-compact"'),
    );
    expect(control("onboarding-start-compact").disabled).toBe(false);
  });

  it("attaches compactRef to the compact link", () => {
    const ref = createRef<HTMLButtonElement>();
    render({ collapsed: true, compactRef: ref });
    expect(control("onboarding-start-compact").ref).toBe(ref);
  });

  it("cap, denied and off ignore collapsed and hasRequest", () => {
    const html = render({ case: "cap", collapsed: true, hasRequest: true });
    expect(html).not.toContain("onboarding-start-compact");
    expect(html).not.toContain("<button");
    expect(textOf(html)).toContain("Your organization has reached its limit of personal agents.");
  });
});

describe("The 7-day 'Ahora no' memory", () => {
  const SCOPE = "org-1/user-1";
  const DAY = 86_400_000;
  const T0 = Date.parse("2026-12-28T10:00:00.000Z");

  function memoryStore() {
    const values = new Map<string, string>();
    return {
      values,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
  }
  const throwing = {
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };

  it("keys the memory per organization and person", () => {
    expect(heroLaterKey("org/user")).toBe("ocw.onboardingHero.later/org/user");
    expect(HERO_LATER_DAYS).toBe(7);
  });

  it("writes now as an ISO time under the key", () => {
    const store = memoryStore();
    writeHeroLater(store, SCOPE, new Date(T0));
    expect(store.values.get(heroLaterKey(SCOPE))).toBe("2026-12-28T10:00:00.000Z");
  });

  it("reads true from that time until exactly 7 days later", () => {
    const store = memoryStore();
    writeHeroLater(store, SCOPE, new Date(T0));
    expect(readHeroLater(store, SCOPE, new Date(T0))).toBe(true);
    expect(readHeroLater(store, SCOPE, new Date(T0 + 3 * DAY))).toBe(true);
    expect(readHeroLater(store, SCOPE, new Date(T0 + 7 * DAY))).toBe(true);
  });

  it("reads false at 7 days plus 1 ms", () => {
    const store = memoryStore();
    writeHeroLater(store, SCOPE, new Date(T0));
    expect(readHeroLater(store, SCOPE, new Date(T0 + 7 * DAY + 1))).toBe(false);
  });

  it("reads false for another person or organization", () => {
    const store = memoryStore();
    writeHeroLater(store, SCOPE, new Date(T0));
    expect(readHeroLater(store, "org-1/user-2", new Date(T0))).toBe(false);
    expect(readHeroLater(store, "org-2/user-1", new Date(T0))).toBe(false);
  });

  it("reads false for a missing, malformed or future-dated value", () => {
    const store = memoryStore();
    expect(readHeroLater(store, SCOPE, new Date(T0))).toBe(false);
    for (const bad of ["", "yes", "1", "2026-12-28", "NaN", "2026-13-45T99:00:00.000Z"]) {
      store.values.set(heroLaterKey(SCOPE), bad);
      expect(readHeroLater(store, SCOPE, new Date(T0))).toBe(false);
    }
    store.values.set(heroLaterKey(SCOPE), new Date(T0 + 1).toISOString());
    expect(readHeroLater(store, SCOPE, new Date(T0))).toBe(false);
  });

  it("never throws when the store throws or is missing", () => {
    expect(() => writeHeroLater(throwing, SCOPE, new Date(T0))).not.toThrow();
    expect(readHeroLater(throwing, SCOPE, new Date(T0))).toBe(false);
    expect(() => writeHeroLater(undefined, SCOPE, new Date(T0))).not.toThrow();
    expect(readHeroLater(undefined, SCOPE, new Date(T0))).toBe(false);
    expect(() => writeHeroLater(memoryStore(), SCOPE, new Date(Number.NaN))).not.toThrow();
  });
});
