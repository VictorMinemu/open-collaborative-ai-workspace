import type { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import type { BackgroundDeps } from "./access";
import { tickHumanPulse } from "./human-pulse";

/** ADR-0198: Sam's Nova, ready and past its interview, in a company that turned Pulse on. Monday 09:00 UTC. */
export function humanPulse(f: ReturnType<typeof useBackground>) {
  const { s, core, personal, clock } = f.get();
  const deps: BackgroundDeps = { core, perms: createPermissionService(core) };
  const actor = { organizationId: s.orgA, userId: s.samId, agentId: personal };
  return {
    s,
    core,
    deps,
    actor,
    clock,
    async reset(at = "2027-01-04T09:00:00Z") {
      clock.set(at);
      for (const table of ["pulse_wakes", "pulse_people", "background_occurrences", "pulse_enrollments"])
        await s.su.query(`delete from app.${table}`);
      await s.su.query("delete from app.agent_onboarding where owner_user_id=$1", [s.samId]);
      await s.su.query("update app.agents set status='ready',deleted_at=null where id=$1", [personal]);
      await s.su.query(
        "insert into app.person_preferences(organization_id,user_id,time_zone) values ($1,$2,'UTC') on conflict (organization_id,user_id) do update set time_zone='UTC'",
        [s.orgA, s.samId],
      );
    },
    company: (on: boolean) =>
      ok(s.victor.request("PUT", "/api/v1/bot-policy", { pulseEnabled: on }) as Promise<Res>),
    tick: (spread = 0) => tickHumanPulse(deps, clock.now(), () => spread),
    async row(userId: string = s.samId) {
      const { rows } = await s.su.query("select * from app.pulse_people where user_id=$1", [userId]);
      return rows[0];
    },
    async wakes() {
      return (await s.su.query("select * from app.pulse_wakes where user_id=$1 order by id", [s.samId])).rows;
    },
    async secondAgent(name: string) {
      const { rows } = await s.su.query(
        `insert into app.agents(organization_id,owner_user_id,scope,name,username,instructions,model_provider,model_id,status)
         values ($1,$2,'personal',$3,$4,'test','mock','mock-1','ready') returning id`,
        [s.orgA, s.samId, name, name.toLowerCase()],
      );
      return rows[0].id as string;
    },
  };
}
