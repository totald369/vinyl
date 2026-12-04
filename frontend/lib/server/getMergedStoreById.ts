import "server-only";

import { getStoreById } from "@/lib/server/storeArtifactReader";

/** Read a small ID locator and its store tile without initializing nationwide search. */
export function getMergedStoreById(id: string) {
  const trimmed = id?.trim() ?? "";
  return trimmed ? getStoreById(trimmed) : undefined;
}
