import { readFileSync } from "node:fs";
import type { PersonalWhatsAppStatus } from "@ocw/contracts";
import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PERSONAL_WA_COPY } from "@/components/messaging/personal-copy";
import { WhatsAppConnectionsRow } from "./connections-page";

/**
 * Phase 34 (D-02, UI-SPEC § 4.1): Settings → Connections links to the member's WhatsApp page with one row at the top,
 * shown under the Agent entry's conditions. It does not duplicate the page's controls, and nothing else in Connections
 * moves.
 */
const BOT = "20000000-0000-4000-8000-000000000001";
const status = (over: Partial<PersonalWhatsAppStatus> = {}): PersonalWhatsAppStatus => ({
  enabled: true,
  allowed: true,
  available: true,
  link: null,
  ...over,
});

describe("the WhatsApp row", () => {
  it("shows the title, the line, the status pill and Gestionar WhatsApp linking to the page", () => {
    const out = render(<WhatsAppConnectionsRow language="es" status={status()} botId={BOT} />);
    const es = PERSONAL_WA_COPY.es;
    expect(out).toContain('data-testid="connections-whatsapp-row"');
    expect(out).toContain(">WhatsApp<");
    expect(out).toContain(es["page.connectionsLine"]);
    expect(out).toContain(es["page.pill.notLinked"]);
    expect(out).toContain('data-testid="agent-card-status"');
    const link = out.match(/<a [^>]*>/)?.[0];
    expect(link).toContain(`href="/agent/${BOT}/whatsapp"`);
    expect(link).toMatch(/min-h-11/);
    expect(out).toContain(es["page.manage"]);
    // It only links: no Connect, no Disconnect, no form.
    expect(out).not.toContain(es["card.cta"]);
    expect(out).not.toContain(es["page.disconnect"]);
    expect(out).not.toMatch(/<form|<input|<button/);
  });

  it("speaks English and shows the linked state's pill", () => {
    const out = render(
      <WhatsAppConnectionsRow
        language="en"
        status={status({
          link: {
            id: "10000000-0000-4000-8000-000000000001",
            status: "connected",
            attention: null,
            masked: "•••• 123",
            lastSyncAt: null,
            scope: "chosen",
            suggest: false,
            historyDays: 14,
            retentionDays: 14,
            allowSend: false,
            sendByWords: false,
            chosenCount: 3,
            historyState: "done",
            revision: 1,
            settingsRevision: 1,
          },
        })}
        botId={BOT}
      />,
    );
    expect(out).toContain("Your WhatsApp for your personal agent.");
    expect(out).toContain("Connected");
    expect(out).toContain("Manage WhatsApp");
  });

  it("sits once, at the top, above the existing Connections content, which is unchanged", () => {
    const source = readFileSync(new URL("./connections-page.tsx", import.meta.url), "utf8");
    expect(source.match(/<WhatsAppConnections \/>/g)).toHaveLength(1);
    expect(source.indexOf("<WhatsAppConnections />")).toBeLessThan(source.indexOf("<ConnectionsSettings />"));
    // Advanced connections moved to Settings › MCP servers (the integration design); #advanced forwards there.
    expect(source).toContain("router.replace(ADVANCED_SETTINGS_HREF)");
    expect(source).toMatch(/whatsappPath\(/);
    expect(source).toMatch(/whatsappEntryVisible\(/);
  });
});
