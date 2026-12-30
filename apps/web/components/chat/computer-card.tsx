"use client";

import {
  ComputerCardAction,
  ComputerCardAnswer,
  type ComputerCardState,
  type ComputerCardView,
  type ConnectLanguage,
  type WorkProjectCreationTarget,
} from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Download, FolderOpen, LoaderCircle, MonitorCheck, MonitorSmartphone } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ACTION, BODY, FOOTER, FOOTER_ROW, HINT } from "@/components/chat/connect-parts";
import { Button, buttonVariants } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { FolderBrowser } from "@/components/work-zone/projects/new-project/folder-browser";
import type { ChosenFolder } from "@/components/work-zone/projects/new-project/model";
import { useMediaQuery } from "@/hooks/use-media-query";
import { api, isApiError } from "@/lib/api";
import { refreshCard } from "@/lib/card-queries";
import { useDesktop, useDesktopStatus, useDetachedWindow } from "@/lib/desktop";
import { useCan } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { refreshAfterCreation, useCreationTargets } from "@/lib/work-project-creation-queries";
import {
  APP_DOWNLOAD_URL,
  computerText,
  connectScreen,
  creationErrorKey,
  folderBlock,
  folderDevices,
  hereOf,
  pickErrorKey,
  type ThisComputer,
} from "./computer-card-model";

/**
 * ADR-0185: the body of the platform-owned `computer` card in the owner's chat with their agent. The person connects a
 * computer or chooses a folder with their own press; the API moves the card on and wakes the agent. No path and no
 * pairing code ever reaches this page.
 */

/** While the card waits, their computers are read again this often: one may have just been turned on. */
const REFRESH_MS = 5_000;

type T = (key: Parameters<typeof computerText>[1], vars?: Parameters<typeof computerText>[2]) => string;

const Row = ({ icon, children }: { icon: ReactNode; children: ReactNode }) => (
  <p className={cn(BODY, "flex min-w-0 items-start gap-2")}>
    <span aria-hidden className="mt-0.5 shrink-0 text-muted-foreground [&>svg]:size-4">
      {icon}
    </span>
    <span className="min-w-0">{children}</span>
  </p>
);
const Turning = ({ children }: { children: ReactNode }) => (
  <Row icon={<LoaderCircle className="motion-safe:animate-spin" />}>{children}</Row>
);

/** What the person is doing on this page now. */
export type Doing = "pairing" | "picking" | "sending" | "continuing" | "declining" | null;

export interface ComputerCardProps {
  view: ComputerCardView;
  here: ThisComputer;
  /** The desktop app's own computer; null anywhere else. */
  thisId: string | null;
  /** Undefined while loading. */
  devices: readonly WorkProjectCreationTarget[] | undefined;
  loadFailed: boolean;
  /** A chat in its own window of the app: it can neither read their computers nor open a picker. */
  detached: boolean;
  /** The app can open the system's folder picker. */
  native: boolean;
  doing: Doing;
  /** The picked folder's name while it is sent. */
  sending: string | null;
  error: string | null;
  /** A line about the press that just ended ("Finish in the window…"). */
  note: string | null;
  deviceId: string | null;
  onDevice: (id: string) => void;
  onPair: () => void;
  onContinue: (deviceId: string) => void;
  onPick: (deviceId: string) => void;
  onFolder: (deviceId: string, folder: ChosenFolder) => void;
  onDecline: () => void;
  onReload: () => void;
  header: ReactNode;
}

/** Every state renders on its own from its props. */
export function ComputerCardBody(p: ComputerCardProps) {
  const { view, doing } = p;
  const t: T = (key, vars) => computerText(view.language, key, vars);
  const frame = (title: string | null, body: ReactNode, actions?: ReactNode) => (
    <div className="min-w-0" data-testid="computer-card" data-state={view.state} lang={view.language}>
      <div className="grid min-w-0 gap-2.5 px-3.5 pt-3 pb-3.5">
        {p.header}
        {title ? (
          <p aria-hidden className="break-words font-semibold text-base leading-6">
            {title}
          </p>
        ) : null}
        {body}
        {p.note ? (
          <p role="status" className={BODY}>
            {p.note}
          </p>
        ) : null}
        {p.error ? (
          <p role="alert" className={cn(BODY, "text-destructive")}>
            {p.error}
          </p>
        ) : null}
      </div>
      {actions ? (
        <div className={FOOTER}>
          <div className={FOOTER_ROW}>{actions}</div>
        </div>
      ) : null}
    </div>
  );
  const notNow = (
    <Button
      size="sm"
      variant="ghost"
      className={ACTION}
      disabled={doing !== null}
      onClick={p.onDecline}
      data-testid="computer-not-now"
    >
      {doing === "declining" ? <Spinner /> : null}
      {t("notNow")}
    </Button>
  );
  const pair = (variant: "default" | "outline") => (
    <Button
      size="sm"
      variant={variant}
      className={ACTION}
      disabled={doing !== null}
      onClick={p.onPair}
      data-testid="computer-pair"
    >
      {doing === "pairing" ? <Spinner /> : null}
      {doing === "pairing" ? t("connect.working") : t("connect.this")}
    </Button>
  );
  const reload = (
    <div className="grid justify-items-start gap-2">
      <p role="alert" className={BODY}>
        {t("folder.loadFailed")}
      </p>
      <Button size="sm" variant="outline" className="max-lg:h-11" onClick={p.onReload}>
        {t("retry")}
      </Button>
    </div>
  );

  if (view.state === "done")
    return frame(
      null,
      <Row icon={<Check />}>
        {view.projectName
          ? t("done.folder", { folder: view.projectName, device: view.deviceName })
          : t("done.computer", { device: view.deviceName })}
      </Row>,
    );
  if (view.state === "declined" || view.state === "replaced")
    return frame(null, <p className={cn(BODY, "text-muted-foreground")}>{t(view.state)}</p>);
  if (view.state === "adding" || doing === "sending")
    return frame(
      t("folder.title"),
      <Turning>{t("folder.adding", { folder: view.projectName ?? p.sending })}</Turning>,
    );

  if (p.detached)
    return frame(
      t(view.state === "folder" ? "folder.title" : "connect.title"),
      <Row icon={<MonitorSmartphone />}>{t("connect.mainWindow")}</Row>,
      notNow,
    );

  if (view.state === "connect") {
    const title = view.deviceName ? t("connect.titleNamed", { device: view.deviceName }) : t("connect.title");
    if (!p.devices)
      return frame(
        title,
        p.loadFailed ? reload : <Turning>{t("folder.loading")}</Turning>,
        p.loadFailed ? notNow : undefined,
      );
    const s = connectScreen(view, p.devices, p.here);
    if (s.ready) {
      const { id, name } = s.ready;
      return frame(
        title,
        <Row icon={<MonitorCheck />}>{t("connect.ready", { device: name })}</Row>,
        <>
          {notNow}
          <Button
            size="sm"
            className={ACTION}
            disabled={doing !== null}
            onClick={() => p.onContinue(id)}
            data-testid="computer-continue"
          >
            {doing === "continuing" ? <Spinner /> : null}
            {t("connect.continue")}
          </Button>
        </>,
      );
    }
    return frame(
      title,
      <>
        <p className={BODY}>{t("connect.lead")}</p>
        {s.here === "starting" ? <Turning>{t("connect.starting")}</Turning> : null}
        {s.here === "stopped" || s.here === "menu" ? (
          <Row icon={<MonitorSmartphone />}>{t(`connect.${s.here}`)}</Row>
        ) : null}
        {s.offline ? (
          <Row icon={<MonitorSmartphone />}>{t("connect.offline", { device: s.offline })}</Row>
        ) : null}
        {s.elsewhere ? (
          <Row icon={<MonitorSmartphone />}>
            {t(s.elsewhere === "phone" ? "connect.phone" : "connect.elsewhere")}
          </Row>
        ) : null}
        <p className={HINT}>{t("connect.waiting")}</p>
      </>,
      <>
        {notNow}
        {s.here === "pair" ? pair("default") : null}
        {s.elsewhere === "browser" ? (
          <a
            href={APP_DOWNLOAD_URL}
            target="_blank"
            rel="noreferrer"
            className={cn(buttonVariants({ size: "sm" }), ACTION)}
            data-testid="computer-download"
          >
            <Download aria-hidden />
            {t("connect.download")}
          </a>
        ) : null}
      </>,
    );
  }

  // folder
  const title = t("folder.title");
  if (!p.devices)
    return frame(title, p.loadFailed ? reload : <Turning>{t("folder.loading")}</Turning>, notNow);
  const { options, first } = folderDevices(p.devices, view, p.thisId);
  const chosen = options.find((d) => d.deviceId === (p.deviceId ?? first)) ?? options[0];
  const block = chosen ? folderBlock(chosen) : null;
  const native = !!chosen && p.native && chosen.deviceId === p.thisId;
  // This computer is not linked yet: it may be the one with the files.
  const here = hereOf(p.here) === "pair";
  const failed = view.error && !p.error ? creationErrorKey(view.error) : null;
  return frame(
    title,
    <>
      <p className={BODY}>{t("folder.lead")}</p>
      {options.length > 1 && chosen ? (
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden className={cn(BODY, "shrink-0 text-muted-foreground")}>
            {t("folder.on")}
          </span>
          <Select
            items={options.map((d) => ({ value: d.deviceId, label: d.name }))}
            value={chosen.deviceId}
            onValueChange={(id) => (id ? p.onDevice(id as string) : undefined)}
            disabled={doing !== null}
          >
            <SelectTrigger
              aria-label={t("folder.on")}
              className="h-8 min-w-0 max-w-72 max-lg:h-11"
              data-testid="computer-device"
            />
            <SelectContent>
              {options.map((d) => (
                <SelectItem key={d.deviceId} value={d.deviceId}>
                  {d.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : chosen && !block ? (
        <Row icon={<MonitorCheck />}>{chosen.name}</Row>
      ) : null}
      {block && chosen ? <Row icon={<MonitorSmartphone />}>{t(block, { device: chosen.name })}</Row> : null}
      {failed ? (
        <p role="alert" className={cn(BODY, "text-destructive")}>
          {t(failed, { device: view.deviceName })}
        </p>
      ) : null}
      {chosen && !block && !native ? (
        <FolderBrowser
          key={chosen.deviceId}
          id="computer-folder"
          deviceId={chosen.deviceId}
          device={chosen.name}
          language={view.language}
          disabled={doing !== null}
          onChoose={(folder) => p.onFolder(chosen.deviceId, folder)}
        />
      ) : null}
    </>,
    <>
      {notNow}
      {here ? pair(!chosen || block ? "default" : "outline") : null}
      {native && !block ? (
        <Button
          size="sm"
          className={ACTION}
          disabled={doing !== null}
          onClick={() => p.onPick(chosen.deviceId)}
          data-testid="computer-pick"
        >
          {doing === "picking" ? <Spinner /> : <FolderOpen aria-hidden />}
          {t("folder.pick")}
        </Button>
      ) : null}
    </>,
  );
}

const act = (messageId: string, body: ComputerCardAction) =>
  api.post(`/api/v1/cards/${messageId}/computer`, {
    body: ComputerCardAction.parse(body),
    schema: ComputerCardAnswer,
  });

/** The wired card. */
export function ComputerCard({
  messageId,
  view,
  header,
}: {
  messageId: string;
  view: ComputerCardView;
  header: (state: ComputerCardState, language: ConnectLanguage) => ReactNode;
}) {
  const qc = useQueryClient();
  const desktop = useDesktop();
  const status = useDesktopStatus();
  const canPair = useCan("device.pair");
  const phone = useMediaQuery("(pointer: coarse) and (hover: none)");
  const detached = useDetachedWindow();
  const open = view.state === "connect" || view.state === "folder";
  const targets = useCreationTargets(open && !detached, REFRESH_MS);
  const [doing, setDoing] = useState<Doing>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  // The app said this is another computer: look through its folders instead.
  const [elsewhere, setElsewhere] = useState(false);
  const { language } = view;
  const t: T = (key, vars) => computerText(language, key, vars);

  // What an earlier step said never stays on the next one.
  const shown = `${view.state}:${view.creationId ?? ""}`;
  const before = useRef(shown);
  useEffect(() => {
    if (before.current === shown) return;
    before.current = shown;
    setError(null);
    setNote(null);
    if (view.state === "done" && view.projectName) refreshAfterCreation(qc);
  }, [shown, view.state, view.projectName, qc]);

  const run = async (kind: Exclude<Doing, null>, work: () => Promise<void>) => {
    if (doing) return;
    setDoing(kind);
    setError(null);
    setNote(null);
    try {
      await work();
    } finally {
      setDoing(null);
      setSending(null);
    }
  };
  /** The API's answer; a refusal is said in the card's words and the card is read again. */
  const send = async (body: ComputerCardAction, failed: (code: string | null) => string) => {
    try {
      await act(messageId, body);
    } catch (err) {
      setError(failed(isApiError(err) ? err.code : null));
    }
    await refreshCard(qc, messageId);
  };
  const nameOf = (id: string) => targets.data?.devices.find((d) => d.deviceId === id)?.name ?? null;
  const sendFolder = (id: string, folder: ChosenFolder) => {
    setSending(folder.name);
    setDoing("sending");
    return send({ action: "folder", deviceId: id, folder: folder.id, name: folder.name }, (code) =>
      t(creationErrorKey(code), { device: nameOf(id) }),
    );
  };

  const pair = () =>
    run("pairing", async () => {
      const result = await desktop?.pairComputer?.({ language }).catch(() => ({ state: "failed" as const }));
      if (!result || result.state === "failed") setError(t("connect.failed"));
      else if (result.state === "window") setNote(t("connect.window"));
      else if (result.state === "stopped") setNote(t("connect.stopped"));
      await targets.refetch();
    });
  const pick = (id: string) =>
    run("picking", async () => {
      const result = await desktop
        ?.chooseProjectFolder?.(id)
        .catch(() => ({ ok: false, reason: "failed" }) as const);
      if (!result) return;
      if (result.ok) return sendFolder(id, { id: result.folder, name: result.name });
      if (result.reason === "other_device") return setElsewhere(true);
      const key = pickErrorKey(result.reason);
      if (key) setError(t(key, { device: nameOf(id) }));
    });

  const here: ThisComputer = desktop
    ? { app: true, status, canPair, oneTap: !!desktop.pairComputer }
    : { app: false, phone };
  return (
    <ComputerCardBody
      view={view}
      here={here}
      thisId={status?.deviceId ?? null}
      devices={targets.data?.devices}
      loadFailed={targets.isError && !targets.data}
      detached={detached}
      native={!!desktop?.chooseProjectFolder && !elsewhere}
      doing={doing}
      sending={sending}
      error={error}
      note={note}
      deviceId={deviceId}
      onDevice={(id) => {
        setDeviceId(id);
        setError(null);
      }}
      onPair={() => void pair()}
      onContinue={(id) =>
        void run("continuing", () => send({ action: "continue", deviceId: id }, () => t("notNowFailed")))
      }
      onPick={(id) => void pick(id)}
      onFolder={(id, folder) => void run("sending", () => sendFolder(id, folder))}
      onDecline={() => void run("declining", () => send({ action: "decline" }, () => t("notNowFailed")))}
      onReload={() => void targets.refetch()}
      header={header(view.state, language)}
    />
  );
}
