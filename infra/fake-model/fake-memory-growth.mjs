/** Deterministic data for the loopback model. Markers in user messages never select a purpose. */
export function growthPurpose(instructions) {
  const first = instructions[0]?.split("\n")[0];
  if (first === "OCW_START_CHECK_V1") return "start_check";
  if (first === "OCW_PULSE_FIRST_READ_V1") return "pulse_first_read";
  if (first === "OCW_PULSE_SECOND_LOOK_V1") return "pulse_second_look";
  return /^OCW_MEMORY_GROWTH_V1\/(private|shared|style|completion|baseline|candidate)$/u.exec(first)?.[1];
}

/**
 * ADR-0181: `[[check:<answer>]]` in the person's newest message is the answer; the same text anywhere else is ignored,
 * so a test proves which part of the request decides. Without one nothing is clear.
 */
async function startCheckReply(data, res) {
  const said = /\[\[check:([a-z,]+)\]\]/u.exec(data.person?.at(-1)?.text ?? "")?.[1] ?? "request";
  if (said === "lateclear") await new Promise((resolve) => setTimeout(resolve, 1500));
  if (said === "clear" || said === "lateclear") return '{"verdict":"clear","missing":[]}';
  if (said === "fenced") return '```json\n{"verdict":"clear","missing":[]}\n```';
  if (said === "chatty") return 'Sure! {"verdict":"clear","missing":[]}';
  if (said === "contradiction") return '{"verdict":"clear","missing":["project"]}';
  if (said === "extra") return '{"verdict":"clear","missing":[],"note":"ok"}';
  if (said === "oversize") return " ".repeat(5000) + '{"verdict":"clear","missing":[]}';
  if (said === "garbage") return "yes";
  if (said === "broken") {
    res?.destroy();
    return "";
  }
  if (said === "hang") {
    await new Promise((resolve) => res.once("close", resolve));
    return "";
  }
  return JSON.stringify({ verdict: "unclear", missing: said.split(",") });
}

/** ADR-0198: `[[pulse:<answer>]]` in an item's text or in the message is the answer. Without one: `later`, `send`. */
function pulseReply(purpose, data) {
  const first = purpose === "pulse_first_read";
  const text = first ? data.items.map((i) => i.text).join("\n") : data.message;
  const said = /\[\[pulse:([a-z]+)\]\]/u.exec(text)?.[1];
  if (said === "garbage") return "yes";
  return JSON.stringify({ verdict: said ?? (first ? "later" : "send") });
}

export async function fakeGrowthReply(purpose, text, res) {
  if (!purpose) return null;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return "invalid";
  }
  if (purpose === "start_check") return startCheckReply(data, res);
  if (purpose.startsWith("pulse_")) return pulseReply(purpose, data);
  if (text.includes("[[growth:interrupted]]")) {
    res.destroy();
    return "";
  }
  if (text.includes("[[growth:delay]]")) await new Promise((resolve) => setTimeout(resolve, 350));
  if (text.includes("[[growth:malformed]]")) return "{";
  if (text.includes("[[growth:oversize]]")) return "x".repeat(25000);
  if (purpose === "baseline" || purpose === "candidate") {
    return JSON.stringify({
      answers: data.examples.map(({ id, prompt }) => ({
        id: text.includes("[[growth:mismatch]]") ? "unknown" : id,
        answer:
          purpose === "candidate"
            ? "Done. Next step: review the dates."
            : /retain|weekly status/iu.test(prompt)
              ? "Status: pending."
              : "Pending.",
      })),
    });
  }
  const sources = data.sources ?? [];
  const ids = sources.map((s) => s.id);
  if (purpose === "style")
    return JSON.stringify({
      howToTalkToYou: "Lead with a brief summary. Use short sentences and plain language.",
      sources: ids,
    });
  const result = {};
  if (data.memory) {
    if (purpose === "private") result.journal = "Reviewed the latest project updates and saved a preference.";
    const target = data.targets?.[0];
    result.operations =
      target && ids.length
        ? [
            {
              op: "add",
              target: target.id,
              sources: [ids[0]],
              text:
                purpose === "shared"
                  ? "Start team updates with a short summary."
                  : "Lead with the next step in a project update.",
            },
          ]
        : [];
    if (text.includes("[[growth:edit]]") && target?.entries?.length >= 2) {
      result.operations.push(
        { op: "correct", entry: target.entries[0].id, sources: [ids[0]], text: "Meet on Thursday." },
        { op: "retire", entry: target.entries[1].id, sources: [ids[0]] },
      );
    }
    if (text.includes("[[growth:unknown]]") && result.operations[0]) result.operations[0].target = "t999";
    if (text.includes("[[growth:invalid-secret]]") && result.operations[0])
      result.operations[0].text = "-----BEGIN PRIVATE KEY-----";
  }
  if (data.patterns) {
    result.patterns = [];
    for (const [action, pattern, match] of [
      ["skill", "short briefing", /briefing/iu],
      ["automation", "weekly reminder", /weekly reminder/iu],
    ]) {
      const observations = sources.filter((s) => match.test(s.text)).map((s) => s.id);
      if (!observations.length) continue;
      result.patterns.push({ action, pattern, sources: observations });
      result.suggestion = {
        action,
        pattern,
        draft:
          action === "skill"
            ? {
                name: "project-briefing",
                title: "Project briefing",
                description: "Prepare a concise briefing for a project.",
                body: "Start with the outcome. Summarize next steps and name the deadline.",
              }
            : {
                name: "Weekly reminder",
                instructions: "Remind me to share the weekly project update.",
                schedule: { cron: "0 9 * * 1", timeZone: "UTC" },
                target: { kind: "dm" },
              },
      };
      break;
    }
  }
  const skill = data.skills?.[0];
  if (skill)
    result.suggestion = {
      action: "improvement",
      skill: skill.id,
      sources: skill.sources,
      body: "Lead with Done. Give the next step and review the dates.",
      changelog: "Start with the outcome and the next step.",
    };
  return JSON.stringify(result);
}

/** Only these prearranged synthetic phrases have handles. The loopback runner can
 * inspect the handles and hold an in-flight request without copying user data. */
const fixtures = {
  n1: "Lead each update with one sentence.",
  n2: "Put the due date on the last line.",
  n3: "This pasted example is for reference only.",
  n4: "Here is the agent's proposed outline.",
  n5: "Write the team summary in a single paragraph.",
  n6: "Use the earlier deadline.",
  n7: "Carry over my private note.",
  w1: "List the outcome before the next action.",
  w2: "Include the next step in the team report.",
  w3: "Personal example for release notes.",
};

export function createGrowthProbe() {
  const trace = [];
  const gates = new Set();
  const release = () => {
    for (const open of gates) open();
  };
  return {
    trace,
    release,
    async observe(purpose, text) {
      if (!purpose) return;
      const signals = Object.entries(fixtures)
        .filter(([, marker]) => text.includes(marker))
        .map(([id]) => id);
      const item = { purpose, signals, held: text.includes("[[growth:hold]]") };
      if (trace.length >= 100) trace.shift();
      trace.push(item);
      if (!item.held) return;
      await new Promise((resolve) => {
        const open = () => {
          clearTimeout(timeout);
          gates.delete(open);
          item.held = false;
          resolve();
        };
        const timeout = setTimeout(open, 20000);
        gates.add(open);
      });
    },
  };
}
