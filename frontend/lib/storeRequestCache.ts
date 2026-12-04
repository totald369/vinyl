import type { StoreData } from "@/lib/storeData";

export type StoresPayload = {
  stores: StoreData[];
  total?: number;
  hasMore?: boolean;
};

const CACHE_TTL_MS = 60_000;
const MAX_CACHE_KEYS = 64;

type CachedResponse = {
  receivedAt: number;
  data: StoresPayload;
};

/** Cache only complete API responses; the partial SSR list must not seed this cache. */
export function createStoreRequestCache(
  fetchPayload: (url: string) => Promise<StoresPayload>,
  now: () => number = Date.now
) {
  const responses = new Map<string, CachedResponse>();
  // Pending requests live separately so LRU eviction cannot start a duplicate fetch.
  const inFlight = new Map<string, Promise<StoresPayload>>();

  function remember(url: string, response: CachedResponse) {
    responses.delete(url);
    responses.set(url, response);
    while (responses.size > MAX_CACHE_KEYS) {
      const oldest = responses.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      responses.delete(oldest);
    }
  }

  function peek(url: string): StoresPayload | undefined {
    const response = responses.get(url);
    if (!response) return undefined;
    if (now() - response.receivedAt >= CACHE_TTL_MS) {
      responses.delete(url);
      return undefined;
    }
    // Reading the cache changes its LRU position, not its freshness timestamp.
    remember(url, response);
    return response.data;
  }

  function request(url: string): Promise<StoresPayload> {
    const cached = peek(url);
    if (cached !== undefined) return Promise.resolve(cached);

    const pending = inFlight.get(url);
    if (pending) return pending;

    // A consumer leaving must not abort a request another consumer still needs.
    // Callers ignore obsolete results; successful requests still populate the cache.
    const promise = Promise.resolve()
      .then(() => fetchPayload(url))
      .then((data) => {
        remember(url, { receivedAt: now(), data });
        return data;
      })
      .finally(() => {
        if (inFlight.get(url) === promise) inFlight.delete(url);
      });
    inFlight.set(url, promise);
    return promise;
  }

  return { peek, request };
}

async function fetchStoresPayload(url: string): Promise<StoresPayload> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`매장 데이터를 불러오지 못했습니다 (${res.status})`);
  const data = (await res.json()) as {
    stores: StoreData[];
    total?: number;
    hasMore?: boolean;
  };
  return {
    stores: Array.isArray(data.stores) ? data.stores : [],
    total: typeof data.total === "number" ? data.total : undefined,
    hasMore: typeof data.hasMore === "boolean" ? data.hasMore : undefined
  };
}

export const storeRequestCache = createStoreRequestCache(fetchStoresPayload);
