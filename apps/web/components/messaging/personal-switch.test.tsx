import type { PersonalOrgSettings } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PERSONAL_WA_COPY } from "./personal-copy";
import { countLine, PersonalSwitchView, saveOrgSwitch, switchIntent } from "./personal-switch";

// Portals render nothing without a DOM: the confirm renders inline, saying where its first focus goes.
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-container="dialog">{children}</div> : null,
  DialogContent: ({ children, initialFocus }: { children: ReactNode; initialFocus?: unknown }) => (
    <div data-initial-focus={initialFocus ? "safe" : "none"}>{children}</div>
  ),
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));

/**
 * Phase 34 (D-01, D-06, UI-SPEC § 7, T-34-18-05): the organization's personal WhatsApp switch in Settings → Messaging.
 * Static views per state; the toggle through `switchIntent` and `saveOrgSwitch`.
 */
const es = PERSONAL_WA_COPY.es;
const settings = (over: Partial<PersonalOrgSettings> = {}): PersonalOrgSettings => ({
  enabled: false,
  revision: 4,
  available: true,
  linkedCount: 0,
  ...over,
});
const view = (data: PersonalOrgSettings, over: Partial<Parameters<typeof PersonalSwitchView>[0]> = {}) =>
  render(
    <PersonalSwitchView
      data={data}
      language="es"
      busy={false}
      confirming={false}
      onToggle={() => {}}
      onConfirmOff={() => {}}
      onKeep={() => {}}
      {...over}
    />,
  );
const buttons = (html: string) =>
  [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map((m) => ({
    attrs: m[1] ?? "",
    label: (m[2] ?? "").replace(/<[^>]+>/g, "").trim(),
  }));

describe("the section (UI-SPEC § 7)", () => {
  it("shows the heading, the body, the org risk box, the switch off by default and the count", () => {
    const html = view(settings());
    expect(html).toContain('data-testid="whatsapp-org-switch"');
    expect(html).toMatch(/<h2[^>]*>WhatsApp personal para agentes<\/h2>/);
    expect(html).toContain(es["admin.body"]);
    expect(html).toContain(es["risk.admin"]);
    expect(html).toContain(es["admin.switch"]);
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"|aria-checked="false"[^>]*role="switch"/);
    expect(html).toContain(es["admin.countNone"]);
    // The count is the switch's description.
    const described =
      /role="switch"[^>]*aria-describedby="([^"]+)"|aria-describedby="([^"]+)"[^>]*role="switch"/.exec(html);
    const id = described?.[1] ?? described?.[2];
    expect(id).toBeTruthy();
    expect(html).toMatch(new RegExp(`id="${id}"[^>]*>${es["admin.countNone"]}`));
  });

  it("says the count for 0, 1 and many", () => {
    expect(countLine(0, "es")).toBe(es["admin.countNone"]);
    expect(countLine(1, "es")).toBe(es["admin.countOne"]);
    expect(countLine(7, "es")).toBe("7 personas lo tienen vinculado.");
    expect(countLine(7, "en")).toBe("7 people have it linked.");
    expect(view(settings({ enabled: true, linkedCount: 1 }))).toContain(es["admin.countOne"]);
  });

  it("disables the switch and replaces the count when the worker is unavailable", () => {
    const html = view(settings({ available: false, linkedCount: 3 }));
    expect(html).toContain(es["admin.unavailable"]);
    expect(html).not.toContain("3 personas");
    expect(html).toMatch(/role="switch"[^>]*(aria-disabled="true"|data-disabled="")/);
  });
});

describe("turning it on and off", () => {
  it("turning on saves at once with the expected revision", async () => {
    expect(switchIntent(settings(), true)).toBe("save");
    const run = vi.fn(async () => ({ ok: true as const, data: settings({ enabled: true, revision: 5 }) }));
    expect(await saveOrgSwitch(run, settings(), true)).toBe(true);
    expect(run).toHaveBeenCalledWith({ expectedRevision: 4, enabled: true });
    const failed = vi.fn(async () => ({ ok: false as const, error: new Error("x") }));
    expect(await saveOrgSwitch(failed, settings(), true)).toBe(false);
  });

  it("turning off with linked members asks first, the safe button focused, the action not destructive", () => {
    expect(switchIntent(settings({ enabled: true, linkedCount: 3 }), false)).toBe("confirm");
    expect(switchIntent(settings({ enabled: true, linkedCount: 0 }), false)).toBe("save");
    const html = view(settings({ enabled: true, linkedCount: 3 }), { confirming: true });
    expect(html).toContain('data-container="dialog"');
    expect(html).toContain('data-initial-focus="safe"');
    expect(html).toContain(es["admin.offTitle"]);
    expect(html).toContain("Los agentes dejarán de leer los 3 WhatsApp vinculados");
    const [keep, off] = buttons(html).slice(-2);
    expect(keep?.label).toBe(es["admin.offKeep"]);
    expect(off?.label).toBe(es["admin.offAction"]);
    expect(off?.attrs).not.toContain("destructive");
    expect(off?.attrs).toContain("bg-primary");
    expect(view(settings({ enabled: true, linkedCount: 3 }))).not.toContain('data-container="dialog"');
  });
});
