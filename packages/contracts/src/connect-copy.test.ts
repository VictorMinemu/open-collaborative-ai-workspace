import { describe, expect, it } from "vitest";
import { ConnectErrorCode, ConnectOutcome, ConnectRefusal } from "./connect";
import {
  CONNECT_COPY,
  connectLanguage,
  connectModelSentence,
  connectText,
  FORBIDDEN_CONNECT_WORDS,
  hasForbiddenConnectWord,
} from "./connect-copy";
import { WorkConnectorCallCode } from "./work-connectors";

const placeholders = (s: string) => [...s.matchAll(/\{([a-z]+)\}/g)].map((m) => m[1]).sort();

describe("CONNECT_COPY (D-05, R-07)", () => {
  it("names the provider on the admin card, in Settings and where a member signs in through it (ADR-0182), nowhere else", () => {
    for (const lang of ["en", "es"] as const) {
      const copy = CONNECT_COPY[lang];
      expect(copy.advanced_waiting).toContain("{admins}");
      expect(copy.advanced_settings_waiting).toContain("{services}");
      expect(copy.advanced_inbox_meta).toContain("{date}");
      expect(
        Object.keys(copy)
          .filter((key) => /composio/i.test(copy[key as keyof typeof copy]))
          .sort(),
      ).toEqual(
        [
          "advanced_admin_lead",
          "advanced_disclosure",
          "advanced_field",
          "advanced_off_note",
          "advanced_setup",
          "advanced_settings_disclosure",
          "advanced_settings_lead",
          "source_composio",
          "source_option_composio",
        ].sort(),
      );
    }
  });
  it("keeps the advanced settings copy free of the Composio incident and ends the IT hint as a sentence", () => {
    for (const lang of ["en", "es"] as const) {
      const copy = CONNECT_COPY[lang];
      expect(copy.advanced_settings_disclosure).not.toMatch(/2026|incident/i);
      // Settings shows `advanced_disclosure` beside it, which already says Composio keeps the accounts.
      expect(copy.advanced_settings_disclosure).not.toMatch(/kept by|guarda/i);
      expect(copy.advanced_settings_it.endsWith(".")).toBe(true);
      expect(copy.advanced_settings_lead.trim().length).toBeGreaterThan(0);
    }
  });
  it("both languages have exactly the same keys", () => {
    expect(Object.keys(CONNECT_COPY.es).sort()).toEqual(Object.keys(CONNECT_COPY.en).sort());
    expect(Object.keys(CONNECT_COPY.en).length).toBeGreaterThan(40);
  });

  it("no value in either language holds a forbidden technical word", () => {
    for (const lang of ["en", "es"] as const) {
      for (const [key, value] of Object.entries(CONNECT_COPY[lang])) {
        expect(value.trim().length, `${lang}.${key} empty`).toBeGreaterThan(0);
        expect(FORBIDDEN_CONNECT_WORDS.test(value), `${lang}.${key}: ${value}`).toBe(false);
      }
    }
  });

  it("every {placeholder} in en appears in es, and the reverse", () => {
    for (const key of Object.keys(CONNECT_COPY.en) as Array<keyof typeof CONNECT_COPY.en>) {
      expect(placeholders(CONNECT_COPY.es[key]), key).toEqual(placeholders(CONNECT_COPY.en[key]));
    }
  });

  it("a card summary (the message body every reader, search and notice gets) never names the account (07.41 review LO-02)", () => {
    for (const lang of ["en", "es"] as const) {
      for (const [key, value] of Object.entries(CONNECT_COPY[lang])) {
        if (!key.startsWith("summary_")) continue;
        expect(placeholders(value), `${lang}.${key}`).not.toContain("label");
      }
    }
  });

  it("has a model sentence for every outcome and refusal, at most 300 characters", () => {
    for (const lang of ["en", "es"] as const) {
      for (const code of [...ConnectOutcome.options, ...ConnectRefusal.options]) {
        const s = connectModelSentence(lang, code, { service: "Notion" });
        expect(s.length, `${lang}.${code}`).toBeGreaterThan(0);
        expect(s.length, `${lang}.${code}`).toBeLessThanOrEqual(300);
        expect(s, `${lang}.${code}`).not.toMatch(/\{[a-z]+\}/);
      }
    }
  });

  it("holds the exact UI-SPEC strings the tracer uses", () => {
    expect(CONNECT_COPY.en.kind_label).toBe("Connection");
    expect(CONNECT_COPY.es.kind_label).toBe("Conexión");
    expect(CONNECT_COPY.en.sign_in_cta).toBe("Sign in with {service}");
    expect(CONNECT_COPY.es.sign_in_cta).toBe("Inicia sesión con {service}");
    expect(CONNECT_COPY.en.opens_to_company).toBe("This opens {service} to the whole company.");
    expect(CONNECT_COPY.es.opens_to_company).toBe("Esto abre {service} a toda la empresa.");
    expect(CONNECT_COPY.en.audience_me).toBe("Only you can use it");
    expect(CONNECT_COPY.es.audience_me).toBe("Solo tú podrás usarla");
    expect(CONNECT_COPY.es.opening).toBe("Abriendo {service}…");
    expect(CONNECT_COPY.en.secure_store).toBe("Goes straight to the secure store, never into the chat.");
    expect(CONNECT_COPY.es.read_only).toBe("Solo {name} puede responder.");
    expect(CONNECT_COPY.en.error_key_rejected).toBe(
      "That key didn't work. Copy it again from {service} and paste it here.",
    );
  });

  it("the account choice card (07.41-22) has its own summary per question and its model sentence, in both languages", () => {
    const copy = CONNECT_COPY as unknown as Record<"en" | "es", Record<string, string | undefined>>;
    expect(copy.en.summary_which_mailbox).toBe("Pick the {service} mailbox to use.");
    expect(copy.es.summary_which_mailbox).toBe("Elige el buzón de {service} que quieres usar.");
    expect(copy.en.summary_which_account).toBe("Pick the {service} account to use.");
    expect(copy.es.summary_which_account).toBe("Elige la cuenta de {service} que quieres usar.");
    expect(copy.en.model_account_choice_asked).toBe(
      "I asked the person to choose the account on a card in this chat. Wait for their answer: you will hear back when they choose.",
    );
    expect(copy.es.model_account_choice_asked).toBe(
      "Le pedí a la persona que elija la cuenta en una tarjeta de este chat. Espera su respuesta: te avisaremos cuando elija.",
    );
    // The card's title is the question itself.
    expect(CONNECT_COPY.en.which_mailbox).toBe("Which mailbox?");
    expect(CONNECT_COPY.es.which_mailbox).toBe("¿Qué buzón?");
  });

  it("the sign-in line names the person's word with its provider, and same-named teams ask which (07.41-23 follow-up)", () => {
    const copy = CONNECT_COPY as unknown as Record<"en" | "es", Record<string, string | undefined>>;
    expect(copy.en.service_by_provider).toBe("{service} ({provider})");
    expect(copy.es.service_by_provider).toBe("{service} ({provider})");
    expect(CONNECT_COPY.en.which_named).toBe("Which {name}?");
    expect(CONNECT_COPY.es.which_named).toBe("¿Qué {name}?");
  });
});

describe("07.41 review LO-01, ME-03: stops say what stopped, not that connecting is off", () => {
  it("a service that does not answer is its own outcome and card error; the stops name the service", () => {
    expect(ConnectOutcome.options).toContain("service_down");
    for (const code of ["not_available_here", "advanced_not_yet", "needs_workspace"] as const)
      expect(ConnectErrorCode.options).toContain(code);
    for (const lang of ["en", "es"] as const) {
      for (const code of ["service_down", "not_available_here", "already_connected"] as const)
        expect(connectModelSentence(lang, code, { service: "Notion" }), `${lang}.${code}`).toContain(
          "Notion",
        );
      for (const code of ["not_available_here", "advanced_not_yet", "needs_workspace"] as const)
        expect(connectText(lang, `error_${code}`, { service: "Notion" }), `${lang}.${code}`).toContain(
          "Notion",
        );
    }
    // The audience may be a team: the sentence never says "this person".
    expect(CONNECT_COPY.en.model_already_connected).not.toMatch(/person/u);
    expect(CONNECT_COPY.es.model_already_connected).not.toMatch(/persona/u);
  });
});

describe("the forbidden-word rule", () => {
  it("catches every listed word as a whole word in any case, plurals included", () => {
    for (const word of [
      "MCP",
      "oauth",
      "Server",
      "servers",
      "servidor",
      "servidores",
      "scope",
      "ámbito",
      "Alcance",
      "tool",
      "tools",
      "herramienta",
      "test",
      "prueba",
      "token",
      "URL",
      "url",
      "API",
      "apis",
    ]) {
      expect(hasForbiddenConnectWord(`Connect the ${word} now`), word).toBe(true);
      expect(hasForbiddenConnectWord(word), word).toBe(true);
    }
  });

  it("allows key and clave, and words that only contain a forbidden word", () => {
    for (const ok of [
      "Paste your key",
      "Pega tu clave",
      "Contest",
      "Testigo",
      "Rapidez",
      "Observer",
      "Curl",
      "Atoken",
      "Pruébalo",
      "Servicio",
    ]) {
      expect(hasForbiddenConnectWord(ok), ok).toBe(false);
    }
  });
});

describe('Work Zone copy (07.42; 07.41-UI-SPEC "Work Zone rendering")', () => {
  it("the approval and the call row read exactly as the UI-SPEC says", () => {
    const vars = { runtime: "Claude Code", service: "Zendesk", label: "soporte@", name: "Ana" };
    const spec = [
      ["work_wants_to_use", "Claude Code wants to use Zendesk", "Claude Code quiere usar Zendesk"],
      ["work_changes_data", "Changes data", "Cambia datos"],
      ["work_account", "As soporte@", "Como soporte@"],
      ["work_account_yours", "As your account", "Con tu cuenta"],
      ["work_call_account", "as soporte@", "como soporte@"],
      ["work_see_details", "See details", "Ver detalles"],
      ["work_allow", "Allow", "Permitir"],
      ["work_dont_allow", "Don't allow", "No permitir"],
      ["pill_idle_reader", "Waiting for Ana", "Esperando a Ana"],
      ["work_allowed_by", "Allowed by Ana", "Permitido por Ana"],
      ["work_code_approval_denied", "Not allowed. Nothing was sent.", "No permitido. No se envió nada."],
      [
        "work_code_approval_expired",
        "No answer in time. Nothing was sent.",
        "Sin respuesta a tiempo. No se envió nada.",
      ],
      [
        "work_code_plan_mode",
        "This session is only planning, so Zendesk can't change anything.",
        "Esta sesión solo planifica, así que Zendesk no puede cambiar nada.",
      ],
    ] as const;
    for (const [key, en, es] of spec) {
      expect(connectText("en", key, vars), key).toBe(en);
      expect(connectText("es", key, vars), key).toBe(es);
    }
  });

  it("an account of the author's own says whose it is, with its label only where the reader may see one", () => {
    expect(connectText("en", "work_call_account_theirs", { name: "Ana" })).toBe("as Ana's account");
    expect(connectText("es", "work_call_account_theirs", { name: "Ana" })).toBe("con la cuenta de Ana");
    expect(connectText("en", "work_call_account_yours_named", { label: "a@b.es" })).toBe(
      "as your account (a@b.es)",
    );
    expect(connectText("es", "work_call_account_yours_named", { label: "a@b.es" })).toBe(
      "con tu cuenta (a@b.es)",
    );
  });

  it("every way a call can end has a sentence, and none shows its code", () => {
    for (const lang of ["en", "es"] as const)
      for (const code of WorkConnectorCallCode.options) {
        const sentence = connectText(lang, `work_code_${code}`, { service: "Zendesk" });
        expect(sentence, `${lang}.${code}`).toMatch(/\.$/);
        expect(sentence.length, `${lang}.${code}`).toBeLessThanOrEqual(90);
        expect(sentence, `${lang}.${code}`).not.toMatch(/[_{}]/);
      }
  });
});

describe("helpers", () => {
  it("connectLanguage: es for any es-* navigator language, else en", () => {
    expect(connectLanguage("es")).toBe("es");
    expect(connectLanguage("es-ES")).toBe("es");
    expect(connectLanguage("ES-mx")).toBe("es");
    expect(connectLanguage("en-GB")).toBe("en");
    expect(connectLanguage("fr")).toBe("en");
    expect(connectLanguage("")).toBe("en");
    expect(connectLanguage(undefined)).toBe("en");
    expect(connectLanguage(null)).toBe("en");
  });

  it("connectText fills only the named placeholders and leaves others visible", () => {
    expect(connectText("es", "sign_in_cta", { service: "Notion" })).toBe("Inicia sesión con Notion");
    expect(connectText("en", "sign_in_cta")).toBe("Sign in with {service}");
    // A value is inserted once, never re-read as a template.
    expect(connectText("en", "sign_in_cta", { service: "{name}" })).toBe("Sign in with {name}");
  });
});
