import type { PulseReport } from "@ocw/contracts";
import type { useBackground } from "../../testing-background";
import { type Json, ok, type Res } from "../../testing-sandbox";
import type { PulseCheckRequest, PulseVerdict } from "../ai-chat";
import { createInboxService } from "../approvals-inbox";
import { createConversationAccess } from "../chat";
import { createPermissionService } from "../organization";
import type { BackgroundDeps } from "./access";
import { tickHumanPulse } from "./human-pulse";
import { lookPulse } from "./pulse-look";
import { pulseTalk } from "./pulse-own";
import { pulsePort } from "./pulse-wakes";

/** What a small model was asked, and what it answers: null = nobody could be asked. */
const judge = {
  asked: [] as PulseCheckRequest[],
  first_read: "later" as PulseVerdict | null,
  second_look: "send" as PulseVerdict | null,
  /** Runs while it thinks. */
  meanwhile: async () => {},
};

/** ADR-0198: Sam's Nova, ready and past its interview, in a company that turned Pulse on. Monday 09:00 UTC. */
export function humanPulse(f: ReturnType<typeof useBackground>) {
  const { s, core, personal, clock } = f.get();
  const { built } = s.stack;
  const deps: BackgroundDeps = {
    core,
    perms: createPermissionService(core),
    memory: built.memory,
    inbox: createInboxService({
      approvals: built.approvals,
      access: createConversationAccess(core),
      advancedConnections: () => null,
      questions: () => core.chatAgent.questionCards(),
    }),
    judgePulse: async (p) => {
      judge.asked.push(p);
      await judge.meanwhile();
      return judge[p.input.ask];
    },
  };
  const actor = { organizationId: s.orgA, userId: s.samId, agentId: personal };
  const rows = async (query: string, args: unknown[] = []) => (await s.su.query(query, args)).rows as Json[];
  const row = async (userId: string = s.samId) =>
    (await rows("select * from app.pulse_people where user_id=$1", [userId]))[0] as Json;
  const wakes = () =>
    rows("select * from app.pulse_wakes where user_id=$1 order by created_at,id", [s.samId]);
  const look = async () => lookPulse(deps, actor, (await row()).id, clock.now());
  return {
    s,
    core,
    deps,
    actor,
    clock,
    judge,
    rows,
    row,
    wakes,
    look,
    async reset(at = "2027-01-04T09:00:00Z") {
      clock.set(at);
      Object.assign(judge, {
        asked: [],
        first_read: "later",
        second_look: "send",
        meanwhile: async () => {},
      });
      // The cell's calls run on the test's clock too.
      core.pulse = { ...pulsePort(deps, () => clock.now()), ...pulseTalk(deps, () => clock.now()) };
      for (const table of [
        "pulse_told",
        "pulse_matters",
        "pulse_wakes",
        "pulse_people",
        "background_occurrences",
        "pulse_enrollments",
      ])
        await s.su.query(`delete from app.${table}`);
      await s.su.query("delete from app.agent_onboarding where owner_user_id=$1", [s.samId]);
      await s.su.query("update app.agents set status='ready',deleted_at=null where id=$1", [personal]);
      await s.su.query("update app.agent_turns set done_at=now() where done_at is null");
      // What another case left would be news here: a chat of Pulse with its answers, and requests with their words.
      await s.su.query("update app.agent_chats set tainted=false,open_key=null");
      await s.su.query("delete from app.coordination_cases");
      await s.su.query(
        "insert into app.person_preferences(organization_id,user_id,time_zone) values ($1,$2,'UTC') on conflict (organization_id,user_id) do update set time_zone='UTC'",
        [s.orgA, s.samId],
      );
    },
    company: (on: boolean) =>
      ok(s.victor.request("PUT", "/api/v1/bot-policy", { pulseEnabled: on }) as Promise<Res>),
    tick: (spread = 0) => tickHumanPulse(deps, clock.now(), () => spread),
    /** Signed up and past the introduction, with the next planned moment at one. */
    async introduced() {
      await s.su.query("update app.pulse_people set state='on',wake_at='2027-01-04T13:00Z',news_at=$1", [
        clock.now(),
      ]);
    },
    /** A look that must wake the agent: its wake and what the cell got. */
    async wake() {
      await look();
      const open = (await wakes()).at(-1) as Json;
      if (open?.state !== "running") throw new Error(`no wake is running: ${JSON.stringify(open)}`);
      const [event] = await rows(
        "select payload from app.stream_events where stream_id=$1 and payload->>'eventId'=$2",
        [`cell:${s.orgA}`, open.event_id],
      );
      return { id: open.id as string, ev: event?.payload as Json };
    },
    report: (ev: Json, body: Partial<PulseReport> = {}) =>
      ok(s.cell("/pulse-reports", { eventId: ev.eventId, agentId: ev.agent.id, ...body })),
    done: (ev: Json, outcome = "replied") =>
      ok(s.cell(`/turns/${ev.eventId}/done`, { agentId: ev.agent.id, outcome })),
    /** What the agent wrote in the chat of Pulse, after its standing card. */
    async said() {
      const { conversation_id, card_message_id } = await row();
      const list = await rows(
        "select body from app.messages where conversation_id=$1 and author_kind='agent' and id>$2 order by seq",
        [conversation_id, card_message_id],
      );
      return list.map((m) => m.body as string);
    },
    /** An automation of Sam's that stopped: the simplest thing that changes in Tandem. */
    async stopped(name: string, at = clock.now()) {
      const [made] = await rows(
        `insert into app.automations(organization_id,run_as_user_id,agent_id,created_by,name,instructions,trigger_kind,schedule_cron,time_zone,target_kind,status,updated_at,paused_at)
         values ($1,$2,$3,$2,$4,'Review','schedule','0 9 * * 1-5','UTC','dm','needs_attention',$5,$5) returning id`,
        [s.orgA, s.samId, personal, name, at],
      );
      const id = made?.id as string;
      return {
        id,
        key: `automations:${id}`,
        restart: () => rows("update app.automations set status='active' where id=$1", [id]),
      };
    },
    async secondAgent(name: string) {
      const [made] = await rows(
        `insert into app.agents(organization_id,owner_user_id,scope,name,username,instructions,model_provider,model_id,status)
         values ($1,$2,'personal',$3,$4,'test','mock','mock-1','ready') returning id`,
        [s.orgA, s.samId, name, name.toLowerCase()],
      );
      return made?.id as string;
    },
  };
}
