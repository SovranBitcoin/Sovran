import { ingestProfiles, ingestSearchHits } from "../src/facade/cache/ingest";
import { describe, it, expect, vi } from "vitest";
import { createNormalizingStore } from "../src/facade/cache/store";
import { createNostrEntityCache } from "../src/facade/cache/entity-cache";

type Row = { a?: string; b?: string; n?: number };

describe("NormalizingStore", () => {
  it("field-level merge never clobbers omitted fields", () => {
    const store = createNormalizingStore<Row>({ maxEntries: 10 });
    store.set("k", { a: "one" });
    store.set("k", { b: "two" });
    expect(store.get("k")).toEqual({ a: "one", b: "two" });
    // An explicit value overwrites; an absent field is preserved.
    store.set("k", { a: "ONE" });
    expect(store.get("k")).toEqual({ a: "ONE", b: "two" });
  });

  it("undefined fields in a patch do not erase stored values", () => {
    const store = createNormalizingStore<Row>({ maxEntries: 10 });
    store.set("k", { a: "one", b: "two" });
    store.set("k", { a: undefined, n: 3 });
    expect(store.get("k")).toEqual({ a: "one", b: "two", n: 3 });
  });

  it("evicts the least-recently-touched entry over the cap", () => {
    const store = createNormalizingStore<Row>({ maxEntries: 2 });
    store.set("x", { a: "1" });
    store.set("y", { a: "2" });
    store.get("x"); // touch x so y is now the LRU
    store.set("z", { a: "3" }); // pushes over cap -> evict y
    expect(store.has("x")).toBe(true);
    expect(store.has("y")).toBe(false);
    expect(store.has("z")).toBe(true);
    expect(store.size).toBe(2);
  });

  it("peek reads a record without making it recently used", () => {
    const store = createNormalizingStore<Row>({ maxEntries: 2 });
    store.set("x", { a: "1" });
    store.set("y", { a: "2" });
    expect(store.peek("x")).toEqual({ a: "1" });
    expect(store.peek("absent")).toBeUndefined();
    store.set("z", { a: "3" }); // x was only peeked, so it is still the LRU
    expect(store.has("x")).toBe(false);
    expect(store.has("y")).toBe(true);
    expect(store.peek("y")).toBe(store.get("y"));
  });

  it("setMany notifies subscribers exactly once", () => {
    const store = createNormalizingStore<Row>({ maxEntries: 10 });
    const listener = vi.fn();
    const unsub = store.subscribe(listener);
    store.setMany([
      ["a", { a: "1" }],
      ["b", { a: "2" }],
      ["c", { a: "3" }],
    ]);
    expect(listener).toHaveBeenCalledTimes(1);
    unsub();
    store.set("d", { a: "4" });
    expect(listener).toHaveBeenCalledTimes(1); // unsubscribed
  });

  it("getMany is index-aligned with undefined gaps", () => {
    const store = createNormalizingStore<Row>({ maxEntries: 10 });
    store.set("a", { a: "1" });
    expect(store.getMany(["a", "missing"])).toEqual([{ a: "1" }, undefined]);
  });

  it("subscribeKey fires only when that key changes", () => {
    const store = createNormalizingStore<Row>({ maxEntries: 10 });
    const onA = vi.fn();
    store.subscribeKey("a", onA);
    store.set("b", { a: "b-val" }); // different key — no fire
    expect(onA).toHaveBeenCalledTimes(0);
    store.set("a", { a: "1" }); // key a — fires
    expect(onA).toHaveBeenCalledTimes(1);
    store.setMany([
      ["c", { a: "3" }],
      ["a", { b: "2" }],
    ]); // batch touching a — fires once
    expect(onA).toHaveBeenCalledTimes(2);
  });

  it("an idempotent re-write keeps the reference and does not notify", () => {
    const store = createNormalizingStore<Row>({ maxEntries: 10 });
    const onKey = vi.fn();
    const onAll = vi.fn();
    store.set("a", { a: "1", n: 5 });
    const ref = store.get("a");
    store.subscribeKey("a", onKey);
    store.subscribe(onAll);
    store.set("a", { a: "1" }); // same value — no-op
    expect(onKey).toHaveBeenCalledTimes(0);
    expect(onAll).toHaveBeenCalledTimes(0);
    expect(store.get("a")).toBe(ref); // same reference preserved
    store.set("a", { a: "2" }); // real change — fires
    expect(onKey).toHaveBeenCalledTimes(1);
    expect(store.get("a")).not.toBe(ref);
  });
});

describe("NostrEntityCache profile merge (monotonic guard)", () => {
  it("a seed changes nothing on a verified profile, not even a blank", () => {
    const cache = createNostrEntityCache();
    // A verified kind-0 first.
    cache.ingestVerifiedProfiles({ pk: { name: "Alice", about: "real bio" } }, { pk: 100 }, "nagg");
    // A later feed seed carries a stale name and a picture the event lacks.
    cache.ingestProfileInfos(
      { pk: { name: "stale", picture: "pic.png" } },
      "nagg",
    );
    const p = cache.getProfile("pk");
    expect(p?.name).toBe("Alice");
    expect(p?.about).toBe("real bio");
    // The event has no picture: that is an absence, not a gap to fill.
    expect(p?.picture).toBeUndefined();
    expect(p?.seenAt).toBe(100);
  });

  it("a seed fills the gaps of another seed", () => {
    const cache = createNostrEntityCache();
    cache.ingestProfileHints({ pk: { name: "Alice", about: "bio" } }, "nagg");
    cache.ingestProfileInfos({ pk: { name: "", picture: "pic.png" } }, "relay");
    expect(cache.getProfile("pk")).toMatchObject({ name: "Alice", about: "bio", picture: "pic.png" });
  });

  it("a newer event overwrites an older one", () => {
    const cache = createNostrEntityCache();
    cache.ingestVerifiedProfiles({ pk: { name: "old" } }, { pk: 100 }, "nagg");
    cache.ingestVerifiedProfiles({ pk: { name: "new" } }, { pk: 200 }, "nagg");
    expect(cache.getProfile("pk")?.name).toBe("new");
    expect(cache.getProfile("pk")?.seenAt).toBe(200);
  });

  it("readProfiles splits cached from missing", () => {
    const cache = createNostrEntityCache();
    cache.ingestProfileInfos({ a: { name: "A" } }, "nagg");
    const { profiles, missing } = cache.readProfiles(["a", "b"]);
    expect(Object.keys(profiles)).toEqual(["a"]);
    expect(missing).toEqual(["b"]);
  });
});

describe("NostrEntityCache source ranking (nagg > primal > relay)", () => {
  it("at equal freshness, a higher-ranked source wins the field", () => {
    const cache = createNostrEntityCache();
    // Two feed seeds (seenAt 0) for the same pubkey from different tiers.
    cache.ingestProfileInfos({ pk: { name: "relay-name" } }, "relay");
    cache.ingestProfileInfos({ pk: { name: "nagg-name" } }, "nagg");
    expect(cache.getProfile("pk")?.name).toBe("nagg-name"); // nagg outranks relay
    // And a later relay seed must NOT clobber the nagg value at equal freshness.
    cache.ingestProfileInfos({ pk: { name: "relay-again" } }, "relay");
    expect(cache.getProfile("pk")?.name).toBe("nagg-name");
  });

  it("a fresher kind-0 wins even from a lower-ranked source", () => {
    const cache = createNostrEntityCache();
    cache.ingestVerifiedProfiles({ pk: { name: "nagg-old" } }, { pk: 100 }, "nagg");
    cache.ingestVerifiedProfiles({ pk: { name: "relay-new" } }, { pk: 200 }, "relay");
    // Freshness dominates: a newer profile edit is the truth regardless of tier.
    expect(cache.getProfile("pk")?.name).toBe("relay-new");
  });
});

describe("NostrEntityCache stats + clear", () => {
  it("clears all stores on profile switch", () => {
    const cache = createNostrEntityCache();
    cache.ingestProfileHints({ pk: { name: "someone" } }, "relay");
    cache.ingestProfileStats({ pubkey: "pk", followers: 3 } as never);
    expect(cache.getProfile("pk")?.name).toBe("someone");
    cache.clear();
    expect(cache.getProfile("pk")).toBeUndefined();
    expect(cache.getProfileStats("pk")).toBeUndefined();
  });
});

describe("profile fetch time", () => {
  it("makes a tier answer fresh without changing its merge rank, and seeds cannot age it", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      const cache = createNostrEntityCache();
      ingestProfiles(cache, {
        tier: "primal",
        profiles: { author: { name: "Fetched" } },
        createdAt: { author: 1_700_000_000 },
      });
      const fetched = cache.getProfile("author");
      expect(fetched?.fetchedAt).toBe(Date.now());
      expect(Date.now() - (fetched?.fetchedAt ?? 0)).toBeLessThan(
        24 * 60 * 60 * 1000,
      );
      expect(fetched?.seenAt).toBe(1_700_000_000);
      clock.mockReturnValue(Date.now() + 1000);
      cache.ingestProfileInfos(
        { author: { name: "Seed", picture: "seed.png" } },
        "nagg",
      );
      expect(cache.getProfile("author")?.fetchedAt).toBe(fetched?.fetchedAt);
      expect(cache.getProfile("author")?.name).toBe("Fetched");
      // A re-answer moves the stamp once it is meaningfully newer (5 min).
      clock.mockReturnValue(Date.now() + 10 * 60_000);
      ingestProfiles(cache, {
        tier: "relay",
        profiles: { author: { name: "Lower tier" } },
        createdAt: { author: 1_700_000_000 },
      });
      expect(cache.getProfile("author")?.fetchedAt).toBe(Date.now());
      expect(cache.getProfile("author")?.name).toBe("Fetched");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("ingestSearchHits", () => {
  it("writes a hit that only says which AI providers the person runs", () => {
    const cache = createNostrEntityCache();
    const pubkey = "c".repeat(64);
    ingestSearchHits(
      cache,
      [{ pubkey, metadata: {}, rank: null, score: null, followers: null, follows: null, operatesAiProviders: ["provider-x"] }],
      "nagg",
    );
    expect(cache.getProfileStats(pubkey)?.operatesAiProviders).toEqual(["provider-x"]);
  });
});
