"use client";

import { type ConnectLanguage, connectLanguage, type PersonalWhatsAppStatus } from "@ocw/contracts";
import { ChevronRight, Link2, MessageCircle } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { pickAgent, readLastAgent, whatsappEntryVisible, whatsappPath } from "@/components/agent/model";
import { StatusPill } from "@/components/chat/agent-card";
import { usePersonalStatus } from "@/components/messaging/personal/api";
import { pagePill, pageState } from "@/components/messaging/personal/whatsapp-page";
import { PERSONAL_WA_COPY } from "@/components/messaging/personal-copy";
import { ModuleOff, ModuleSkeleton, useModule } from "@/components/shell/module-gate";
import { PageHeader } from "@/components/shell/page-header";
import { buttonVariants } from "@/components/ui/button";
import { ADVANCED_SETTINGS_HREF } from "@/lib/advanced-queries";
import { usePersonalAgents } from "@/lib/agent-queries";
import { useConnectors, useShares } from "@/lib/connector-queries";
import { cn } from "@/lib/utils";
import { ConnectionsSettings } from "./connections-settings";

/**
 * Settings › Connections with the Bots module (ADR-0024). Connecting is part of Bots (`connector.connect`), but
 * withdrawing never is (WINDOWS #196): with Bots off the page still opens while the member has a connection or an
 * allowed conversation, in the withdrawal view (Disconnect and Revoke only); with nothing left it is the module's off
 * state, like every other Bots page. The company-wide advanced connections setup lives in Settings › MCP servers
 * (admins only); old `#advanced` links to this page are forwarded there.
 */
export function ConnectionsPage() {
  const router = useRouter();
  useEffect(() => {
    if (location.hash === "#advanced") router.replace(ADVANCED_SETTINGS_HREF);
  }, [router]);
  const status = useModule("bots");
  const off = status === "off";
  const connectors = useConnectors(off);
  const shares = useShares(off);
  if (status === "loading") return <ModuleSkeleton />;
  if (off) {
    if (connectors.isPending || shares.isPending) return <ModuleSkeleton />;
    const nothingLeft =
      (connectors.data?.connectors.length ?? 0) === 0 &&
      (connectors.data?.hostedAccounts?.length ?? 0) === 0 &&
      (shares.data?.shares.length ?? 0) === 0;
    if (nothingLeft) return <ModuleOff module="bots" />;
  }
  return (
    <>
      <PageHeader
        title="Connections"
        icon={<Link2 />}
        description="Your own accounts that bots use when you ask"
      />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <Suspense fallback={null}>
          <WhatsAppConnections />
          <ConnectionsSettings />
        </Suspense>
      </div>
    </>
  );
}

/**
 * Phase 34 (D-02, UI-SPEC § 4.1): one row at the top of Connections that links to the member's WhatsApp page (its
 * controls live only there). Shown under the Agent entry's conditions, for the agent `/agent` would open.
 */
export function WhatsAppConnectionsRow({
  language,
  status,
  botId,
}: {
  language: ConnectLanguage;
  status: PersonalWhatsAppStatus;
  botId: string;
}) {
  const c = PERSONAL_WA_COPY[language];
  const pill = pagePill(pageState(status), language);
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pt-6 sm:px-6 sm:pt-8">
      <div
        data-testid="connections-whatsapp-row"
        className="flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-center"
      >
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted">
            <MessageCircle className="size-4 text-muted-foreground" />
          </span>
          <div className="grid min-w-0 gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="font-semibold text-[15px] tracking-tight">{c["page.title"]}</h2>
              <StatusPill status={pill.status} label={pill.label} />
            </div>
            <p className="text-muted-foreground text-sm leading-5">{c["page.connectionsLine"]}</p>
          </div>
        </div>
        <Link
          href={whatsappPath(botId)}
          data-testid="connections-whatsapp-manage"
          className={cn(buttonVariants({ variant: "outline" }), "min-h-11 max-sm:w-full lg:min-h-9")}
        >
          {c["page.manage"]}
          <ChevronRight aria-hidden />
        </Link>
      </div>
    </div>
  );
}

function WhatsAppConnections() {
  const [language] = useState(() =>
    connectLanguage(typeof navigator === "undefined" ? null : navigator.language),
  );
  const status = usePersonalStatus();
  const agents = usePersonalAgents();
  const agent = pickAgent(agents.data?.bots ?? [], readLastAgent());
  if (!agent || !status.data || !whatsappEntryVisible(status.data)) return null;
  return <WhatsAppConnectionsRow language={language} status={status.data} botId={agent.id} />;
}
