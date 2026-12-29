"use client";
import { BRIEF_REQUEST, type CoordinationCase, EventTypes, type PersonalAgent, topic } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, type Ref, useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  type NoAgent,
  OnboardingPanel,
  readHeroLater,
  writeHeroLater,
} from "@/components/agent/onboarding/onboarding-hero";
import { Composer } from "@/components/chat/composer";
import { PrivateAgentAvatar } from "@/components/chat/principal-avatar";
import { useCreateAgentChat } from "@/lib/agent-queries";
import { isApiError } from "@/lib/api";
import { useFollowUps } from "@/lib/follow-up-queries";
import { hrKeys } from "@/lib/hr-queries";
import { useInboxTotal } from "@/lib/inbox-queries";
import { usePermissionCheck } from "@/lib/permissions";
import { useMe, useMembers } from "@/lib/queries";
import { useTopic } from "@/lib/realtime";
import { checkChatIntent } from "@/lib/secret-preflight";
import { cn } from "@/lib/utils";
import { agentChatPath, followUpsPath } from "../model";
import { useCoordinationInbox, WidgetInbox } from "../widgets/inbox";
import {
  actOnReview,
  agentReview,
  approvesMessage,
  type DeliveryEdit,
  invalidRevision,
} from "./agent-review";
import { useAssistance } from "./assistance";
import { answer } from "./dialogue";
import { DeliveryCard, type DeliveryPreview, DraftContext } from "./draft-body";
import { type Context, confirm, inSpanish, language, plain, type Reply, requestBody } from "./language";
import { attention, finished } from "./model";
import { decision, detail } from "./people";
import { isDraftControl } from "./routing";
import { scheduleRisk } from "./signals";
import { isSourceProofCommand } from "./source-proof";
import type { SuggestionTurn } from "./suggestions";

export type DeskHandle = { send: (text: string) => boolean };
type Props = {
  renderChat?: (panel: ReactNode) => ReactNode;
  editMessage?: (placeholder: string, revision?: string) => void;
  embedded?: boolean;
  tail?: readonly SuggestionTurn[];
  conversationId?: string;
  /** No personal agent (phase 33, D-01): the onboarding hero's case, the create's status and the one `start`. */
  noAgent?: NoAgent;
  agent?: Pick<PersonalAgent, "name" | "id" | "avatarUrl" | "status">;
  handle?: Ref<DeskHandle>;
  onBusy?: (busy: boolean) => void;
};
type Line = { id: string; user: string; response: string; preview?: DeliveryPreview };
function readHours(key: string) {
  try {
    const n = Number(localStorage.getItem(key));
    if ([4, 12, 24, 48].includes(n)) return n;
  } catch {}
  return 24;
}
/** The browser's storage, or none (server render, blocked storage); `readHeroLater` treats none as "show the hero". */
function storage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function Today(props: Props) {
  const me = useMe({ enabled: false }).data;
  if (!me) return props.renderChat?.(null) ?? null;
  const scope = `${me.organization.id}/${me.user.id}`;
  return (
    <Desk
      key={`${scope}/${props.agent?.id ?? "team"}`}
      {...props}
      scope={scope}
      viewer={me.user.id}
      first={me.user.name.split(" ")[0] ?? ""}
      zone={me.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone}
    />
  );
}
function Desk({
  renderChat,
  editMessage,
  embedded,
  tail,
  conversationId,
  noAgent,
  agent,
  handle,
  scope,
  viewer,
  first,
  zone,
  onBusy,
}: Props & { scope: string; viewer: string; first: string; zone: string }) {
  const router = useRouter();
  const requested = useSearchParams().get("request");
  const qc = useQueryClient();
  const [lines, setLines] = useState<Line[]>([]);
  const [spanish, setSpanish] = useState(
    () => typeof navigator !== "undefined" && navigator.language.startsWith("es"),
  );
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const consumed = useRef<string | null>(null);
  const previous = useRef<Reply | undefined>(undefined);
  const end = useRef<HTMLDivElement>(null);
  const inputBar = useRef<HTMLDivElement>(null);
  const pref = `ocw.warningHours/${scope}`;
  const [hours, setHours] = useState(() => readHours(pref));
  // "Ahora no" keeps the hero compact for 7 days per organization × person (UI-SPEC § 1.3).
  const [collapsed, setCollapsed] = useState(() => readHeroLater(storage(), scope, new Date()));
  const compactLink = useRef<HTMLButtonElement>(null);
  const focusCompact = useRef(false);
  useEffect(() => {
    if (collapsed && focusCompact.current) {
      focusCompact.current = false;
      compactLink.current?.focus();
    }
  }, [collapsed]);
  const permitted = usePermissionCheck();
  const can = permitted("member.read") && permitted("channel.read");
  const write = permitted("channel.post");
  const approvals = useInboxTotal();
  const directory = useMembers();
  const people = (directory.data?.members ?? []).filter((p) => p.status === "active" && p.userId !== viewer);
  const create = useCreateAgentChat(agent?.id ?? "");
  const active = agent && agent.status !== "disabled" ? agent.id : undefined;
  const follow = useFollowUps(active ?? "", null, !!active && !embedded);
  const checks =
    follow.state.kind === "ready"
      ? follow.state.data.items.filter(
          (i) =>
            i.status === "ready" ||
            (i.status === "active" &&
              i.criteria.some((c) => c.outcome === "changed" || c.outcome === "review")),
        )
      : [];
  const inbox = useCoordinationInbox(scope, can);
  useTopic(topic("user", viewer), (frame) => {
    if (can && frame.op === "ev" && frame.type === EventTypes.coordinationChanged) void inbox.refetch();
  });
  const unique = new Map<string, CoordinationCase>();
  if (can && !inbox.error)
    for (const page of inbox.data?.pages ?? [])
      for (const c of page.cases) if ((unique.get(c.id)?.version ?? 0) < c.version) unique.set(c.id, c);
  const all = [...unique.values()];
  const status = (i: CoordinationCase) => attention(i, viewer, inbox.dataUpdatedAt, hours);
  const priority = (c: CoordinationCase) => {
    const n = [
      "Review date change",
      "Overdue",
      "Due soon",
      "Verify result",
      "Review alternative",
      "Question for you",
      "Request for you",
      "For your information",
      "Your commitment",
    ].indexOf(status(c));
    return n < 0 ? 10 : n;
  };
  const open = all.filter((c) => !finished(c)).sort((a, b) => priority(a) - priority(b));
  const firstItem = requested ? unique.get(requested) : embedded ? undefined : open[0];
  const say = language(spanish);
  const { assistance, panel, enableAgentBriefs, agentBriefsActive } = useAssistance(
    scope,
    viewer,
    active,
    can && !inbox.isError,
    write,
    all,
    say,
    embedded,
  );
  const context: Context = {
    enableAgentBriefs,
    ...(can && !inbox.isError ? { assistance } : {}),
    say,
    viewer,
    people,
    items: all,
    hours,
    zone,
    agentId: active,
    canWrite: can && write && directory.isSuccess && inbox.isSuccess,
    name: (id) =>
      directory.data?.members.find((p) => p.userId === id)?.displayName ?? say("Un compañero", "A teammate"),

    setHours: (n) => {
      localStorage.setItem(pref, String(n));
      setHours(n);
    },
    prepare: async (c) => {
      if (!active) return;
      const { chat } = await create.mutateAsync({
        body: BRIEF_REQUEST,
        mentions: [],
        caseRef: { id: c.id, version: c.version },
        clientMessageId: crypto.randomUUID(),
      });
      router.push(`${agentChatPath(active, chat.id)}?request=${c.id}`);
    },
    refreshHr: () => {
      void qc.invalidateQueries({ queryKey: hrKeys.all });
      void qc.invalidateQueries({ queryKey: ["approvals"] });
    },
    refreshTemplates: () => {
      void qc.invalidateQueries({ queryKey: ["record-templates"] });
    },
    refreshWork: () => {
      void qc.invalidateQueries({ queryKey: ["coordination", scope] });
      void qc.invalidateQueries({ queryKey: ["background"] });
      void qc.invalidateQueries({ queryKey: ["automations"] });
    },
  };
  const initial = firstItem ? detail(context, firstItem) : undefined;

  useEffect(() => {
    const last = end.current;
    if (!last || !(lines.length || busy)) return;
    // The standalone composer sticks inside the scroller and can cover the final receipt.
    last.style.scrollMarginBottom = `${inputBar.current?.offsetHeight ?? 0}px`;
    last.scrollIntoView({ block: "nearest" });
  }, [lines, busy]);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    if (!can || inbox.isError) {
      previous.current = undefined;
      setLines([]);
    }
  }, [can, inbox.isError]);
  // The model owns free-form turns, including edits. Local code only handles a review,
  // a concrete decision on a visible case, or an explicit control such as revocation.
  const [expired, setExpired] = useState<string | null>(null);
  const last = tail?.at(-1);
  const [edit, setEdit] = useState<DeliveryEdit | null>(null);
  useEffect(() => {
    if (!can && edit?.source.messageId) setExpired(edit.source.messageId);
    if (!can || (last && last.id !== edit?.source.messageId)) setEdit(null);
  }, [can, last, edit?.source.messageId]);
  const review =
    embedded &&
    conversationId &&
    tail &&
    active &&
    !requested &&
    !lines.length &&
    last &&
    last.id !== expired &&
    last.id !== consumed.current
      ? agentReview(context, tail, conversationId, Date.now(), edit)
      : null;
  const originTime = tail?.at(-2)?.createdAt;
  useEffect(() => {
    if (!review?.id || !last || !originTime) return;
    const timer = setTimeout(
      () => setExpired(last.id),
      Math.max(0, Date.parse(originTime) + 300000 - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [last, originTime, review?.id]);
  const latest = lines.at(-1)?.preview;
  const cardLanguage = language(last ? inSpanish(last.body, spanish) : spanish);
  // Leave a local revision available to copy when the approval window closes.
  const expiredEdit: DeliveryPreview | undefined =
    edit &&
    last?.id === edit.source.messageId &&
    active &&
    context.canWrite &&
    !lines.length &&
    (last.id === expired || (originTime && Date.now() - Date.parse(originTime) > 300000))
      ? {
          id: last.id,
          kind: edit.source.kind,
          subject: edit.text,
          recipient: context.name(edit.source.recipientId),
          state: "blocked",
          reason: cardLanguage(
            "El borrador ha caducado. Pide uno nuevo.",
            "Draft expired. Ask for a new one.",
          ),
        }
      : undefined;
  const preview =
    renderChat && editMessage && last
      ? (review?.preview ??
        expiredEdit ??
        (latest?.id === last.id && can && !inbox.isError ? latest : undefined))
      : undefined;
  const hint = preview ? undefined : review?.hint;
  const send = (raw: string, clicked?: { send: string }) => {
    if (clicked && (!review?.delivery || clicked.send !== review.id || consumed.current === review.id))
      return true;
    if (pending.current) return true;
    if (expiredEdit && approvesMessage(clicked ?? raw, expiredEdit.id)) return true;
    const body = raw.trim();
    const es = inSpanish(body, last ? inSpanish(last.body, spanish) : spanish);
    const speak = language(es);
    const prior = previous.current ?? initial;
    const scoped = { ...context, say: speak };
    const normalized = plain(requestBody(body));
    const stop =
      /^(?:deja de preparar(?: mis encargos)?|para la preparacion|stop preparing|deja de vigilar|para la vigilancia|stop watching)$/.test(
        normalized,
      );
    let result: Reply | Promise<Reply> | undefined;
    let sending: DeliveryPreview | undefined;
    if (!clicked && !checkChatIntent(body))
      result = {
        text: speak("Quita las credenciales antes de seguir.", "Remove credentials before continuing."),
      };
    else if (stop) result = answer(scoped, body, undefined);
    else if (review && tail && conversationId) {
      const current = agentReview(scoped, tail, conversationId, Date.now(), edit);
      if (current?.id !== review.id && approvesMessage(clicked ?? body, review.id)) {
        setExpired(review.id);
        return true;
      }
      if (current?.id === review.id) {
        // Keep the editor open with its inline validation instead of posting "yes" to chat.
        if (current.delivery && invalidRevision(current.delivery, clicked ?? body)) return true;
        result = actOnReview(scoped, current, clicked ?? body);
        if (
          result &&
          current.delivery &&
          preview?.state === "ready" &&
          approvesMessage(clicked ?? body, current.id)
        )
          sending = { ...preview, state: "sending" };
        if (result) consumed.current = review.id;
      }
    } else if (
      noAgent?.case === "create" &&
      noAgent.status !== "creating" &&
      !prior?.next &&
      (/^(?:(?:quiero )?crea(?:r|me)? (?:mi|un) agente(?: personal)?|activa mi agente|create (?:my|a) (?:personal )?agent|set up my agent|crealo|create it)$/.test(
        plain(requestBody(body)),
      ) ||
        (!initial && !lines.length && /^(?:si|yes|si,? por favor|yes,? please)$/.test(plain(body))))
    ) {
      result = confirm(
        speak,
        speak(
          "Crearé tu agente personal en este espacio y abriré una conversación privada. ¿Lo creo?",
          "I’ll create your personal agent in this workspace and open a private chat. Shall I create it?",
        ),
        /^(?:si|yes|crealo|create it|adelante|confirmo|confirm)$/,
        async () => {
          noAgent.start(speak);
          return { text: speak("Estoy creando tu agente…", "I’m creating your agent…") };
        },
      );
    } else if (/^(?:mas|ver mas|more|load more)$/.test(plain(body)) && inbox.hasNextPage) {
      result = inbox.fetchNextPage().then(() => ({
        text: speak(
          "He cargado los siguientes encargos. ¿Qué quieres buscar?",
          "I loaded older requests. What would you like to find?",
        ),
      }));
    } else {
      const latest = prior?.related && unique.get(prior.related.id);
      const focused =
        latest && prior?.related && latest.version > prior.related.version ? latest : prior?.related;
      if (!active || prior?.next || isDraftControl(body) || isSourceProofCommand(body))
        result = answer(scoped, body, prior, focused);
      else if (focused) result = decision(scoped, focused, body);
    }
    if (!result && clicked) {
      setExpired(clicked.send);
      return true;
    }
    if (!result && active) {
      if (embedded) {
        previous.current = undefined;
        setLines([]);
      }
      return false;
    }
    if (!result)
      result = {
        text: speak(
          "Aquí puedo gestionar encargos y vacaciones. Para otras consultas necesitas activar tu agente personal.",
          "I can handle team requests and leave here. Other questions need an active personal agent.",
        ),
      };
    const id = crypto.randomUUID();
    pending.current = true;
    previous.current = undefined;
    setSpanish(es);
    setBusy(true);
    onBusy?.(true);
    const line = (response: string, draft?: DeliveryPreview): Line => ({
      id,
      user: body,
      response,
      ...(draft ? { preview: draft } : {}),
    });
    setLines((old) => [...old.slice(-19), line("", sending)]);
    const finish = (r: Reply, failed = false) => {
      if (!live.current) return;
      previous.current = r;
      const receipt: DeliveryPreview | undefined = sending
        ? r.related
          ? { ...sending, subject: r.related.subject, state: "sent" }
          : { ...sending, state: "blocked", reason: r.text }
        : failed && preview && review?.delivery?.editedSubject
          ? { ...preview, state: "blocked", reason: r.text }
          : undefined;
      setLines((old) => (old.length ? [...old.slice(0, -1), line(r.text, receipt)] : []));
      pending.current = false;
      setBusy(false);
      onBusy?.(false);
      if (r.related && can) void inbox.refetch();
    };
    void Promise.resolve(result).then(finish, (err) => {
      if (can) void inbox.refetch();
      const text = isApiError(err, 409)
        ? speak(
            "Ha cambiado desde que lo revisaste. Vuelve a pedirme los detalles antes de decidir.",
            "This changed since your review. Ask for the latest details before deciding.",
          )
        : isApiError(err, 403) || isApiError(err, 404)
          ? speak(
              "No tienes acceso a esa operación o ya no está disponible.",
              "That operation is unavailable or no longer allowed.",
            )
          : isApiError(err, 400)
            ? speak(
                "No he podido validar los datos. Revisa las fechas y el texto.",
                "I couldn’t validate those details. Check dates and wording.",
              )
            : speak(
                "No pude comprobar el resultado. Revisa el estado antes de repetir la operación.",
                "I couldn’t verify the result. Check the status before trying again.",
              );
      finish({ text }, true);
    });
    return true;
  };
  useImperativeHandle(handle, () => ({ send }));
  const showBriefLink = embedded && !requested && agentBriefsActive && panel;
  const constraint =
    !embedded && firstItem && firstItem.kind === "request" && !finished(firstItem)
      ? scheduleRisk(firstItem.subject, say)
      : null;
  const visible = lines.filter((l) => !l.preview);
  const risk = firstItem ? status(firstItem) : null;
  const later = () => {
    writeHeroLater(storage(), scope, new Date());
    focusCompact.current = true;
    setCollapsed(true);
  };
  // Today's existing blocks, in their order: the inbox status or the open request, the assistance panel, the approvals
  // link and the follow-up links. With no agent they move into the hero panel (UI-SPEC § 1.1, O1).
  const blocks = (
    <>
      {inbox.isError && can ? (
        <p role="alert">
          {say(
            "No pude consultar tus encargos. Sigo aquí para ayudarte.",
            "I couldn’t check your team requests. I’m here to help.",
          )}
        </p>
      ) : can && inbox.isPending ? (
        <p role="status" className="text-muted-foreground">
          {say("Estoy revisando tus pendientes…", "Checking what needs your attention…")}
        </p>
      ) : initial ? (
        <div className="max-w-prose space-y-2 text-base leading-relaxed wrap-anywhere">
          {(risk === "Overdue" || risk === "Due soon") && (
            <p className="font-medium text-amber-700 dark:text-amber-400">
              {risk === "Overdue"
                ? say("El plazo ya ha vencido.", "The deadline has passed.")
                : say("Se acerca el plazo.", "The deadline is approaching.")}
            </p>
          )}
          <p className="whitespace-pre-wrap">{initial.text}</p>
          {open.length > 1 && (
            <p className="text-sm text-muted-foreground">
              {say(`Tienes ${open.length} asuntos abiertos.`, `You have ${open.length} open items.`)}
            </p>
          )}
        </div>
      ) : !lines.length && !noAgent && !checks.length && !approvals ? (
        <p className="text-lg text-muted-foreground">
          {say("¿Qué quieres resolver hoy?", "What would you like to get done today?")}
        </p>
      ) : null}
      {panel}
      {approvals > 0 && (
        <Link
          href="/agent/approvals"
          className="block text-sm text-primary underline-offset-4 hover:underline max-lg:flex max-lg:min-h-11 max-lg:items-center"
        >
          {say(
            `Tienes ${approvals} decisiones pendientes de revisión.`,
            `You have ${approvals} decisions waiting for review.`,
          )}
        </Link>
      )}
      {checks.slice(0, 2).map((i) => (
        <Link
          key={i.id}
          className="block text-sm text-primary underline-offset-4 hover:underline max-lg:flex max-lg:min-h-11 max-lg:items-center"
          href={followUpsPath(i.agentId, i.id)}
        >
          {say("He encontrado novedades en", "I found an update for")} “{i.terms.objective}”.
        </Link>
      ))}
    </>
  );
  const log = (
    <div
      role="log"
      aria-live="polite"
      // Inside the hero panel an empty log takes no room: it cancels the panel's gap until a line arrives.
      className={cn("grid gap-6 text-base leading-relaxed", noAgent && "-mt-6 has-[>div:not(:empty)]:mt-0")}
    >
      {visible.map((line) => (
        <div className="grid min-w-0 gap-4 whitespace-pre-wrap wrap-anywhere" key={line.id}>
          <p className="max-w-[88%] justify-self-end rounded-2xl rounded-br-sm bg-muted px-4 py-2.5">
            {line.user}
          </p>
          <p className="max-w-prose">{line.response || say("Un momento…", "One moment…")}</p>
        </div>
      ))}
      <div ref={end} />
    </div>
  );
  const notes = (
    <>
      {hint && !lines.length && (
        <p
          className={cn(
            "text-sm text-muted-foreground leading-relaxed",
            noAgent && !embedded ? "max-w-prose" : "mx-auto max-w-3xl px-5",
          )}
          role="status"
        >
          {hint}
        </p>
      )}
      {constraint && (
        <p
          role="status"
          className="rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm leading-relaxed text-amber-900 dark:text-amber-200"
        >
          <strong className="block">{say("Comprueba las fechas", "Check the dates")}</strong>
          {constraint}
        </p>
      )}
    </>
  );
  const panelContent = (
    <>
      <div
        className={
          embedded
            ? "scrollbar-thin max-h-[36dvh] overflow-auto border-t py-3"
            : cn(
                "mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-7",
                noAgent ? "px-4 py-8 sm:px-7 sm:py-10" : "px-5 py-10 sm:px-7",
              )
        }
        data-testid={embedded ? "agent-work-dialogue" : "agent-today"}
      >
        {showBriefLink}
        {/* WR-06: with no agent the hint and the date constraint sit on the hero panel, never on the fog (O1). */}
        {!(!embedded && noAgent) && notes}
        {!embedded && noAgent ? (
          <OnboardingPanel
            say={say}
            first={first}
            noAgent={noAgent}
            collapsed={collapsed}
            hasRequest={!!initial}
            onLater={later}
            compactRef={compactLink}
          >
            {notes}
            <div className="min-w-0 space-y-3 empty:hidden">{blocks}</div>
            {log}
          </OnboardingPanel>
        ) : (
          <>
            {!embedded && (
              <div className="flex min-w-0 flex-col items-start gap-4">
                {agent && (
                  <PrivateAgentAvatar
                    name={agent.name}
                    avatarUrl={agent.avatarUrl}
                    seed={agent.id}
                    className="size-11 text-lg"
                  />
                )}
                <div className="min-w-0 space-y-3">
                  <h2 className="text-[26px] leading-tight font-semibold tracking-tight text-balance wrap-anywhere sm:text-[32px]">
                    {say(`Hola, ${first}`, `Hello, ${first}`)}
                  </h2>
                  {blocks}
                </div>
              </div>
            )}
            {log}
          </>
        )}
      </div>
      {!handle && (
        <div
          ref={inputBar}
          className={cn(
            "sticky bottom-0 mx-auto w-full max-w-3xl",
            // IN-06: never transparent over the fog, so scrolled panel text never meets the composer on the fog; the
            // panel surface fades in over the bar's top padding and the fog still shows above it.
            noAgent
              ? "bg-(--fog-panel) [mask-image:linear-gradient(to_bottom,transparent,black_1rem)]"
              : "bg-background",
            "p-4",
          )}
        >
          <Composer
            privateAgent
            mentions={false}
            placeholder={say("Escribe aquí…", "Write here…")}
            candidates={[]}
            onSend={(body) => send(body)}
            disabled={busy}
            autoFocus={false}
          />
        </div>
      )}
    </>
  );
  const dialogue =
    embedded && !visible.length && !constraint && !hint && !showBriefLink ? null : panelContent;
  if (!renderChat) return dialogue;
  const intro = last?.body.trim().split(/\r?\n/).slice(0, -1).join("\n").trim();
  const slot =
    preview && editMessage
      ? {
          id: preview.id,
          body: (
            <>
              {intro && <p className="mb-3 whitespace-pre-wrap wrap-anywhere">{intro}</p>}
              <DeliveryCard
                preview={preview}
                say={cardLanguage}
                editor={{
                  editing: edit?.source.messageId === preview.id && edit.before !== null,
                  start: () => {
                    if (!review?.delivery) return;
                    const { editedSubject: _, ...source } = review.delivery;
                    setEdit({ source, text: preview.subject, before: preview.subject });
                  },
                  change: (text) => setEdit((current) => current && { ...current, text }),
                  done: () => setEdit((current) => current && { ...current, before: null }),
                  cancel: () =>
                    setEdit(
                      (current) =>
                        current && { ...current, text: current.before ?? current.text, before: null },
                    ),
                }}
                onSend={() => send("", { send: preview.id })}
                onEdit={() =>
                  editMessage(
                    cardLanguage("¿Qué cambiarías del mensaje?", "What should I change about the message?"),
                    review?.delivery?.editedSubject
                      ? cardLanguage(
                          `Usa esta versión para ${preview.recipient}:
${preview.subject}

Cambios: `,
                          `Use this version for ${preview.recipient}:
${preview.subject}

Changes: `,
                        )
                      : undefined,
                  )
                }
              />
            </>
          ),
        }
      : null;
  const snapshot =
    can && !inbox.error && !directory.error
      ? {
          scope,
          people,
          items: all,
          at: inbox.dataUpdatedAt,
          loading: !inbox.data || !directory.data,
          more: inbox.hasNextPage,
          busy: inbox.isFetching,
          load: () => void inbox.fetchNextPage(),
        }
      : null;
  return (
    <WidgetInbox.Provider value={snapshot}>
      <DraftContext.Provider value={slot}>{renderChat(dialogue)}</DraftContext.Provider>
    </WidgetInbox.Provider>
  );
}
