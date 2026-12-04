import { randomBytes } from "node:crypto";

const SHORT_CODE_LENGTH = 6;
const CHARSET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** Node-only generator for data scripts. Keep crypto out of shared browser modules. */
export function generateShortCode(): string {
  const bytes = randomBytes(SHORT_CODE_LENGTH);
  let out = "";
  for (let i = 0; i < SHORT_CODE_LENGTH; i++) {
    out += CHARSET[bytes[i]! % CHARSET.length]!;
  }
  return out;
}
