const MINUTE = 60_000;

/** "Elapsed 1 h 12 min" between `fromMs` and `toMs` (whole minutes, rounded down). */
export function taskElapsedText(fromMs: number, toMs: number): string {
  const minutes = Math.max(0, Math.floor((toMs - fromMs) / MINUTE));
  if (minutes < 1) return "Elapsed under a minute";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `Elapsed ${m} min`;
  return m === 0 ? `Elapsed ${h} h` : `Elapsed ${h} h ${m} min`;
}
