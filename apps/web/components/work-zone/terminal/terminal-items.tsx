"use client";

import type { WorkSession } from "@ocw/contracts";
import { SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { projectPlaces, sessionPlace, type TerminalPlace } from "@/lib/work-terminals";
import { useTerminals } from "./terminals-context";

/** Where "New terminal" would open from a row, a page or a session (ADR-0203); empty = it is not offered there. */
export function useTerminalPlaces(
  where:
    | { projectId: string }
    | { teamProjectId: string }
    | { session: Pick<WorkSession, "id" | "projectId" | "deviceId" | "status"> }
    | null,
): TerminalPlace[] {
  const { devices, projects } = useTerminals();
  if (!where || devices.length === 0) return [];
  if ("session" in where && where.session.status === "archived") return [];
  return "session" in where ? sessionPlace(devices, where.session) : projectPlaces(devices, projects, where);
}

/** "New terminal", once per folder it could open in; one that cannot open now says why under its name. */
export function NewTerminalItems({ places }: { places: readonly TerminalPlace[] }) {
  const { open } = useTerminals();
  return places.map((place) => (
    <DropdownMenuItem
      key={place.projectId}
      data-testid="new-terminal"
      className="max-md:min-h-11"
      disabled={place.reason !== null}
      onClick={() => open(place)}
    >
      <SquareTerminal />
      <span className="grid min-w-0">
        <span>New terminal</span>
        {place.reason || places.length > 1 ? (
          <span className="max-w-64 text-muted-foreground text-xs leading-snug">
            {places.length > 1 ? `${place.label}${place.reason ? ". " : ""}` : ""}
            {place.reason}
          </span>
        ) : null}
      </span>
    </DropdownMenuItem>
  ));
}

/** The items for a menu, or null when it has none (so the menu's button can stay away). */
export function useNewTerminalItems(where: Parameters<typeof useTerminalPlaces>[0]): ReactNode | null {
  const places = useTerminalPlaces(where);
  return places.length > 0 ? <NewTerminalItems places={places} /> : null;
}

/** The project page's button: straight to the terminal, or to the choice of folder and the reason it can't open. */
export function NewTerminalButton({ where }: { where: { teamProjectId: string } }) {
  const { open } = useTerminals();
  const places = useTerminalPlaces(where);
  const [only] = places;
  if (!only) return null;
  const button = {
    variant: "outline",
    size: "sm",
    "aria-label": "New terminal",
    className: "max-md:size-11 max-md:p-0",
  } as const;
  const inside = (
    <>
      <SquareTerminal /> <span className="max-md:sr-only">Terminal</span>
    </>
  );
  if (places.length === 1 && only.reason === null)
    return (
      <Button {...button} data-testid="project-new-terminal" onClick={() => open(only)}>
        {inside}
      </Button>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button {...button} />} data-testid="project-new-terminal">
        {inside}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <NewTerminalItems places={places} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The same as a plain row of a phone's session sheet (a sheet is not a menu). */
export function NewTerminalRows({
  session,
  className,
  onOpen,
}: {
  session: Pick<WorkSession, "id" | "projectId" | "deviceId" | "status">;
  className: string;
  onOpen: () => void;
}) {
  const { open } = useTerminals();
  const [place] = useTerminalPlaces({ session });
  if (!place) return null;
  return (
    <div className="grid border-t pt-2">
      <button
        type="button"
        data-testid="new-terminal"
        disabled={place.reason !== null}
        onClick={() => {
          onOpen();
          open(place);
        }}
        className={`${className} disabled:text-muted-foreground`}
      >
        <SquareTerminal aria-hidden />
        <span className="grid min-w-0">
          New terminal
          {place.reason ? <span className="text-muted-foreground text-xs">{place.reason}</span> : null}
        </span>
      </button>
    </div>
  );
}
