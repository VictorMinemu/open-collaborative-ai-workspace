import { randomUUID } from "node:crypto";
import { createTenantDb } from "@ocw/db";
import { startTestDatabase } from "@ocw/db/testing";
import pg from "pg";
import { expect, it } from "vitest";
import { createAuditService } from "../../audit";
import { decideFolder } from "../../local-folders";
import { createPermissionService } from "./service";

it("requires an active owner and exact bot even for admins, leads and a shared device, and intersects scoped denies", async () => {
  const t = await startTestDatabase(),
    db = createTenantDb(t.appUrl);
  const seed = new pg.Client({ connectionString: t.migratorUrl });
  const org = randomUUID(),
    other = randomUUID(),
    owner = randomUUID(),
    device = randomUUID(),
    team = randomUUID(),
    agent = randomUUID(),
    folder = randomUUID();
  try {
    await seed.connect();
    for (const id of [org, other])
      await seed.query("insert into auth.organization(id,name,slug) values($1,'Test',$2)", [id, "org-" + id]);
    const people = [owner, randomUUID(), randomUUID(), randomUUID()];
    for (const [i, id] of people.entries()) {
      await seed.query("insert into auth.user(id,name,email) values ($1,'Member',$2)", [
        id,
        id + "@example.test",
      ]);
      await seed.query(
        "insert into app.org_members(organization_id,user_id,display_name,role) values($1,$2,'Member',$3)",
        [org, id, ["developer", "admin", "lead", "standard"][i]],
      );
    }
    await seed.query(
      "insert into app.org_units(id,organization_id,kind,name,path) values($1,$2,'department','Test',array[$1]::uuid[])",
      [team, org],
    );
    await seed.query("insert into app.unit_memberships(organization_id,user_id,unit_id) values($1,$2,$3)", [
      org,
      owner,
      team,
    ]);
    await seed.query(
      "insert into app.devices(id,organization_id,owner_user_id,host_kind,platform,name,token_hash,shared) values($1,$2,$3,'desktop','linux','Test','synthetic',true)",
      [device, org, owner],
    );
    await seed.query(
      "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,status) values($1,$2,'Shared','shared','x','mock','test','ready')",
      [agent, org],
    );
    await seed.query(
      "insert into app.local_folders(id,organization_id,owner_user_id,device_id,alias,nonce) values($1,$2,$3,$4,'Sample',uuidv7())",
      [folder, org, owner, device],
    );
    await seed.query(
      "insert into app.local_folder_grants(organization_id,owner_user_id,folder_id,origin_device_id,agent_id,rights) values($1,$2,$3,$4,$5,array['list','read'])",
      [org, owner, folder, device, agent],
    );
    const permissions = createPermissionService({ db, audit: createAuditService() });
    const decide = (person: string, organizationId = org, op: "read" | "write" = "read") =>
      db.withTenant({ organizationId, userId: person }, (tx) =>
        decideFolder(tx, permissions, {
          action: "use",
          ownerId: person,
          agentId: agent,
          deviceId: device,
          folderId: folder,
          revision: 1,
          right: op,
        }),
      );
    expect(await decide(owner)).toBe(true);
    expect(await decide(owner, org, "write")).toBe(false);
    expect(await decide(owner, other)).toBe(false);
    for (const person of people.slice(1)) expect(await decide(person)).toBe(false);
    await seed.query(
      "insert into app.permission_rules(organization_id,scope_unit_id,subject_kind,permission,effect) values($1,$2,'everyone','local_folder.use','deny')",
      [org, team],
    );
    expect(await decide(owner)).toBe(false);
    await seed.query("delete from app.permission_rules where organization_id=$1", [org]);
    await seed.query("update app.agents set deleted_at=now() where id=$1", [agent]);
    expect(await decide(owner)).toBe(false);
    await seed.query("update app.agents set deleted_at=null where id=$1", [agent]);
    await seed.query("update app.org_members set deactivated_at=now() where user_id=$1", [owner]);
    expect(await decide(owner)).toBe(false);
  } finally {
    await db.close();
    await seed.end();
    await t.stop();
  }
}, 180_000);
