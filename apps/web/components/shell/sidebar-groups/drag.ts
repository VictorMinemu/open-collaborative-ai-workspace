"use client";

import { Id } from "@ocw/contracts";
import { type DragEvent, useState } from "react";

/**
 * Dragging in a chat list with groups (ADR-0159), on the browser's own drag and drop: a row is a link, which the browser
 * already drags, so nothing else is loaded and a touch never starts one (a phone uses the menus). While a drag is over a
 * place only its types can be read, so a chat of a group carries one more type than a loose one.
 */

export const CHAT_DRAG = "application/x-ocw-sidebar-chat";
/** Beside `CHAT_DRAG`: the chat is in a group, so the list outside the groups can take it out. */
export const GROUPED_DRAG = "application/x-ocw-sidebar-grouped";
export const GROUP_DRAG = "application/x-ocw-sidebar-group";

/** What the last drag of this page carries. Another page can set the same types, so a drop is checked against it. */
let started: Readonly<Record<string, string>> = {};

/** The id a drop brings, only when it is a stable id and the drag began in this page; else null. */
export function droppedId(type: string, value: string): string | null {
  return started[type] === value && Id.safeParse(value).success ? value : null;
}

export function startDrag(e: Pick<DragEvent, "dataTransfer">, data: Record<string, string>): void {
  started = data;
  for (const [type, value] of Object.entries(data)) e.dataTransfer.setData(type, value);
  e.dataTransfer.effectAllowed = "copyMove";
}

/** A place that takes a drag of any of `types`; `over` while one that it takes is above it. */
export function useDropPlace(types: readonly string[], onDrop: (type: string, id: string) => void) {
  const [over, setOver] = useState(false);
  const taken = (e: DragEvent) => types.find((t) => e.dataTransfer.types.includes(t));
  return {
    over,
    props: {
      onDragOver: (e: DragEvent) => {
        if (!taken(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setOver(true);
      },
      onDragLeave: (e: DragEvent) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setOver(false);
      },
      onDrop: (e: DragEvent) => {
        setOver(false);
        const type = taken(e);
        if (!type) return;
        e.preventDefault();
        const id = droppedId(type, e.dataTransfer.getData(type));
        if (id) onDrop(type, id);
      },
    },
  };
}
