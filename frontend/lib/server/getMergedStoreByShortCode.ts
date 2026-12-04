import "server-only";

import { isValidShortCode } from "@/lib/shortLink";
import { getStoreByShortCode } from "@/lib/server/storeArtifactReader";

/** Shared URLs keep their existing codes; only the lookup storage changes. */
export function getMergedStoreByShortCode(shortCode: string) {
  const key = shortCode?.trim() ?? "";
  return isValidShortCode(key) ? getStoreByShortCode(key) : undefined;
}
