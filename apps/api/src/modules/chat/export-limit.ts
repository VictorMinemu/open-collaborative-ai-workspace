import { HttpError } from "../../lib/errors";

/** Keep memory bounded even when clients hold many concurrent requests to a large conversation. */
export function exportLimit(slots: number) {
  let active = 0;
  return async <T>(job: () => Promise<T>) => {
    if (active >= slots)
      throw new HttpError(429, "export_busy", "Another export is in progress. Try again shortly.");
    active++;
    try {
      return await job();
    } finally {
      active--;
    }
  };
}
