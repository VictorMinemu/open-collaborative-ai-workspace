import type { ReactNode } from "react";
import { chatNames } from "@/lib/appearance";

/**
 * Who speaks, in the chats that have no author line because the sides already tell it. Drawn only in the one-column
 * styles (ADR-0163); screen readers have their own words for it beside it.
 */
export function ChatName({ children }: { children: ReactNode }) {
  if (!chatNames.use()) return null;
  return (
    <span data-chat-name="" aria-hidden className="block font-semibold text-[13.5px] leading-6">
      {children}
    </span>
  );
}
