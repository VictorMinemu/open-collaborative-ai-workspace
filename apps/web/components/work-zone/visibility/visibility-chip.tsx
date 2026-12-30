"use client";

import { type SessionVisibilityKind, topic, type WorkSession } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, useId, useLayoutEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetCloseButton, SheetContent, SheetTrigger } from "@/components/ui/sheet";
import { useSheetSurface } from "@/components/work-zone/control-surface";
import { useMe } from "@/lib/queries";
import { useTopic } from "@/lib/realtime";
import { chipName, type LongLabelInput, longLabel, sessionPlace, shortLabel } from "@/lib/session-visibility";
import { cn } from "@/lib/utils";
import {
  createAudienceUndo,
  useSessionVisibility,
  useUpdateSessionVisibility,
  visKeys,
} from "@/lib/visibility-queries";
import { useWorkProjects } from "@/lib/work-project-queries";
import { resetSessionRights, sessionListStale, workSessionScope } from "@/lib/workzone-queries";
import { useWorkZone } from "../work-zone-context";
import { CHOICE_ICON } from "./audience-rows";
import { VisibilityPanel } from "./visibility-panel";

type ChipSession = Pick<
  WorkSession,
  | "id"
  | "projectId"
  | "visibility"
  | "teamProject"
  | "teamProjectHidden"
  | "projectName"
  | "deviceName"
  | "createdBy"
  | "createdByName"
>;

/** The panel's checked radio (editable) or its title (read-only) gets the focus when it opens (§Focus). */
function focusTarget(): HTMLElement | true {
  const panel = document.querySelector<HTMLElement>('[data-testid="visibility-panel"]');
  return (
    panel?.querySelector<HTMLElement>('input[type="radio"]:checked') ??
    panel?.querySelector<HTMLElement>("[data-visibility-title]") ??
    true
  );
}

/** The sheet focuses its title, never the search field (no keyboard popping up on a phone, §Focus). */
function sheetFocus(): HTMLElement | true {
  return document.querySelector<HTMLElement>("[data-visibility-title]") ?? true;
}

/**
 * Who can see this session, in the session header (Phase 07.9, UI-SPEC §1.1, D-07, N1–N5): one chip right before the
 * presence stack, with the short label from the session DTO (it never waits for a request), the AI-chat audience chip's
 * look, no colour. Below 640 it is icon-only on the project's default and icon + label otherwise. It opens the panel:
 * a popover on ≥ 640, a bottom sheet below. Below 768 its hit area is 44 × 44 (the `::before` reaches 7 px past the
 * padding box, 6 px past the border: the header's gap). Never disabled and never hidden: everyone who sees the session may ask who
 * else does; `canChange` (the API's `work_session.visibility`) only names what the panel lets them do.
 */
export function VisibilityChip({
  session,
  viewerId,
  canChange,
  checking,
  open,
  onOpenChange,
  entrySlot,
  onOpened,
  finalFocus,
}: {
  session: ChipSession;
  viewerId: string | null | undefined;
  canChange: boolean;
  checking: boolean;
  /** Held by the session header, so turning the screen (another header, another chip) keeps the panel open. */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * On a phone the chip is a row of the session sheet: it is drawn in this element while that sheet is open (null: not
   * drawn). The panel, its reads and a pending Undo stay here, so closing the sheet never drops them.
   */
  entrySlot?: HTMLElement | null;
  /** The panel opened: the caller closes the sheet the chip was in. */
  onOpened?: () => void;
  /** Where focus goes when the panel closes and the chip is gone. */
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  const inSheet = entrySlot !== undefined;
  const sheet = useSheetSurface() || inSheet;
  /** The project's Share dialog took over: the closing panel must not pull the focus back behind it. */
  const sharing = useRef(false);
  const setOpen = (next: boolean) => {
    if (next) sharing.current = false;
    onOpenChange(next);
    if (next) onOpened?.();
  };
  const qc = useQueryClient();
  const me = useMe({ enabled: false }).data;
  const { update, pending, scope } = useUpdateSessionVisibility(session.id);
  const editable = canChange && !checking && !!viewerId && !session.teamProjectHidden;
  const triggerId = useId();
  const { openShareFolder } = useWorkZone();
  // ADR-0127: `sharedWith` is only on the folders of the viewer's own computers, outside any team project.
  const ownFolder = useWorkProjects().data?.personalRepos.some(
    (r) => r.projectId === session.projectId && r.sharedWith !== undefined,
  );
  const undo = useMemo(() => createAudienceUndo(qc, workSessionScope(qc, session.id)), [qc, session.id]);
  // Keep observing while the popup is closed. Reuse the panel's read or
  // finish it here if the panel unmounted during the rights refresh.
  const needAudience = editable && undo.active() && !qc.getQueryData(visKeys.view(session.id));
  const audience = useSessionVisibility(session.id, { enabled: needAudience });
  const renewed = audience.data;
  const failed = audience.isError;
  useLayoutEffect(() => () => undo.clear(), [undo]);
  useLayoutEffect(() => {
    // A visibility change invalidates even the editor's own projection.
    // Only the newly authorized writer may receive a pending Undo.
    const hide = () => undo.sync("checking");
    scope.signal.addEventListener("abort", hide, { once: true });
    return () => scope.signal.removeEventListener("abort", hide);
  }, [scope, undo]);
  useLayoutEffect(() => {
    if (checking || (editable && !renewed && !failed)) undo.sync("checking", Date.now(), update);
    else undo.sync(editable && !failed ? "allowed" : "denied", Date.now(), update);
  }, [checking, editable, failed, renewed, undo, update]);

  // Reuse the org stream and the session's normal rights reset. A new rule
  // can withdraw editing while leaving the session itself readable.
  useTopic(me ? topic("org", me.organization.id) : null, (frame) => {
    if ((open || pending || undo.active()) && scope.current() && sessionListStale(frame, viewerId ?? null)) {
      resetSessionRights(qc, session.id, "refresh");
    }
  });
  const v = session.visibility ?? {
    kind: "project",
    activeCount: 0,
    differsFromDefault: false,
    firstTeamName: null,
  };
  const kind: SessionVisibilityKind =
    (v.kind === "teams" || v.kind === "people") && v.activeCount === 0 ? "owner" : v.kind;
  const ctx: LongLabelInput & { firstTeamName: string | null } = {
    kind: v.kind,
    activeCount: v.activeCount,
    firstTeamName: session.teamProjectHidden ? null : v.firstTeamName,
    ownerName: session.createdByName,
    viewerIsOwner: viewerId === session.createdBy,
    // 07.10-07 (ME-01): a project the viewer can't open is "a project you can't open", never the device's users.
    ...sessionPlace(session.teamProjectHidden ? { ...session, teamProject: null } : session),
  };
  const label = checking ? "Checking access" : shortLabel(ctx);
  const name = checking ? label : chipName(longLabel(ctx), editable);
  const quiet = !v.differsFromDefault;
  const Icon = CHOICE_ICON[kind];

  const trigger = (
    <button
      type="button"
      id={triggerId}
      data-testid="visibility-chip"
      data-kind={kind}
      aria-haspopup="dialog"
      aria-label={name}
      title={name}
      className={cn(
        "relative flex min-w-0 shrink items-center gap-1.5 rounded-lg border text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40 data-popup-open:bg-accent data-popup-open:text-foreground",
        inSheet
          ? "h-11 px-3 text-[14px]"
          : "h-8 px-2 text-[12.5px] before:absolute before:-inset-[7px] before:z-10 md:before:hidden",
        sheet && quiet && !inSheet && "w-8 justify-center px-0",
      )}
    >
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span
        data-testid="visibility-chip-label"
        className={cn(
          "truncate font-medium",
          inSheet ? "max-w-[12rem]" : sheet ? (quiet ? "sr-only" : "max-w-[6.5rem]") : "max-w-[10rem]",
        )}
      >
        {label}
      </span>
    </button>
  );

  // Keep the trigger and popup mounted when Share becomes inspect-only.
  const row = (
    <div
      data-testid={editable ? "session-share" : undefined}
      className="flex min-w-0 items-center gap-2 text-[12px] font-medium max-md:[&_button]:min-w-[32px]"
    >
      {editable ? (
        <label className="cursor-pointer" htmlFor={triggerId}>
          Share
        </label>
      ) : null}
      {sheet ? (
        <SheetTrigger id={triggerId} render={trigger} />
      ) : (
        <PopoverTrigger id={triggerId} render={trigger} />
      )}
    </div>
  );
  const entry = entrySlot === undefined ? row : entrySlot ? createPortal(row, entrySlot) : null;
  const closeFocus = { finalFocus: () => (sharing.current ? false : (finalFocus?.current ?? true)) };
  const panel = (
    <VisibilityPanel
      key={`${scope.generation}:${session.createdBy}:${editable}:${checking}`}
      mode="edit"
      sessionId={session.id}
      surface={sheet ? "sheet" : "popover"}
      canChange={editable}
      checking={checking}
      update={update}
      scope={scope}
      undo={undo}
      triggerId={triggerId}
      onShareProject={
        ownFolder
          ? () => {
              sharing.current = true;
              setOpen(false);
              openShareFolder(session.projectId);
            }
          : undefined
      }
    />
  );
  if (sheet) {
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        {entry}
        <SheetContent
          side="bottom"
          data-testid="visibility-sheet"
          initialFocus={sheetFocus}
          {...closeFocus}
          showClose={false}
          className="h-auto max-h-[85dvh] gap-0 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
        >
          {/* The primitive's close, first in the tab order; 44 px on a phone (§1.6). */}
          <SheetCloseButton />
          <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" aria-hidden />
          {panel}
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {entry}
      <PopoverContent
        align="end"
        data-testid="visibility-popover"
        initialFocus={focusTarget}
        {...closeFocus}
        className="w-[22rem] max-w-[calc(100vw-1rem)] p-0"
      >
        {panel}
      </PopoverContent>
    </Popover>
  );
}
