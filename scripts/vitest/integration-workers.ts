/** How many integration test files run at once (OCW_INTEGRATION_WORKERS, default 4; 1 restores the serial order). */
export function integrationWorkers(): number {
  const raw = process.env.OCW_INTEGRATION_WORKERS;
  if (raw === undefined || raw === "") return 4;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > 16)
    throw new Error("OCW_INTEGRATION_WORKERS must be an integer from 1 to 16");
  return n;
}
