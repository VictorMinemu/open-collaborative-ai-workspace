import { z } from "zod";

/**
 * ADR-0185: `ocw_computer`, the person's own computers and folders from their private chat. A mirror of the contracts'
 * `computers.ts` (parity: computer-tool.test.ts); the plugin does not import `@ocw/contracts`. Names, states and ids
 * only: never a path, a folder reference or a pairing code.
 */
export const COMPUTERS_PER_TURN = 10;
const uuid = z.uuid();
const name = z.string().min(1).max(120);

export const TurnComputer = z.object({
  id: uuid,
  name,
  platform: z.string().max(32),
  connected: z.boolean(),
  folders: z.boolean(),
});
export type TurnComputer = z.infer<typeof TurnComputer>;

/** What the model may choose. The person, the chat and the card's words are the API's. */
export const computerInput = z.strictObject({
  need: z
    .enum(["computer", "folder"])
    .describe("computer: any computer of theirs, connected. folder: one more folder they choose on it."),
  deviceId: uuid
    .optional()
    .describe("Only when they named one of their computers: its id from this turn. Omit it otherwise."),
});
export type ComputerInput = z.infer<typeof computerInput>;

export const COMPUTER_REFUSALS = [
  "not_in_turn",
  "not_owner_turn",
  "not_allowed",
  "device_not_found",
  "pair_not_allowed",
  "cap_reached",
  "tainted",
] as const;

export const ComputerResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("waiting"),
    step: z.enum(["connect", "folder", "adding"]),
    messageId: uuid,
  }),
  z.object({
    status: z.literal("connected"),
    computers: z.array(TurnComputer).min(1).max(COMPUTERS_PER_TURN),
  }),
  z.object({ status: z.literal("refused"), code: z.enum(COMPUTER_REFUSALS) }),
]);
export type ComputerResult = z.infer<typeof ComputerResult>;

/** `cardAction.computer`: what the person did on the card. */
export const CardActionComputer = z.object({
  deviceId: uuid,
  deviceName: name,
  project: z.object({ id: uuid, name: z.string().min(1).max(200) }).nullable(),
});
export type CardActionComputer = z.infer<typeof CardActionComputer>;
