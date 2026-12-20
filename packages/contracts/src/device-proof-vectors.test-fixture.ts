import type { DeviceEnrollmentChallenge, DeviceProofChallenge } from "./device-pairing";

// RFC 8032 §7.1, test 1. These published test values must never be used for actual enrollment.
export const rfc8032 = {
  messageHex: "",
  seedHex: "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
  publicKey: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
  signatureHex:
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
} as const;

export const enrollment = {
  version: 1,
  algorithm: "Ed25519",
  purpose: "new",
  origin: "https://workspace.example",
  audience: "ocw-device",
  organizationId: "1890f0a0-0000-4000-8000-000000000001",
  ownerUserId: "1890f0a0-0000-4000-8000-000000000002",
  clientId: "ocw-runtime",
  enrollmentId: "1890f0a0-0000-4000-8000-000000000003",
  generation: 1,
  challengeId: "1890f0a0-0000-4000-8000-000000000004",
  nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAE",
  expiresAt: 2000000000000,
  approvalId: "1890f0a0-0000-4000-8000-000000000005",
  fingerprint: "21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9",
} as const satisfies DeviceEnrollmentChallenge;

export const nowMs = enrollment.expiresAt - 1;

// Calculated independently with a binary length prefix on each field in the specified order.
export const enrollmentDigest = "49d682d5d076624b1cdbe4bcec3bbd274ebabb0e15598a5a3174500d89592701";
export const signatureDigest = "8a34d2fe4a9faaba0d97a61df49a1a05b934df5864f19395c23935b67b62aac6";

// RFC 8032 §7.1, test 2, stands in for a device's previous key.
export const previous = {
  messageHex: "72",
  seedHex: "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
  publicKey: "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw",
  signatureHex:
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  fingerprint: "39f713d0a644253f04529421b9f51b9b08979d08295959c4f3990ee617f5139f",
} as const;

export const socketJwt = "example.jwt.fixture";
export const binding = { origin: enrollment.origin, clientId: enrollment.clientId };

// Deliberately reuse IDs and nonce across purposes to isolate the purpose and suffix.
const { approvalId, enrollmentId, purpose: _purpose, ...common } = enrollment;
const active = { ...common, deviceId: enrollmentId };
const change = { ...active, oldFingerprint: previous.fingerprint, nextGeneration: 2 };
export const vectors = {
  new: enrollment,
  upgrade: { ...active, purpose: "upgrade", approvalId },
  replace_lost_key: { ...change, purpose: "replace_lost_key", approvalId },
  recovery: { ...active, purpose: "recovery", approvalId },
  exchange: { ...active, purpose: "exchange" },
  socket: {
    ...active,
    purpose: "socket",
    connectionId: "1890f0a0-0000-4000-8000-000000000006",
    protocolVersion: 1,
    jwtDigest: "76644eb1a950f7fc9e660caeeb29b7141e812eba594044373034215324173f9d",
  },
  rotation: { ...change, purpose: "rotation" },
} as const satisfies {
  [P in DeviceProofChallenge["purpose"]]: Extract<DeviceProofChallenge, { purpose: P }>;
};
