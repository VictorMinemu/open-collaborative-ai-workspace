// Loaded only by the private test API process, before its configuration module.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { issuerPlan, serverEnvironment } from "../infra/keys-issuer/profile.mjs";

const { OCW_KEYS_RUN_DIR: dir, OCW_KEYS_BLOCK: block, OCW_KEYS_RUN_ID: id } = process.env;
if (
  !dir ||
  !id ||
  process.env.OCW_KEYS_PRIVATE !== "1" ||
  process.env.OCW_KEYS_ISSUER !== "verify" ||
  process.env.NODE_ENV === "production" ||
  process.env.OCW_E2E_ENV_FILE !== join(dir, ".env") ||
  statSync(dir).mode & 0o077 ||
  readFileSync(join(dir, "claimed"), "utf8") !== id ||
  readFileSync(join(dir, "issuer-claim"), "utf8") !== id
)
  throw Error("Private issuer lease missing");
const plan = issuerPlan(Number(block), id);
const realm = JSON.parse(readFileSync(join(dir, "issuer-import", `ocw-${id}-realm.json`), "utf8"));
Object.assign(process.env, serverEnvironment(plan, realm));
