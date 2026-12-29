import type { SocialState } from "./social-site.mjs";

export const APP: string;
export const ID: string;
export const PROVIDER: string;
export const EVIL: string;
export const PASSWORD: string;
export const OLD_PASSWORD: string;
export const CODE: string;
export function startLoginSite(): Promise<{
  port: number;
  state: { password: string; approved: boolean; logins: number; posts: Array<Record<string, string>> };
  social: SocialState;
  expireAll(): void;
  expireUser(user: string): void;
  close(): Promise<void>;
}>;
