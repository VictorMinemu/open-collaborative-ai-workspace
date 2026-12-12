import { sql } from "drizzle-orm";
import type { JobData } from "../../lib/jobs";
import type { SkillsCtx } from "./index";
import { SkillJobNotImplementedError } from "./jobs";
import { offerSkillTo, sharerName } from "./share";

/**
 * `skill_offer.fanout` [07.27-12] (D-18, D-36): one `skill.offered` notice per current member a team share reaches
 * (people shared with directly get theirs in the share's own transaction). Ids only.
 *
 * The job runs without a user, where the personal-skill policies hide the share and its skill, so it first asks
 * `app.skill_share_actor` (SECURITY DEFINER, ids only) who owns the shared skill, then acts in the owner's own tenant
 * transaction (the person who always reads it; no RLS bypass, no personal-owner override). The members are those the
 * grant reaches as `app.skill_access` reaches them (a team's subtree through non-project memberships, a project's direct
 * members), active, other than the owner, who still read the skill and hold no offer yet: a repeated job, a person also
 * shared with directly and a Rejected offer are all left as they are; each notice carries the same dedupe key as a person
 * grant's (`skill.offered:<skillId>`), so nobody gets a second one for a skill. A share that is gone does nothing.
 */
export async function handleSkillOfferFanout(
  ctx: SkillsCtx,
  data: JobData<"skill_offer.fanout">,
): Promise<void> {
  const { core } = ctx;
  const owner = await core.db.withTenant(
    { organizationId: data.organizationId, userId: null },
    async (tx) => {
      const res = await tx.execute(sql`select app.skill_share_actor(${data.shareId}::uuid) as owner`);
      return (res.rows[0] as { owner: string | null } | undefined)?.owner ?? null;
    },
  );
  if (!owner) return;

  await core.db.withTenant({ organizationId: data.organizationId, userId: owner }, async (tx) => {
    const res = await tx.execute(sql`
      select sh.id, sh.skill_id, sh.grantee_unit_id, sh.shared_by, s.title, s.description, s.state
        from app.skill_shares sh
        join app.skills s on s.id = sh.skill_id
       where sh.id = ${data.shareId}::uuid`);
    const share = res.rows[0] as
      | {
          id: string;
          skill_id: string;
          grantee_unit_id: string | null;
          shared_by: string;
          title: string;
          description: string;
          state: string;
        }
      | undefined;
    if (!share?.grantee_unit_id || share.state !== "active") return;

    const members = await tx.execute(sql`
      select distinct um.user_id
        from app.unit_memberships um
        join app.org_units ou on ou.id = um.unit_id
        join app.org_members m on m.user_id = um.user_id and m.deactivated_at is null
       where ((ou.kind <> 'project' and ${share.grantee_unit_id}::uuid = any (ou.path))
              or (ou.kind = 'project' and um.unit_id = ${share.grantee_unit_id}::uuid))
         and um.user_id <> ${owner}::uuid
         and app.skill_access(${share.skill_id}::uuid, um.user_id) is not null
         and not exists (select 1 from app.skill_share_offers o
                          where o.skill_id = ${share.skill_id}::uuid and o.user_id = um.user_id)
       order by um.user_id`);
    const recipients = (members.rows as { user_id: string }[]).map((r) => r.user_id);
    if (recipients.length === 0) return;
    const offeredByName = await sharerName(tx, share.shared_by);
    for (const userId of recipients) {
      await offerSkillTo(tx, core, {
        skillId: share.skill_id,
        userId,
        shareId: share.id,
        offeredBy: share.shared_by,
        title: share.title,
        description: share.description,
        offeredByName,
      });
    }
  });
}

/**
 * `skill_required.fanout` [07.27-12] (D-19, D-36): one digestible `skill.required` notice per member a new mandatory
 * rule covers. Ids only. Filled by Task 2 of 07.27-12.
 */
export async function handleSkillRequiredFanout(
  _ctx: SkillsCtx,
  _data: JobData<"skill_required.fanout">,
): Promise<void> {
  throw new SkillJobNotImplementedError("skill_required.fanout");
}
