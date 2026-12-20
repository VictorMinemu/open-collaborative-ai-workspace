import { CornerDownRight } from "lucide-react";

export function SteeredMark({ body }: { body: string }) {
  return (
    <div
      className="flex min-w-0 items-center gap-1 text-[12px] text-muted-foreground"
      data-testid="steered-mark"
    >
      <CornerDownRight className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">Read your added message: «{Array.from(body).slice(0, 60).join("")}»</span>
    </div>
  );
}
