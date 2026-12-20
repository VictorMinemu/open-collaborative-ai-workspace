"use client";
import type { ReactNode } from "react";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";

export const touch = "max-lg:min-h-11";
export const field =
  "min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 lg:min-h-9";
export const stack = "grid min-w-0 gap-2 text-sm";
export const actions = "flex flex-wrap items-center gap-2";
export function ReviewSheet({
  title,
  description,
  close,
  children,
}: {
  title: string;
  description: string;
  close: () => void;
  children: ReactNode;
}) {
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetContent
        side="right"
        className="flex w-full max-w-full flex-col gap-4 overflow-y-auto overscroll-contain px-4 pt-5 pb-[max(1rem,env(safe-area-inset-bottom))] sm:w-[30rem] sm:px-6"
      >
        <div className="grid gap-1 pr-8">
          <SheetTitle>{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </div>
        {children}
      </SheetContent>
    </Sheet>
  );
}
