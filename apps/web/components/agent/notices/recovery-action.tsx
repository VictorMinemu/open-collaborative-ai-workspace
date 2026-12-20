"use client";
import { NoticeRecovery } from "@ocw/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { currentBackgroundViewer, useBackgroundViewer } from "@/lib/background-viewer";
import { redactRecovery } from "@/lib/notice-queries";
import { openRecovery, recoveryGuidance, recoveryLabel } from "@/lib/notice-recovery";

export function RecoveryAction({ id, recovery }: { id: string; recovery: NoticeRecovery }) {
  const router = useRouter(),
    qc = useQueryClient(),
    viewer = useBackgroundViewer();
  const [checking, setChecking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  async function activate() {
    if (checking || !viewer) return;
    setChecking(true);
    await openRecovery({
      shown: recovery,
      read: () => api.get(`/api/v1/notices/${encodeURIComponent(id)}/recovery`, { schema: NoticeRecovery }),
      current: () => !!button.current && currentBackgroundViewer(qc) === viewer,
      go: (href) => router.push(href),
      hide: () => {
        const row = button.current?.closest("article");
        redactRecovery(qc, id, viewer);
        requestAnimationFrame(() => row?.querySelector<HTMLElement>("[data-notice-focus]")?.focus());
      },
    });
    setChecking(false);
  }
  return (
    <div className="relative z-10 grid min-w-0 justify-items-start gap-1">
      <p className="text-[13px] text-muted-foreground leading-5">{recoveryGuidance(recovery)}</p>
      <Button
        ref={button}
        variant="outline"
        size="sm"
        className="h-auto min-h-11 max-w-full whitespace-normal break-words py-1 lg:min-h-8"
        onClick={() => void activate()}
        aria-busy={checking}
        disabled={checking}
      >
        {checking ? "Checking access…" : recoveryLabel(recovery)}
      </Button>
    </div>
  );
}
