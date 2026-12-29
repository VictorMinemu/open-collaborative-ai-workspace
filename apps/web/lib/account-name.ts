/** An account as its person tells it apart: its name, and its address when that says more (ADR-0166). */
export const accountName = (account: { name: string; address?: string | undefined }) =>
  account.address ? `${account.name} (${account.address})` : account.name;
