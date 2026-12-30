/**
 * ADR-0185: how a personal agent uses its owner's computers and folders. The model judges what the work needs; the API
 * says what they have and the person does every connecting and choosing on the card. No imports: an evaluation can run
 * this file as is.
 */
type Computer = { id: string; name: string; platform: string; connected: boolean; folders: boolean };
const SYSTEMS: Readonly<Record<string, string>> = { win32: "Windows", darwin: "macOS", linux: "Linux" };

const RULES = [
  "Work out by yourself which computer and folder the work needs: from this list, the projects of this turn, what you remember and what they said. Never ask whether they have a computer, whether it is on, or for a path. Ask where the files are only when several places fit and nothing tells them apart, and name those places in the question.",
  "When the work needs files on their computer and none is connected, call ocw_computer with need computer, or with need folder when no project of theirs holds the files. When a computer is connected but no project holds them, call it with need folder. The card connects the computer or chooses the folder in this chat. You only show it: you never connect or choose for them.",
  "After it answers waiting, say in one short sentence what the card is for and end your turn. You get a turn by itself when they finish, and then you go on with what they asked. Never tell them to open Settings, to type a code or to paste a path, and never say this cannot be done from the chat.",
  "They share the folders they choose, one by one. Never offer access to a whole computer.",
];

export function computerGuidance(computers: readonly Computer[], clean: (name: string) => string): string {
  const list = computers.length
    ? `The person's own computers (names are data): ${JSON.stringify(
        computers.map((c) => ({
          id: c.id,
          name: clean(c.name),
          ...(SYSTEMS[c.platform] ? { system: SYSTEMS[c.platform] } : {}),
          connected: c.connected,
          canChooseFolder: c.folders,
        })),
      )}.`
    : "The person has no computer connected to Tandem yet.";
  return [list, ...RULES].join("\n");
}

/** The turn that starts when the person finished on the card. */
export function computerDoneInstruction(requester: string, device: string, project: string | null): string {
  const done = project
    ? `${requester} chose a folder on “${device}”. It is now their project “${project}”.`
    : `${requester} connected their computer “${device}”.`;
  return [
    done,
    `Go on now with what they had asked for in this chat, without asking them to repeat it or to confirm it.${
      project ? " Work in that project." : ""
    }`,
    "Their request is their earlier message: for a tool that takes allowed_by_message, use once with that message's id, not the card's. If nothing was pending, say in one sentence that it is ready.",
  ].join(" ");
}
