// ---------------------------------------------------------------------------
// Batcher — coalesce per-key loads into one request per window
//
// A list renders N rows and each asks for its own entity: N requests per
// source. `load(key)` parks the key for one frame; everything asked for in
// that window goes out as ONE `fetch(keys)`. A key that is queued or in flight
// returns the promise already in hand. `fetch` returns a resolver per key
// because an aggregate read settles key by key. A key stays in flight until
// the whole request (`settled`) is done, however early its value painted.
// ---------------------------------------------------------------------------

type BatcherOptions<V> = {
  /** How long a key waits for company before the batch goes out. Default 16 ms (one frame). */
  windowMs?: number;
  /** Most keys in one `fetch`. Default 100. */
  maxKeys?: number;
  /** Start one request for `keys`; the returned function resolves each key from it. Must not throw. */
  fetch(keys: string[]): ((key: string) => Promise<V>) & { settled?: Promise<unknown> };
};

export interface Batcher<V> {
  /** The value for `key`, from the batch it joins or the one already carrying it. */
  load(key: string): Promise<V>;
  /** True while `key` is queued or its batch has not settled it. */
  has(key: string): boolean;
}

export function createBatcher<V>(options: BatcherOptions<V>): Batcher<V> {
  const windowMs = options.windowMs ?? 16;
  const maxKeys = Math.max(1, options.maxKeys ?? 100);
  const inFlight = new Map<string, Promise<V>>();
  let queue: { key: string; resolve: (value: V | Promise<V>) => void; release: () => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  function flush(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    const batch = queue;
    queue = [];
    // The queue is already emptied: a key whose fetch or resolver throws is rejected and freed to be asked again.
    const fail = (entry: (typeof batch)[number], thrown: unknown) => {
      entry.release();
      entry.resolve(Promise.reject(thrown));
    };
    for (let start = 0; start < batch.length; start += maxKeys) {
      const chunk = batch.slice(start, start + maxKeys);
      let resolveKey: ReturnType<typeof options.fetch>;
      try {
        resolveKey = options.fetch(chunk.map((entry) => entry.key));
      } catch (thrown) {
        for (const entry of chunk) fail(entry, thrown);
        continue;
      }
      for (const entry of chunk) {
        try {
          const value = resolveKey(entry.key);
          entry.resolve(value);
          void Promise.allSettled([value, resolveKey.settled]).then(entry.release);
        } catch (thrown) {
          fail(entry, thrown);
        }
      }
    }
  }

  return {
    load(key) {
      const existing = inFlight.get(key);
      if (existing) return existing;
      const promise = new Promise<V>((resolve) => queue.push({ key, resolve, release: () => inFlight.delete(key) }));
      inFlight.set(key, promise);
      if (queue.length >= maxKeys) flush();
      else timer ??= setTimeout(flush, windowMs);
      return promise;
    },
    has(key) {
      return inFlight.has(key);
    },
  };
}
