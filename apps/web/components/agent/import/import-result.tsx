"use client";

import type {
  AgentCardConnectorOffer,
  ApplyImportResponse,
  ConnectorFindCandidate,
  ConnectorFindModelItem,
  ConnectorFindOffer,
  ConnectorFindPersonResponse,
  ImportItemGroup,
  ImportRoutine,
  ImportService,
  ImportView,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRight,
  CircleCheck,
  FolderOpen,
  RotateCcw,
  Search,
  TriangleAlert,
  Undo2,
  Workflow,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { UntrustedText } from "@/components/approvals/untrusted-text";
import { AutomationEditorSheet } from "@/components/automations/automation-editor-sheet";
import { ConnectorOfferBody, type ConnectorOfferOutcome } from "@/components/chat/connector-offer-body";
import { type ConnectorOfferDialog, ConnectorOfferDialogs } from "@/components/chat/connector-offer-card";
import { ProposeConnectorDialog } from "@/components/connectors/propose-connector-dialog";
import type { McpServerPrefill } from "@/components/mcp/mcp-server-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { filesPath } from "@/lib/file-refs";
import {
  canUndo,
  countsLines,
  IMPORT_SENTENCES,
  importDate,
  importDateTime,
  importFolder,
  routinePrefill,
  undoUntil,
} from "@/lib/import-model";
import { connectorFindKey, useServiceConnectorFind } from "@/lib/import-queries";
import { useKeychain } from "@/lib/keychain-queries";
import { useMemoryScopes } from "@/lib/memory-queries";
import { useCan } from "@/lib/permissions";
import { cn } from "@/lib/utils";

/**
 * What renders under a service row once its search answered. The default is `ServiceConnectorOffer` (07.26-33: the
 * chat card's offer body, C4); a caller may pass its own.
 */
export type ServiceOfferRenderer = (p: {
  service: ImportService;
  result: ConnectorFindPersonResponse;
  agentId: string;
  agentName?: string | undefined;
}) => ReactNode;

const TOUCH = "max-lg:h-11";

/** What the result reads: the apply's answer when this tab applied it, else the import view (a reload). */
export function resultData(
  view: ImportView,
  apply: ApplyImportResponse | null,
): {
  chatId: string | null;
  counts: Partial<Record<ImportItemGroup, number>>;
  routines: ImportRoutine[];
  services: ImportService[];
} {
  if (apply) {
    return { chatId: apply.chatId, counts: apply.counts, routines: apply.routines, services: apply.services };
  }
  const items = view.preview?.items ?? [];
  const counts: Partial<Record<ImportItemGroup, number>> = {};
  for (const i of items) if (i.group !== "services") counts[i.group] = (counts[i.group] ?? 0) + 1;
  return {
    chatId: view.chatId,
    counts,
    routines: items
      .filter((i) => i.group === "routines")
      .map((i) => ({ name: i.title.slice(0, 120), instructions: i.text.slice(0, 4_000) })),
    services: items.filter((i) => i.group === "services").map((i) => ({ name: i.title.slice(0, 120) })),
  };
}

/** `/agent/c/<chatId>`: the "Import from ‹source›" chat, its agent read from the API (07.23 route). */
const chatPath = (chatId: string) => `/agent/c/${encodeURIComponent(chatId)}`;

/**
 * Imported (07.26 D-18, D-19; UI-SPEC § 4.10–4.13): the counts in group order, what happens next (the agent reads them
 * in a new chat, or reads them when it's back on), Open in Files at the import's folder, Open «Import from ‹source›»,
 * one Create automation… per routine and one Find a connector per service, and Undo import while it can be undone.
 * No component here creates an automation, a connector or a file by itself: every act is the person's own button.
 */
export function ImportResult({
  view,
  apply,
  agent,
  renderServiceOffer,
  now,
  onUndo,
}: {
  view: ImportView;
  apply: ApplyImportResponse | null;
  agent: { id: string; name: string };
  renderServiceOffer?: ServiceOfferRenderer | undefined;
  now: Date;
  onUndo: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  // Just brought over: focus moves to the result's heading (§ 4.9); a reload leaves focus alone.
  const justApplied = apply !== null;
  useEffect(() => {
    if (justApplied) heading.current?.focus();
  }, [justApplied]);
  const scopes = useMemoryScopes();
  const [openRoutine, setOpenRoutine] = useState<number | null>(null);
  const [created, setCreated] = useState<Readonly<Record<number, string>>>({});

  const data = resultData(view, apply);
  const lines = countsLines(data.counts);
  const items = apply ? Object.values(data.counts).reduce((n, c) => n + (c ?? 0), 0) : view.itemCount;
  const scopeId =
    scopes.data?.scopes.find(
      (s) => s.kind === "personal" && s.agentId?.toLowerCase() === agent.id.toLowerCase(),
    )?.id ?? null;
  const folder = importFolder(view.source, view.parsedAt ?? view.appliedAt ?? view.createdAt);
  // The folder's route without its final `/`, which Next drops anyway; the Files page reads it as the folder it names.
  const filesHref = scopeId
    ? filesPath(agent.id, "memory", `${scopeId}/${folder}`)
    : filesPath(agent.id, "memory");
  const until = undoUntil(view.appliedAt);

  return (
    <section aria-labelledby="import-result-heading" className="grid gap-5">
      <div className="grid gap-1">
        <h2
          id="import-result-heading"
          ref={heading}
          tabIndex={-1}
          data-testid="import-result"
          className="flex items-center gap-2 rounded-sm font-semibold text-[15px] tracking-tight outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40"
        >
          <CircleCheck aria-hidden className="size-[18px] text-emerald-700 dark:text-emerald-400" />
          {IMPORT_SENTENCES.resultHeading(view.source)}
        </h2>
        <p className="text-[12px] text-muted-foreground tabular-nums">
          {IMPORT_SENTENCES.resultMeta(importDateTime(view.appliedAt ?? view.createdAt), items)}
        </p>
      </div>

      {lines.length > 0 ? (
        <ul
          data-testid="import-counts"
          className="flex list-disc flex-wrap gap-x-6 gap-y-1 pl-5 text-[13px] leading-5"
        >
          {lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      ) : null}

      <p className="text-[13px] text-muted-foreground">
        {data.chatId ? IMPORT_SENTENCES.nextStep(agent.name) : IMPORT_SENTENCES.agentOff(agent.name)}
      </p>

      <div className="flex flex-wrap gap-2">
        <Link
          href={filesHref}
          data-testid="import-open-files"
          className={cn(buttonVariants({ variant: "outline", size: "sm" }), TOUCH, "max-sm:w-full")}
        >
          <FolderOpen aria-hidden />
          {IMPORT_SENTENCES.openFiles}
        </Link>
        {data.chatId ? (
          <Link
            href={chatPath(data.chatId)}
            data-testid="import-open-chat"
            className={cn(buttonVariants({ size: "sm" }), TOUCH, "max-sm:w-full")}
          >
            <ArrowUpRight aria-hidden />
            {IMPORT_SENTENCES.openChat(view.source)}
          </Link>
        ) : null}
      </div>

      {data.routines.length > 0 ? (
        <section aria-labelledby="import-result-routines" className="grid gap-1">
          <h3 id="import-result-routines" className="border-b pb-1.5 font-semibold text-[13px]">
            {IMPORT_SENTENCES.routines}
          </h3>
          <ul className="divide-y">
            {data.routines.map((r, i) => (
              <RoutineRow
                // biome-ignore lint/suspicious/noArrayIndexKey: the answer's fixed list, never reordered
                key={i}
                routine={r}
                agentId={agent.id}
                open={openRoutine === i}
                createdId={created[i] ?? null}
                onOpenChange={(o) => setOpenRoutine(o ? i : null)}
                onCreated={(automationId) => {
                  setCreated((c) => ({ ...c, [i]: automationId }));
                  setOpenRoutine(null);
                }}
              />
            ))}
          </ul>
        </section>
      ) : null}

      {data.services.length > 0 ? (
        <section aria-labelledby="import-result-services" className="grid gap-1">
          <h3 id="import-result-services" className="border-b pb-1.5 font-semibold text-[13px]">
            {IMPORT_SENTENCES.services}
          </h3>
          <ul className="divide-y">
            {data.services.map((s, i) => (
              <ServiceRow
                // biome-ignore lint/suspicious/noArrayIndexKey: the answer's fixed list, never reordered
                key={i}
                service={s}
                agentId={agent.id}
                agentName={agent.name}
                renderServiceOffer={renderServiceOffer}
              />
            ))}
          </ul>
        </section>
      ) : null}

      {view.status === "applied" ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t pt-4">
          {canUndo(view, now) && until ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="import-undo"
                className={TOUCH}
                onClick={onUndo}
              >
                <Undo2 aria-hidden />
                {IMPORT_SENTENCES.undo}
              </Button>
              <span className="text-[12px] text-muted-foreground">
                {IMPORT_SENTENCES.undoUntil(importDate(until.toISOString()))}
              </span>
            </>
          ) : (
            <span data-testid="import-undo-gone" className="text-[12px] text-muted-foreground">
              {IMPORT_SENTENCES.cantUndo}
            </span>
          )}
        </div>
      ) : null}
    </section>
  );
}

/**
 * A routine the source had (§ 4.11, D-18): its name and schedule as written (plain text), and Create automation… that
 * opens the existing automation form prefilled for this agent (R12). The form's own Create automation decides; nothing
 * is saved before it, and closing the sheet changes nothing. After a save the row says Created with a link to it.
 */
export function RoutineRow({
  routine,
  agentId,
  open,
  createdId,
  onOpenChange,
  onCreated,
}: {
  routine: ImportRoutine;
  agentId: string;
  open: boolean;
  createdId: string | null;
  onOpenChange: (open: boolean) => void;
  onCreated: (automationId: string) => void;
}) {
  const schedule = routine.scheduleText ?? routine.cron ?? null;
  return (
    <li className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1.5 py-2">
      <div className="grid min-w-0 flex-1 gap-0.5">
        <span className="font-medium text-[13px]">
          <UntrustedText text={routine.name} />
        </span>
        {schedule ? (
          <span className="text-[12px] text-muted-foreground">
            <UntrustedText text={schedule} />
          </span>
        ) : null}
      </div>
      {createdId ? (
        <span data-testid="import-routine-done" className="flex items-center gap-2 text-[13px]">
          <CircleCheck aria-hidden className="size-4 text-emerald-700 dark:text-emerald-400" />
          {IMPORT_SENTENCES.created}
          <Link
            href={`/bots/automations?edit=${encodeURIComponent(createdId)}`}
            className="rounded-sm text-primary underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/40 max-lg:inline-flex max-lg:min-h-11 max-lg:min-w-11 max-lg:items-center max-lg:justify-center"
          >
            {IMPORT_SENTENCES.open}
          </Link>
        </span>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="import-routine-create"
          className={cn(TOUCH, "max-sm:w-full")}
          onClick={() => onOpenChange(true)}
        >
          <Workflow aria-hidden />
          {IMPORT_SENTENCES.createAutomation}
        </Button>
      )}
      <AutomationEditorSheet
        open={open}
        id={null}
        draftId={null}
        tab="settings"
        runId={null}
        onTab={() => {}}
        onClose={() => onOpenChange(false)}
        onCreated={(a) => onCreated(a.id)}
        onOpenRuns={() => {}}
        fixedAgentId={agentId}
        titleOverride={IMPORT_SENTENCES.newAutomation}
        prefill={routinePrefill(routine)}
      />
    </li>
  );
}

/** The names a search found, once each, in the order the search ranked them. */
function foundNames(result: ConnectorFindPersonResponse): string[] {
  const names = result.offer
    ? result.offer.candidates.map((c) => c.name)
    : [
        ...result.result.catalog,
        ...result.result.directory,
        ...result.result.registry,
        ...result.result.keys,
      ].map((c) => c.name);
  return [...new Set(names)];
}

/**
 * The plain-text outcome of a search (§ 4.12) when no offer body is plugged in: the found connectors' names, or "No
 * connector found for {name}."; an amber line when the public registry was off or failed (it never blocks the rest).
 */
export function ServiceOutcome({ name, result }: { name: string; result: ConnectorFindPersonResponse }) {
  const names = foundNames(result);
  const registryDown = result.result.registryState === "failed" || result.result.registryState === "off";
  return (
    <div data-testid="import-service-result" className="grid gap-1.5">
      {names.length > 0 ? (
        <ul className="grid gap-0.5 text-[13px]">
          {names.map((n) => (
            <li key={n}>
              <UntrustedText text={n} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-muted-foreground">
          <UntrustedText text={IMPORT_SENTENCES.noConnector(name)} />
        </p>
      )}
      {registryDown ? <RegistryLine /> : null}
    </div>
  );
}

/** The amber line when the public registry was off or failed (§ 4.12); it never blocks the other groups. */
/** The catalog server a search matched for the person, when it says what to do (§ 4.12); none answers the names. */
function catalogMatchOf(result: ConnectorFindPersonResponse): ConnectorFindModelItem | null {
  const order = ["not_connected", "needs_reconnect", "connected", "organization"] as const;
  for (const state of order) {
    const hit = result.result.catalog.find((c) => c.state === state);
    if (hit) return hit;
  }
  return null;
}

/**
 * § 4.12's catalog lines, as on the chat card: a server in the organization's catalog the person has not connected
 * ("{name} is available. Connect your own account." + Connect to Connections), one they connected (Connected) or one
 * on the organization's account. The name is admin-entered, shown as text.
 */
export function ServiceCatalogLine({ item }: { item: ConnectorFindModelItem }) {
  if (item.state === "connected") {
    return (
      <p
        data-testid="import-service-catalog"
        data-state={item.state}
        className="flex items-center gap-2 text-[13px]"
      >
        <CircleCheck aria-hidden className="size-4 text-emerald-700 dark:text-emerald-400" />
        Connected
      </p>
    );
  }
  if (item.state === "organization") {
    return (
      <p data-testid="import-service-catalog" data-state={item.state} className="text-[13px]">
        <UntrustedText text={`${item.name} uses the organization's account.`} />
      </p>
    );
  }
  return (
    <div
      data-testid="import-service-catalog"
      data-state={item.state}
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5"
    >
      <p className="min-w-0 flex-1 text-[13px]">
        <UntrustedText text={`${item.name} is available. Connect your own account.`} />
      </p>
      <Link
        href="/settings/connections"
        data-testid="connector-connect"
        className={cn(buttonVariants({ variant: "outline", size: "sm" }), TOUCH, "max-sm:w-full")}
      >
        Connect
      </Link>
    </div>
  );
}

function RegistryLine() {
  return (
    <p className="flex items-start gap-1.5 text-[12px] text-amber-700 dark:text-amber-400">
      <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      {IMPORT_SENTENCES.registryFailed}
    </p>
  );
}

// ---------------------------------------------------------------- the offer body under a service (07.26-33)

/** https only: a candidate's Docs link reaches the body only as an https address (the card contract's rule). */
const isHttps = (url: string) => {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * The person's own search answer as the card's view (R10: "the same offer view as the card"): ready, for this person
 * (no asker line), or the state their own act left it in. Registry texts stay the publisher's: the body renders them
 * as plain text.
 */
export function offerViewOf(
  offer: ConnectorFindOffer,
  local: { state?: AgentCardConnectorOffer["state"] } = {},
): AgentCardConnectorOffer {
  return {
    serviceName: offer.serviceName,
    variant: offer.variant,
    candidates: offer.candidates.map((c) => ({
      source: c.source,
      name: c.name.slice(0, 120),
      description: c.description,
      host: c.host,
      auth: c.auth,
      ...(c.docsUrl && isHttps(c.docsUrl) ? { docsUrl: c.docsUrl } : {}),
      ...(c.repository ? { repository: c.repository } : {}),
      checked: c.checked,
    })),
    selectedIndex: offer.selectedIndex,
    state: local.state ?? "ready",
    ...(offer.key ? { key: { label: offer.key.label.slice(0, 80), botAllowed: offer.key.botAllowed } } : {}),
    askerName: null,
  };
}

/** Add to the organization (an admin): the MCP server dialog prefilled from the found candidate; null without a URL. */
export function addPrefillOf(c: ConnectorFindCandidate): McpServerPrefill | null {
  if (!c.url) return null;
  return { name: c.name, url: c.url, transport: c.transport ?? "streamable-http" };
}

/**
 * Add a key: the keychain dialog prefilled as a personal API key for the service's host with this agent checked (U-8),
 * the header and scheme the keychain form starts with. The person types the key and saves; the API decides again.
 */
export function keyDialogOf(
  offer: ConnectorFindOffer,
  ctx: { agentId: string; agentName: string },
): Extract<ConnectorOfferDialog, { kind: "vault" }> | null {
  const c = offer.candidates[offer.selectedIndex ?? 0] ?? offer.candidates[0];
  if (!c) return null;
  return {
    kind: "vault",
    mode: {
      kind: "new",
      scope: "personal",
      prefill: {
        name: `${offer.serviceName} API`,
        hosts: [c.host],
        header: "Authorization",
        scheme: "bearer",
        agentIds: [ctx.agentId],
      },
    },
    context: { service: offer.serviceName, agent: ctx.agentName, host: c.host },
  };
}

/**
 * The connector offer under a service row (07.26-33, D-18, D-25, C4; UI-SPEC § 4.12): the chat card's body, without
 * the card frame, for the person's own search. Its acts open the same dialogs as the card: Propose (the Propose dialog
 * with the card's summary, sent as the person for this agent), Add to the organization (the MCP server dialog, admins),
 * Add a key (the keychain dialog) and Let it use your key (that key's dialog). Nothing is saved until the person saves
 * there, and the API decides every act again. A search with no offer keeps the plain outcome (nothing found, names).
 */
export function ServiceConnectorOffer({
  service,
  result,
  agentId,
  agentName,
}: {
  service: ImportService;
  result: ConnectorFindPersonResponse;
  agentId: string;
  agentName?: string | undefined;
}) {
  if (!result.offer) {
    const catalog = catalogMatchOf(result);
    if (!catalog) return <ServiceOutcome name={service.name} result={result} />;
    const registryDown = result.result.registryState === "failed" || result.result.registryState === "off";
    return (
      <div className="grid gap-1.5">
        <ServiceCatalogLine item={catalog} />
        {registryDown ? <RegistryLine /> : null}
      </div>
    );
  }
  return (
    <OfferWithActs
      service={service}
      result={result}
      offer={result.offer}
      agentId={agentId}
      agentName={agentName}
    />
  );
}

function OfferWithActs({
  service,
  result,
  offer,
  agentId,
  agentName,
}: {
  service: ImportService;
  result: ConnectorFindPersonResponse;
  offer: ConnectorFindOffer;
  agentId: string;
  agentName?: string | undefined;
}) {
  const qc = useQueryClient();
  const router = useRouter();
  const canAdd = useCan("mcp.manage");
  const keys = useKeychain(offer.variant === "key" && offer.key !== undefined).data;
  const [dialog, setDialog] = useState<ConnectorOfferDialog | null>(null);
  const [proposing, setProposing] = useState<number | null>(null);
  const [proposedAt, setProposedAt] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ConnectorOfferOutcome | null>(null);

  const name = agentName ?? "This agent";
  const registryDown = result.result.registryState === "failed" || result.result.registryState === "off";
  const proposed = proposing === null ? null : (offer.candidates[proposing] ?? null);
  /** A dialog that may have changed what the search finds (a server, a key): the search runs again. */
  const closeDialog = () => {
    setDialog(null);
    void qc.invalidateQueries({ queryKey: connectorFindKey(agentId, service.name) });
  };

  return (
    <div data-testid="import-service-offer" className="grid min-w-0 gap-1.5">
      {/* The card's body without its frame (no header or pill): a plain box holds its candidates and footer. */}
      <div className="min-w-0 overflow-hidden rounded-lg border bg-card pt-3">
        <ConnectorOfferBody
          view={offerViewOf(offer, proposedAt ? { state: "proposed" } : {})}
          agentName={name}
          canAct
          canAdd={canAdd}
          busy={false}
          proposedAt={proposedAt}
          outcome={outcome}
          onPropose={(i) => {
            setOutcome(null);
            setProposing(i);
          }}
          onAdd={(i) => {
            const c = offer.candidates[i];
            const prefill = c ? addPrefillOf(c) : null;
            if (prefill) setDialog({ kind: "mcp", prefill });
          }}
          onAddKey={() => setDialog(keyDialogOf(offer, { agentId, agentName: name }))}
          onLetAgentUse={() => {
            const label = offer.key?.label;
            const item = keys?.personal.find((k) => k.name === label);
            if (item) setDialog({ kind: "vault_item", itemId: item.id });
            else router.push("/settings/keychain");
          }}
        />
      </div>
      {registryDown ? <RegistryLine /> : null}
      {proposed ? (
        <ProposeConnectorDialog
          open
          onOpenChange={(open) => {
            if (!open) setProposing(null);
          }}
          mode={{ kind: "find", agentId, serviceName: offer.serviceName, candidate: proposed }}
          onSent={(p) => setProposedAt(p.createdAt)}
          onRefused={setOutcome}
        />
      ) : null}
      <ConnectorOfferDialogs
        dialog={dialog}
        messageId=""
        view={offerViewOf(offer)}
        canAdd={canAdd}
        onClose={closeDialog}
      />
    </div>
  );
}

/**
 * A service the source named (§ 4.12, D-18, D-25): its name as plain text and Find a connector, which runs the
 * person's own search (`POST /connectors/find`) and shows what it found under the row. It only searches: connecting,
 * proposing or adding is a further act of the person's in the offer body.
 */
export function ServiceRow({
  service,
  agentId,
  agentName,
  renderServiceOffer,
}: {
  service: ImportService;
  agentId: string;
  agentName?: string | undefined;
  renderServiceOffer?: ServiceOfferRenderer | undefined;
}) {
  const [asked, setAsked] = useState(false);
  const find = useServiceConnectorFind(service.name, agentId, asked);
  const searching = find.fetchStatus === "fetching";
  const result = find.data;
  return (
    <li className="grid gap-2 py-2">
      <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="min-w-0 flex-1 font-medium text-[13px]">
          <UntrustedText text={service.name} />
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="import-service-find"
          disabled={searching}
          className={cn(TOUCH, "max-sm:w-full")}
          onClick={() => {
            if (asked) void find.refetch();
            else setAsked(true);
          }}
        >
          {searching ? <Spinner /> : <Search aria-hidden />}
          {searching ? IMPORT_SENTENCES.searching : IMPORT_SENTENCES.findConnector}
        </Button>
      </div>
      {find.isError && !searching ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-[13px] text-destructive">
          {IMPORT_SENTENCES.searchFailed}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={TOUCH}
            onClick={() => void find.refetch()}
          >
            <RotateCcw aria-hidden />
            {IMPORT_SENTENCES.tryAgain}
          </Button>
        </div>
      ) : null}
      {result ? (
        renderServiceOffer ? (
          renderServiceOffer({ service, result, agentId, agentName })
        ) : (
          <ServiceConnectorOffer service={service} result={result} agentId={agentId} agentName={agentName} />
        )
      ) : null}
    </li>
  );
}
