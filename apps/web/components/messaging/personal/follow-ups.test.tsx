import { readFileSync } from "node:fs";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as ApiModule from "@/lib/api";
import { api } from "@/lib/api";
import { takePrefill, useComposerPrefill } from "@/lib/composer-prefill";
import { PERSONAL_WA_COPY } from "../personal-copy";
import {
  type FollowUpRule,
  followUpMenu,
  followUpMeta,
  followUpRules,
  openAgentWithText,
  WhatsAppFollowUpsView,
} from "./follow-ups";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return { ...actual, api: { ...actual.api, post: vi.fn(), get: vi.fn(), put: vi.fn(), patch: vi.fn() } };
});

/**
 * Phase 34 (D-04, UI-SPEC § 5, W2, W5, T-34-17-02/03): the follow-ups list on the WhatsApp page. Rules are listed,
 * paused, resumed and deleted here; they are created only through Alter, so the empty state prefills the agent DM's
 * composer and sends nothing. Without a DOM the list renders to static markup and the rules run through the helpers.
 */
const es = PERSONAL_WA_COPY.es;
const BOT = "20000000-0000-4000-8000-000000000001";
const OTHER_BOT = "20000000-0000-4000-8000-000000000002";
const DM = "30000000-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const rule = (n: number, over: Partial<FollowUpRule> = {}): FollowUpRule => ({
  id: `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  name: `Regla ${n}`,
  instructions: `Cuando alguien me pida una función nueva, ábreme un chat (${n})`,
  status: "active",
  agent: { id: BOT, displayName: "Alter", personal: true },
  source: "personal_whatsapp",
  trigger: {
    kind: "schedule",
    schedule: { cron: "*/10 * * * *", timeZone: "Europe/Madrid" },
    webhook: null,
    mailbox: null,
  },
  lastRun: null,
  ...over,
});
const view = (over: Partial<Parameters<typeof WhatsAppFollowUpsView>[0]> = {}) =>
  render(
    <WhatsAppFollowUpsView
      language="es"
      rules={[rule(1), rule(2, { status: "paused" })]}
      disconnected={false}
      disabled={false}
      now={NOW}
      onPause={() => {}}
      onResume={() => {}}
      onDelete={() => {}}
      onCreate={() => {}}
      {...over}
    />,
  );

afterEach(() => {
  useComposerPrefill.setState({ pending: null });
});

describe("the rules", () => {
  it("keeps only this agent's personal_whatsapp automations", () => {
    const rows = followUpRules(
      [
        rule(1),
        rule(2, { source: null }),
        rule(3, { source: undefined }),
        rule(4, { agent: { id: OTHER_BOT, displayName: "Otro", personal: true } }),
        rule(5, { status: "paused" }),
      ],
      BOT,
    );
    expect(rows.map((r) => r.name)).toEqual(["Regla 1", "Regla 5"]);
  });

  it("lists each rule with its clamped text, its cadence and its state", () => {
    const out = view();
    expect(out.match(/data-testid="whatsapp-follow-up-row"/g)).toHaveLength(2);
    expect(out).toContain('data-status="active"');
    expect(out).toContain('data-status="paused"');
    expect(out).toContain("Cada 10 min · Activo");
    expect(out).toContain(es["followUps.paused"]);
    expect(out).toContain("ábreme un chat (1)");
    // The rule text is untrusted: it is clamped and never a link or markup (W5).
    expect(out).toMatch(/line-clamp|-webkit-line-clamp|WebkitLineClamp/);
    expect(out).not.toMatch(/<a [^>]*>[^<]*ábreme/);
    expect(out).toContain(es["followUps.heading"]);
    expect(out).toContain(es["followUps.intro"]);
  });

  it("renders a rule that tries to inject markup as text", () => {
    const out = view({ rules: [rule(1, { instructions: '<img src=x onerror="alert(1)"> **negrita**' })] });
    expect(out).not.toContain("<img src=x");
    expect(out).toContain("&lt;img");
    expect(out).not.toContain("<strong>");
  });

  it("adds the last match once a run opened a chat", () => {
    const meta = followUpMeta(
      rule(1, { lastRun: { status: "delivered", reason: null, at: "2026-12-28T10:00:00.000Z" } }),
      {
        language: "es",
        disconnected: false,
        now: NOW,
      },
    );
    expect(meta).toMatch(/^Cada 10 min · Activo · Último: /);
    expect(
      followUpMeta(
        rule(1, { lastRun: { status: "skipped", reason: null, at: "2026-12-28T10:00:00.000Z" } }),
        {
          language: "es",
          disconnected: false,
          now: NOW,
        },
      ),
    ).toBe("Cada 10 min · Activo");
  });

  it("offers Pausar, Reanudar and Eliminar through a 44 px options button", () => {
    expect(followUpMenu(rule(1), false)).toEqual([
      { id: "pause", disabled: false },
      { id: "delete", disabled: false },
    ]);
    expect(followUpMenu(rule(1, { status: "paused" }), false)).toEqual([
      { id: "resume", disabled: false },
      { id: "delete", disabled: false },
    ]);
    const out = view();
    expect(out).toContain('aria-label="Opciones de Cuando alguien me pida');
    expect(out).toMatch(/max-lg:size-11/);
    const labels = { pause: "Pausar", resume: "Reanudar", delete: "Eliminar…" };
    expect(es["followUps.pause"]).toBe(labels.pause);
    expect(es["followUps.resume"]).toBe(labels.resume);
    expect(es["followUps.delete"]).toBe(labels.delete);
  });

  it("reads paused while WhatsApp is disconnected, with Reanudar disabled", () => {
    const out = view({ disconnected: true });
    expect(out.match(new RegExp(es["followUps.pausedDisconnected"], "g"))).toHaveLength(2);
    expect(out).not.toContain('data-status="active"');
    expect(followUpMenu(rule(1), true)).toEqual([
      { id: "pause", disabled: false },
      { id: "resume", disabled: true },
      { id: "delete", disabled: false },
    ]);
    expect(followUpMenu(rule(1, { status: "paused" }), true)).toEqual([
      { id: "resume", disabled: true },
      { id: "delete", disabled: false },
    ]);
  });
});

describe("the empty state", () => {
  it("shows the heading, the generic example and Crear con Alter, never a creation form", () => {
    const out = view({ rules: [] });
    expect(out).toContain(es["followUps.emptyHeading"]);
    expect(out).toContain("Díselo a Alter con tus palabras");
    expect(out).toContain(es["followUps.emptyCta"]);
    expect(out).not.toMatch(/<form|<textarea|<input/);
    // D-04: the page never creates a rule itself (no automation create call in the source either).
    const source = readFileSync(new URL("./follow-ups.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/useSaveAutomation|useCreate|\/api\/v1\/automations"/);
  });

  it("Crear con Alter opens the agent DM with the composer prefilled and sends nothing", () => {
    const push = vi.fn();
    openAgentWithText({
      agent: { id: BOT, dmId: DM },
      viewer: "40000000-0000-4000-8000-000000000001",
      text: es["followUps.prefill"],
      push,
    });
    expect(push).toHaveBeenCalledWith(`/agent/${BOT}/c/${DM}`);
    const pending = useComposerPrefill.getState().pending;
    expect(pending).toEqual({
      viewer: "40000000-0000-4000-8000-000000000001",
      conversationId: DM,
      text: "Quiero un seguimiento de WhatsApp: ",
    });
    // Nothing went to the server: the member sends it (W2).
    expect(api.post).not.toHaveBeenCalled();
    expect(api.put).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
    if (pending) takePrefill(pending);
    expect(useComposerPrefill.getState().pending).toBeNull();
  });

  it("without a DM yet it opens a new chat and leaves no text for another composer", () => {
    const push = vi.fn();
    openAgentWithText({ agent: { id: BOT, dmId: null }, viewer: "v", text: "x", push });
    expect(push).toHaveBeenCalledWith(`/agent/${BOT}/new`);
    expect(useComposerPrefill.getState().pending).toBeNull();
  });
});
