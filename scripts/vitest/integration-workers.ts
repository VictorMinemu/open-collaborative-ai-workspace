import { availableParallelism } from "node:os";

/**
 * How many integration test files run at once: half the machine's cores, from 4 to 8 (each one also keeps PostgreSQL
 * busy, and past 8 a Docker VM of 8 CPUs gets slower, not faster). OCW_INTEGRATION_WORKERS sets it; 1 restores the
 * serial order.
 */
export function integrationWorkers(cores = availableParallelism()): number {
  const raw = process.env.OCW_INTEGRATION_WORKERS;
  if (raw === undefined || raw === "") return Math.min(8, Math.max(4, Math.floor(cores / 2)));
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > 16)
    throw new Error("OCW_INTEGRATION_WORKERS must be an integer from 1 to 16");
  return n;
}
