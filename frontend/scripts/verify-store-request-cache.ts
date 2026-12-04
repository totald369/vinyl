/** Run from frontend: node --import tsx scripts/verify-store-request-cache.ts */
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import {
  createStoreRequestCache,
  type StoresPayload
} from "../lib/storeRequestCache";

function payload(count: number, prefix = "store"): StoresPayload {
  return {
    stores: Array.from({ length: count }, (_, index) => ({
      id: `${prefix}-${index}`,
      name: `판매처 ${index}`,
      lat: 37.4979,
      lng: 127.0276,
      hasTrashBag: true,
      hasSpecialBag: false,
      hasLargeWasteSticker: false
    })),
    total: count,
    hasMore: count > 30
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function main() {
  const passed: string[] = [];
  const verify = async (name: string, run: () => Promise<void>) => {
    await run();
    passed.push(name);
    console.log(`PASS ${name}`);
  };

  await verify("first request fetches the complete API payload", async () => {
    let calls = 0;
    const complete = payload(532);
    const cache = createStoreRequestCache(async () => {
      calls++;
      return complete;
    });
    const url = "/api/stores?lat=37.4979&lng=127.0276&radiusKm=2";
    assert.equal(cache.peek(url), undefined);
    const received = await cache.request(url);
    assert.equal(calls, 1);
    assert.equal(received.stores.length, 532);
    assert.strictEqual(received, complete);
    assert.strictEqual(cache.peek(url), complete);
  });

  await verify("60-second TTL starts at response completion and hits do not renew it", async () => {
    let now = 1_000;
    let calls = 0;
    const first = deferred<StoresPayload>();
    const original = payload(1, "original");
    const refreshed = payload(2, "refreshed");
    const cache = createStoreRequestCache(() => {
      calls++;
      return calls === 1 ? first.promise : Promise.resolve(refreshed);
    }, () => now);
    const request = cache.request("/ttl");
    await setImmediate();
    now = 20_000;
    first.resolve(original);
    await request;
    now = 79_999;
    assert.strictEqual(cache.peek("/ttl"), original);
    assert.strictEqual(await cache.request("/ttl"), original);
    assert.equal(calls, 1);
    now = 80_000;
    assert.equal(cache.peek("/ttl"), undefined);
    assert.strictEqual(await cache.request("/ttl"), refreshed);
    assert.equal(calls, 2);
  });

  await verify("simultaneous consumers share one pending request and its result", async () => {
    let calls = 0;
    const response = deferred<StoresPayload>();
    const data = payload(3);
    const cache = createStoreRequestCache(() => {
      calls++;
      return response.promise;
    });
    const first = cache.request("/shared");
    const second = cache.request("/shared");
    assert.strictEqual(first, second);
    await setImmediate();
    assert.equal(calls, 1);
    // One consumer can stop awaiting; it does not own or cancel the shared fetch.
    response.resolve(data);
    assert.strictEqual(await second, data);
    assert.strictEqual(await first, data);
    assert.strictEqual(cache.peek("/shared"), data);
  });

  await verify("expired cache revalidation is also deduplicated", async () => {
    let now = 0;
    let calls = 0;
    const stale = payload(1, "stale");
    const fresh = payload(2, "fresh");
    const response = deferred<StoresPayload>();
    const cache = createStoreRequestCache(() => {
      calls++;
      return calls === 1 ? Promise.resolve(stale) : response.promise;
    }, () => now);
    await cache.request("/expired");
    now = 60_000;
    const first = cache.request("/expired");
    const second = cache.request("/expired");
    assert.strictEqual(first, second);
    await setImmediate();
    assert.equal(calls, 2);
    response.resolve(fresh);
    assert.strictEqual(await first, fresh);
    assert.strictEqual(cache.peek("/expired"), fresh);
  });

  await verify("failed requests are shared, removed, and retryable", async () => {
    let calls = 0;
    const failure = deferred<StoresPayload>();
    const data = payload(2);
    const cache = createStoreRequestCache(() => {
      calls++;
      return calls === 1 ? failure.promise : Promise.resolve(data);
    });
    const first = cache.request("/retry");
    const second = cache.request("/retry");
    assert.strictEqual(first, second);
    const firstFailure = assert.rejects(first, /temporary failure/);
    const secondFailure = assert.rejects(second, /temporary failure/);
    failure.reject(new Error("temporary failure"));
    await Promise.all([firstFailure, secondFailure]);
    assert.equal(cache.peek("/retry"), undefined);
    assert.strictEqual(await cache.request("/retry"), data);
    assert.equal(calls, 2);
  });

  await verify("synchronous fetcher failures do not poison future requests", async () => {
    let calls = 0;
    const data = payload(1);
    const cache = createStoreRequestCache(() => {
      if (++calls === 1) throw new Error("sync failure");
      return Promise.resolve(data);
    });
    await assert.rejects(cache.request("/sync-retry"), /sync failure/);
    assert.strictEqual(await cache.request("/sync-retry"), data);
    assert.equal(calls, 2);
  });

  await verify("coordinates, filters, queries, and pagination stay separate", async () => {
    const urls = [
      "/api/stores?lat=37.5&lng=127&q=강남&filter=payBag&offset=0",
      "/api/stores?lat=37.6&lng=127&q=강남&filter=payBag&offset=0",
      "/api/stores?lat=37.5&lng=127&q=강남&filter=nonBurnable&offset=0",
      "/api/stores?lat=37.5&lng=127&q=전주&filter=payBag&offset=0",
      "/api/stores?lat=37.5&lng=127&q=강남&filter=payBag&offset=30"
    ];
    const calls: string[] = [];
    const results = new Map(urls.map((url, index) => [url, payload(1, `query-${index}`)]));
    const cache = createStoreRequestCache(async url => {
      calls.push(url);
      return results.get(url)!;
    });
    for (const url of urls) assert.strictEqual(await cache.request(url), results.get(url));
    for (const url of urls) assert.strictEqual(await cache.request(url), results.get(url));
    assert.deepEqual(calls, urls);
  });

  await verify("empty successful responses are cached", async () => {
    let calls = 0;
    const empty = payload(0);
    const cache = createStoreRequestCache(async () => {
      calls++;
      return empty;
    });
    assert.strictEqual(await cache.request("/empty"), empty);
    assert.strictEqual(cache.peek("/empty"), empty);
    assert.strictEqual(await cache.request("/empty"), empty);
    assert.equal(calls, 1);
  });

  await verify("LRU keeps recent successful results and caps storage at 64 keys", async () => {
    const calls = new Map<string, number>();
    const cache = createStoreRequestCache(async url => {
      calls.set(url, (calls.get(url) ?? 0) + 1);
      return payload(1, url);
    }, () => 0);
    for (let index = 0; index < 64; index++) await cache.request(`/lru-${index}`);
    assert.ok(cache.peek("/lru-0"));
    await cache.request("/lru-64");
    assert.ok(cache.peek("/lru-0"));
    assert.equal(cache.peek("/lru-1"), undefined);
    assert.ok(cache.peek("/lru-2"));
    await cache.request("/lru-1");
    assert.equal(calls.get("/lru-0"), 1);
    assert.equal(calls.get("/lru-1"), 2);
  });

  await verify("successful-result eviction never evicts an in-flight request", async () => {
    const response = deferred<StoresPayload>();
    const data = payload(3, "pending");
    let pendingCalls = 0;
    const cache = createStoreRequestCache(async url => {
      if (url === "/pending") {
        pendingCalls++;
        return response.promise;
      }
      return payload(1, url);
    }, () => 0);
    const first = cache.request("/pending");
    for (let index = 0; index < 80; index++) await cache.request(`/complete-${index}`);
    const second = cache.request("/pending");
    assert.strictEqual(first, second);
    assert.equal(pendingCalls, 1);
    response.resolve(data);
    assert.strictEqual(await second, data);
    assert.strictEqual(cache.peek("/pending"), data);
  });

  console.log(`PASS: ${passed.length} store request cache contracts`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
