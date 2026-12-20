"use client";
import {
  PrivateMailboxChoices,
  type PrivateMailIntent,
  type PrivateSignInChoice,
  type PrivateSignInCommand,
  PrivateSignInHeld,
  type PrivateSignInLink,
  PrivateSignInOptions,
  PrivateSignInOutcome,
} from "@ocw/contracts";
import { privateRequest } from "./private-actions";

const root = "/api/v1/browser/sign-ins/operations";
export type PrivateService = Extract<PrivateSignInOptions, { status: "available" }>;
export function serviceChoices(options: PrivateSignInOptions, agent: string, host: string) {
  if (options.status !== "available" || options.agentId !== agent || options.origin !== `https://${host}`)
    return null;
  return { ...options, profiles: options.profiles.filter((p) => Date.parse(p.expiresAt) > Date.now()) };
}
export const secureSignIn = {
  options: (body: PrivateSignInLink, signal: AbortSignal) =>
    privateRequest(`${root}/options`, PrivateSignInOptions, { body, signal }),
  hold: (body: PrivateSignInChoice, signal: AbortSignal) =>
    privateRequest(`${root}/hold`, PrivateSignInHeld, { body, signal }),
  keep: (body: PrivateSignInCommand, signal: AbortSignal) =>
    privateRequest(`${root}/keep`, PrivateSignInHeld, { body, signal }),
  use: (body: PrivateSignInCommand, proof: string, signal: AbortSignal) =>
    privateRequest(`${root}/continue`, PrivateSignInOutcome, { body, proof, signal }),
  factor: (operation: PrivateSignInCommand, answer: string, proof: string, signal: AbortSignal) =>
    privateRequest(`${root}/factor`, PrivateSignInOutcome, { body: { operation, answer }, proof, signal }),
  mailboxes: (body: PrivateSignInCommand, signal: AbortSignal) =>
    privateRequest(`${root}/mailboxes`, PrivateMailboxChoices, { body, signal }),
  mail: (body: PrivateMailIntent, proof: string, signal: AbortSignal) =>
    privateRequest(`${root}/mail`, PrivateSignInOutcome, { body, proof, signal }),
  verifyMail: (body: PrivateMailIntent, signal: AbortSignal) =>
    privateRequest(`${root}/verify-mail`, PrivateSignInOutcome, { body, signal }),
  finish: (body: PrivateSignInCommand, signal: AbortSignal) =>
    privateRequest(`${root}/return`, PrivateSignInOutcome, { body, signal }),
  cancel: ({ contextId, messageId, leaseId, generation }: PrivateSignInCommand) =>
    privateRequest(`${root}/cancel`, PrivateSignInOutcome, {
      body: { contextId, messageId, leaseId, generation },
    }),
};
