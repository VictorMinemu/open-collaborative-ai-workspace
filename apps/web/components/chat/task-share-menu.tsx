"use client";

import { Bot, Share2, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { TransferMode } from "@/lib/transfer-queries";

export function TaskShareMenu({ onChoose }: { onChoose: (mode: TransferMode) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="sm" />}
        data-testid="task-share"
        aria-label="Share task"
        className="max-lg:h-11 max-lg:min-w-11"
      >
        <Share2 aria-hidden />
        <span className="@max-[19rem]:sr-only">Share</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem className="max-lg:min-h-11" onClick={() => onChoose("invite")}>
          <UserPlus aria-hidden />
          Invite a colleague
        </DropdownMenuItem>
        <DropdownMenuItem className="max-lg:min-h-11" onClick={() => onChoose("handoff")}>
          <Bot aria-hidden />
          Hand off to a team bot
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
