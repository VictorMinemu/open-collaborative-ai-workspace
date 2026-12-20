"use client";
import { useEffect, useState } from "react";

export function elapsedWords(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds >= 3600
    ? `${Math.floor(seconds / 3600)} h ${Math.floor(seconds / 60) % 60} min`
    : seconds >= 60
      ? `${Math.floor(seconds / 60)} min ${seconds % 60} s`
      : `${seconds} s`;
}
export function ElapsedTimer({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let id: number | undefined;
    function sync() {
      window.clearInterval(id);
      if (document.visibilityState === "hidden") return;
      setNow(Date.now());
      id = window.setInterval(() => setNow(Date.now()), 1000);
    }
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return (
    <span data-testid="agent-activity-timer" className="shrink-0 text-xs tabular-nums" aria-hidden>
      · {elapsedWords(now - startedAt)}
    </span>
  );
}
