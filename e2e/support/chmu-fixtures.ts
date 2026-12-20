import { runProbes } from "../../scripts/chmu-probes";

export function createCanaries() {
  return runProbes();
}
export function assertLocalOrigins(web: string, api: string) {
  if (web === api || ![web, api].every((url) => /^http:\/\/127\.0\.0\.1:69\d\d$/.test(url)))
    throw new Error("Expected separate loopback fixtures");
}
export async function chmuFixtures() {
  assertLocalOrigins(process.env.OCW_E2E_BASE_URL ?? "", process.env.OCW_E2E_API_URL ?? "");
  const [{ ADMIN }, { apiAs, ensureMember, SAM }, { ALEX }] = await Promise.all([
    import("../tests/env"),
    import("./actors"),
    import("./chat"),
  ]);
  const lead = { name: "Riley", email: "lead-chmu@ocw.test", password: "synthetic-lead-for-e2e" };
  const owner = await apiAs(ADMIN);
  const peerId = await ensureMember(owner, SAM, "developer");
  const revokedId = await ensureMember(owner, ALEX, "developer");
  const leadId = await ensureMember(owner, lead, "lead");
  const peer = await apiAs(SAM),
    revoked = await apiAs(ALEX),
    supervisor = await apiAs(lead);
  return {
    owner,
    peer,
    revoked,
    supervisor,
    peerId,
    revokedId,
    leadId,
    marks: createCanaries(),
    async agents() {
      const { freshPersonalAgent } = await import("./agent-section");
      return [await freshPersonalAgent(SAM, peerId), await freshPersonalAgent(lead, leadId)];
    },
    close: () => Promise.all([owner, peer, revoked, supervisor].map((c) => c.dispose())),
  };
}
