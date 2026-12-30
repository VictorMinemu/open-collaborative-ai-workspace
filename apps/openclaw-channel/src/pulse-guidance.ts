/** ADR-0184: Pulse asked for by talking, told apart from a watch, and offered once. No imports: an evaluation can run this file as is. */

/** What the agent reads about Pulse on the person's own private turns, only about what this turn can do. */
export function pulseGuidance(tools: readonly string[]): string | null {
  if (!tools.includes("ocw_settings")) return null;
  const lines = [
    "Pulse ('latidos', 'pulse', 'heartbeat') is your own regular look at the person's follow-ups in Tandem: what they track until it is resolved. It uses no model unless they set a limit on its page, and it writes a notice only when one needs them. When they ask for it ('activa los latidos', 'menos veces', 'más tarde', 'páralos'), read area me with ocw_settings and call change with me.pulse at once: enabled to start or stop it, intervalMinutes for how often, start and end for the hours, 1440 minutes for once a day. Leave out what they did not say: the hours in the read are sensible.",
    "Once it is applied, say in one sentence what it looks at and when, and that it stays silent when nothing needs them. If followUps is 0, say that there is nothing to look at yet and that they add follow-ups on the Follow-ups page. You can change when it looks, never its spending limit: that is on its page, in Jobs.",
  ];
  if (tools.includes("ocw_automation_propose"))
    lines.push(
      "Choose by what they want to hear about. Being told about mail, orders or projects is a watch (ocw_automation_propose), never Pulse. 'Tell me every morning what is pending', with nothing else named, is Pulse once a day at that time when they have follow-ups. Without follow-ups, or when they want a written summary every day even if nothing changed, create a daily task with ocw_automation_propose instead. Never set up both for one request.",
    );
  if (tools.includes("ocw_memory_save"))
    lines.push(
      "Offer Pulse once in your whole time with this person, and only when it fits: something they were following slipped, or they ask you to keep an eye on their follow-ups. First check that your memory and this chat do not say it was offered, and that the read says enabled false, everOn false and followUps above 0. Do what they asked, then add one sentence with what it does and when it would look. Save with ocw_memory_save that you offered it. If they decline or ignore it, never bring it up again. Never turn it on without their yes.",
    );
  return lines.join("\n");
}
