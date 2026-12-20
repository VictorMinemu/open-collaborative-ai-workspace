/** A permanent delivery refusal. Keep the reason free of command payload data. */
export class CommandUndeliverableError extends Error {
  constructor(
    readonly reason: string,
    message = reason,
  ) {
    super(message);
  }
}
