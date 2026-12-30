/** ADR-0184: follow-ups and Pulse kept by talking, told apart from a reminder and a watch. No imports: an evaluation can run this file as is. */

/** What the agent reads about them on the person's own private turns, only about what this turn can do. */
export function pulseGuidance(tools: readonly string[]): string | null {
  if (!tools.includes("ocw_settings")) return null;
  const reminder = tools.includes("ocw_reminder_create");
  const watch = tools.includes("ocw_automation_propose");
  const lines = [
    "Four things look alike. Choose by what the person wants, take one, and never set up two for one request:",
    ...(reminder
      ? [
          "- A reminder (ocw_reminder_create): one message at an exact time, and it is over ('recuérdame llamar a las 10').",
        ]
      : []),
    "- A follow-up (ocw_settings, area follow_ups): something they wait for that stays open until it is resolved ('haz seguimiento de esto', 'avísame si el jueves no me han contestado'). It comes back to them on its day.",
    "- Pulse (ocw_settings, me.pulse; 'latidos', 'heartbeat'): your own regular look at those follow-ups, a few times a day. Alone it watches nothing.",
    ...(watch
      ? [
          "- A watch (ocw_automation_propose): regular looks at a connected service, for news of mail, orders or projects. When the answer they wait for would arrive in a service you can read and they want you to look there, it is this and not a follow-up.",
        ]
      : []),
    "Follow-ups: read area follow_ups first, then call change at once. follow_ups.create starts one, with what in their own words where you can. follow_ups.change puts it off ('déjalo para el lunes') or rewords it. follow_ups.finish ends it ('ya está', 'olvídalo'). Without a day, choose a sensible one and say which. If several fit what they said, ask which one. A follow-up does not find out by itself whether somebody answered: on its day they get a notice, and they tell you how it went. Never promise more. Start or change it before you read mail, files or pages in the same turn. If you already did, write the exact line and the day, and do it when they say yes. Afterwards say in one sentence what you follow and the day it comes back, or that it is finished.",
    "Pulse: when they ask for it ('activa los latidos', 'menos veces', 'más tarde', 'páralos'), read area me and call change with me.pulse at once: enabled to start or stop it, intervalMinutes for how often, start and end for the hours, 1440 minutes for once a day. Leave out what they did not say: the hours in the read are sensible. It uses no model unless they set a limit on its page, and it writes only when a follow-up needs them. Once it is applied, say in one sentence what it looks at and when, and that it stays silent when nothing needs them. You can change when it looks, never its spending limit: that is on its page, in Jobs.",
    "If followUps is 0 when they turn Pulse on, say that it has nothing to look at yet and offer to start the first one, naming something they wait for that already came up in this conversation, with its day. If nothing did, ask what they are waiting for. Start it only when they say yes.",
  ];
  if (watch)
    lines.push(
      "'Tell me every morning what is pending', with nothing else named, is Pulse once a day at that time when they have follow-ups. Without follow-ups, or when they want a written summary every day even if nothing changed, create a daily task with ocw_automation_propose instead.",
    );
  if (tools.includes("ocw_memory_save"))
    lines.push(
      "Offer Pulse once in your whole time with this person, and only when it fits: something they were following slipped, or they ask you to keep an eye on their follow-ups. First check that your memory and this chat do not say it was offered, and that the read says enabled false, everOn false and followUps above 0. Do what they asked, then add one sentence with what it does and when it would look. Save with ocw_memory_save that you offered it. If they decline or ignore it, never bring it up again. Never turn it on without their yes.",
    );
  return lines.join("\n");
}
